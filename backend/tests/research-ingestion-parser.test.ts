import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { test } from "node:test";
import {
  RESEARCH_TEXT_PARSER_VERSION,
  ResearchIngestionParseError,
  parseResearchSource,
  parseResearchSourceAsync
} from "../src/lib/research-ingestion-parser.ts";

function escapePdfText(value: string): string {
  return value.replace(/([\\()])/g, "\\$1");
}

function createPdf(pages: string[], options: { metadata?: string; metadataFilter?: string; info?: string } = {}): Buffer {
  const objects = new Map<number, string>();
  const pageIds: number[] = [];
  objects.set(1, "<< /Type /Catalog /Pages 2 0 R >>");
  objects.set(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (let index = 0; index < pages.length; index += 1) {
    const pageId = 4 + index * 2;
    const contentId = pageId + 1;
    pageIds.push(pageId);
    const commands = pages[index] ? `BT /F1 12 Tf 72 720 Td (${escapePdfText(pages[index]!)}) Tj ET` : "";
    objects.set(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
    objects.set(contentId, `<< /Length ${Buffer.byteLength(commands)} >>\nstream\n${commands}\nendstream`);
  }
  objects.set(2, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`);
  if (options.metadata !== undefined) {
    const metadataId = Math.max(...objects.keys()) + 1;
    const filter = options.metadataFilter ? `/Filter /${options.metadataFilter}` : "";
    objects.set(1, `<< /Type /Catalog /Pages 2 0 R /Metadata ${metadataId} 0 R >>`);
    objects.set(metadataId, `<< /Type /Metadata /Subtype /XML /Length ${Buffer.byteLength(options.metadata, "latin1")} ${filter} >>\nstream\n${options.metadata}\nendstream`);
  }
  let infoReference = "";
  if (options.info !== undefined) {
    const infoId = Math.max(...objects.keys()) + 1;
    objects.set(infoId, options.info);
    infoReference = ` /Info ${infoId} 0 R`;
  }
  const maxId = Math.max(...objects.keys());
  let output = "%PDF-1.4\n";
  const offsets = new Array<number>(maxId + 1).fill(0);
  for (let id = 1; id <= maxId; id += 1) {
    offsets[id] = Buffer.byteLength(output, "latin1");
    output += `${id} 0 obj\n${objects.get(id)}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(output, "latin1");
  output += `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) output += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  output += `trailer\n<< /Size ${maxId + 1} /Root 1 0 R${infoReference} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(output, "latin1");
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipFixtureEntry { name: string; data: Buffer | string; compress?: boolean; encrypted?: boolean }

function createZip(entries: ZipFixtureEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const source = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const compressed = entry.compress ? deflateRawSync(source) : source;
    const method = entry.compress ? 8 : 0;
    const flag = entry.encrypted ? 1 : 0;
    const checksum = crc32(source);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flag, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(source.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flag, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(source.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

const contentTypes = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
const wordNamespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

function docxFixture(documentXml: string, extras: ZipFixtureEntry[] = [], stylesXml?: string): Buffer {
  return createZip([
    { name: "[Content_Types].xml", data: contentTypes },
    { name: "word/document.xml", data: documentXml },
    ...(stylesXml ? [{ name: "word/styles.xml", data: stylesXml }] : []),
    ...extras
  ]);
}

test("Markdown 解析产生确定性标题、段落、定位范围和 chunks", () => {
  const text = "# 第一章\r\n\r\n第一段。\r\n仍是第一段。\r\n\r\n## 方法\r\n\r\n第二段。";
  const first = parseResearchSource({ bytes: Buffer.from(text), mimeType: "text/markdown", chunkTargetChars: 100 });
  const second = parseResearchSource({ bytes: Buffer.from(text), mimeType: "text/markdown", chunkTargetChars: 100 });
  assert.deepEqual(second, first, "相同字节与 parser 版本必须产生相同派生数据");
  assert.equal(first.parserVersion, RESEARCH_TEXT_PARSER_VERSION);
  assert.deepEqual(first.blocks.map((block) => [block.kind, block.text, block.locator.headingPath]), [
    ["heading", "第一章", ["第一章"]],
    ["paragraph", "第一段。\n仍是第一段。", ["第一章"]],
    ["heading", "方法", ["第一章", "方法"]],
    ["paragraph", "第二段。", ["第一章", "方法"]]
  ]);
  const normalized = text.replace(/\r\n/g, "\n");
  for (const block of first.blocks) {
    assert.equal(normalized.slice(block.charStart, block.charEnd), block.text);
    assert.ok(block.locator.lineStart <= block.locator.lineEnd);
  }
  assert.ok(first.chunks.length >= 1);
  assert.ok(first.chunks.every((chunk) => chunk.text.length <= 100));
  assert.ok(first.chunks.every((chunk) => chunk.charStart < chunk.charEnd));
});

test("超长段落按稳定边界切分且保留原文字符范围", () => {
  const text = `${"甲".repeat(90)}。${"乙".repeat(90)}。${"丙".repeat(90)}。`;
  const parsed = parseResearchSource({ bytes: Buffer.from(text), mimeType: "text/plain", chunkTargetChars: 120 });
  assert.ok(parsed.chunks.length >= 3);
  assert.ok(parsed.chunks.every((chunk) => chunk.text.length <= 120));
  for (const chunk of parsed.chunks) {
    assert.equal(text.slice(chunk.charStart, chunk.charEnd), chunk.text);
  }
  assert.equal(parsed.chunks.map((chunk) => chunk.text).join(""), text);
});

test("PDF/DOCX 明确 unsupported，非法 UTF-8 明确失败且不可重试", () => {
  for (const mimeType of [
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ] as const) {
    assert.throws(
      () => parseResearchSource({ bytes: Buffer.from("binary"), mimeType }),
      (error: unknown) => error instanceof ResearchIngestionParseError
        && error.category === "unsupported_format"
        && error.retryable === false
    );
  }
  assert.throws(
    () => parseResearchSource({ bytes: Buffer.from([0xc3, 0x28]), mimeType: "text/plain" }),
    (error: unknown) => error instanceof ResearchIngestionParseError
      && error.category === "invalid_utf8"
      && error.retryable === false
  );
});

test("安全异步 PDF 解析保留多页定位且不访问网络", async (t) => {
  const previousFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error("不得访问外网"); };
  t.after(() => { globalThis.fetch = previousFetch; });
  const parsed = await parseResearchSourceAsync({
    bytes: createPdf(["First page evidence", "Second page evidence"]), mimeType: "application/pdf"
  });
  assert.equal(parsed.parserVersion, RESEARCH_TEXT_PARSER_VERSION);
  assert.match(parsed.blocks.map((block) => block.text).join("\n"), /First page evidence/);
  assert.match(parsed.blocks.map((block) => block.text).join("\n"), /Second page evidence/);
  assert.deepEqual([...new Set(parsed.blocks.map((block) => block.locator.pageStart))], [1, 2]);
  assert.ok(parsed.chunks.some((chunk) => chunk.locator.pageStart === 1 && chunk.locator.pageEnd === 2));
  assert.equal(fetchCalls, 0);
});

test("PDF 正文和注释中的 /Encrypt 不得误判为加密", async () => {
  for (const bytes of [
    createPdf(["Literal /Encrypt is ordinary documentation text"]),
    Buffer.concat([createPdf(["Ordinary PDF text"]), Buffer.from("\n% /Encrypt is only a comment\n")])
  ]) {
    const parsed = await parseResearchSourceAsync({ bytes, mimeType: "application/pdf" });
    assert.equal(parsed.blocks.length, 1);
    assert.match(parsed.blocks[0]!.text, /Literal \/Encrypt|Ordinary PDF text/);
  }
});

test("PDF 对损坏和扫描型无文本文件给出明确非重试错误", async () => {
  const cases: Array<{ bytes: Buffer; category: string }> = [
    { bytes: Buffer.from("not a pdf"), category: "damaged_pdf" },
    { bytes: Buffer.from("%PDF-1.7\n1 0 obj << /Encrypt 2 0 R >>"), category: "damaged_pdf" },
    { bytes: createPdf([""]), category: "no_extractable_text" }
  ];
  for (const fixture of cases) {
    await assert.rejects(
      parseResearchSourceAsync({ bytes: fixture.bytes, mimeType: "application/pdf" }),
      (error: unknown) => error instanceof ResearchIngestionParseError
        && error.category === fixture.category && error.retryable === false
    );
  }
});

test("损坏的 PDF 附加 metadata 不影响有效正文解析", async (t) => {
  for (const options of [
    { metadata: "<x:xmpmeta><broken>" },
    { metadata: "not a deflate stream", metadataFilter: "FlateDecode" },
    { info: "<< /Title 999 0 R >>" }
  ]) {
    await t.test(JSON.stringify(options), async () => {
      const text = "Readable page despite malformed optional metadata";
      const parsed = await parseResearchSourceAsync({ bytes: createPdf([text], options), mimeType: "application/pdf" });
      assert.equal(parsed.blocks[0]!.text, text);
    });
  }
});

test("真实加密 PDF 与空密码加密 PDF 均不可摄取，包括转义的 Encrypt 字典键", async () => {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // Generation, public passwords and hashes: fixtures/research-pdf-fixtures.README.md.
  for (const fixture of [
    { filename: "research-pdf-password.pdf", password: "fixture-user-password" },
    { filename: "research-pdf-empty-password.pdf", password: "" }
  ]) {
    const original = readFileSync(new URL(`./fixtures/${fixture.filename}`, import.meta.url));
    const trailer = original.toString("latin1");
    assert.match(trailer, /trailer\s*<<[\s\S]*\/Encrypt \d+ 0 R/);
    // The trailer follows xref, so escaping this name preserves all object/xref offsets.
    const escaped = Buffer.from(trailer.replace(/\/Encrypt (?=\d+ 0 R)/, "/Encr#79pt "), "latin1");
    assert.equal(escaped.includes(Buffer.from("/Encrypt")), false);
    for (const bytes of [original, escaped]) {
      const loadingTask = getDocument({
        data: new Uint8Array(bytes), password: fixture.password,
        useWorkerFetch: false, disableAutoFetch: true, disableStream: true,
        disableFontFace: true, useSystemFonts: false, enableXfa: false, verbosity: 0
      });
      try {
        const document = await loadingTask.promise;
        const { info } = await document.getMetadata();
        assert.equal((info as { EncryptFilterName?: string }).EncryptFilterName, "Standard");
        const page = await document.getPage(1);
        const content = await page.getTextContent();
        assert.ok(content.items.some((item) => "str" in item && item.str === "Harmless encrypted PDF fixture"));
        page.cleanup();
      } finally {
        await loadingTask.destroy();
      }
      await assert.rejects(
        parseResearchSourceAsync({ bytes, mimeType: "application/pdf" }),
        (error: unknown) => error instanceof ResearchIngestionParseError
          && error.category === "encrypted_pdf" && error.retryable === false,
        fixture.filename
      );
    }
  }
});

test("安全 DOCX 解析保留标题层级、段落序号和 heading path，外链仅作为忽略数据", async (t) => {
  const previousFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error("不得访问 DOCX 外链"); };
  t.after(() => { globalThis.fetch = previousFetch; });
  const styles = `<?xml version="1.0"?><w:styles xmlns:w="${wordNamespace}">
    <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="CustomHead"><w:name w:val="自定义标题"/><w:basedOn w:val="Heading1"/></w:style>
  </w:styles>`;
  const document = `<?xml version="1.0"?><w:document xmlns:w="${wordNamespace}"><w:body>
    <w:p><w:pPr><w:pStyle w:val="CustomHead"/></w:pPr><w:r><w:t>研究方法</w:t></w:r></w:p>
    <w:p><w:r><w:t>第一段</w:t><w:tab/><w:t>含制表符</w:t></w:r></w:p>
    <w:p><w:r><w:t>第二段</w:t></w:r></w:p>
  </w:body></w:document>`;
  const parsed = await parseResearchSourceAsync({
    bytes: docxFixture(document, [{
      name: "word/_rels/document.xml.rels",
      data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" TargetMode="External" Target="https://example.invalid/template" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate"/></Relationships>`
    }], styles),
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  });
  assert.deepEqual(parsed.blocks.map((block) => [block.kind, block.headingLevel, block.text]), [
    ["heading", 1, "研究方法"],
    ["paragraph", null, "第一段\t含制表符"],
    ["paragraph", null, "第二段"]
  ]);
  assert.deepEqual(parsed.blocks.map((block) => block.locator.paragraphStart), [1, 2, 3]);
  assert.deepEqual(parsed.blocks[2]!.locator.headingPath, ["研究方法"]);
  assert.equal(fetchCalls, 0, "解析器不得跟随 DOCX relationship 外链");
});

test("DOCX 拒绝损坏、路径穿越、加密、宏和 XML 外部实体", async () => {
  const normalDocument = `<?xml version="1.0"?><w:document xmlns:w="${wordNamespace}"><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p></w:body></w:document>`;
  const entityDocument = `<?xml version="1.0"?><!DOCTYPE w:document [<!ENTITY x SYSTEM "https://attacker.invalid/x">]><w:document xmlns:w="${wordNamespace}"><w:body><w:p><w:r><w:t>&x;</w:t></w:r></w:p></w:body></w:document>`;
  const cases: Array<{ bytes: Buffer; category: string }> = [
    { bytes: Buffer.from("PK broken"), category: "damaged_docx" },
    { bytes: docxFixture(normalDocument, [{ name: "../evil.xml", data: "evil" }]), category: "archive_path_traversal" },
    { bytes: docxFixture(normalDocument, [{ name: "custom/encrypted.bin", data: "secret", encrypted: true, compress: true }]), category: "encrypted_docx" },
    { bytes: docxFixture(normalDocument, [{ name: "word/vbaProject.bin", data: "macro" }]), category: "macro_not_allowed" },
    { bytes: docxFixture(entityDocument), category: "unsafe_xml" }
  ];
  for (const fixture of cases) {
    await assert.rejects(
      parseResearchSourceAsync({
        bytes: fixture.bytes,
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      }),
      (error: unknown) => error instanceof ResearchIngestionParseError && error.category === fixture.category
    );
  }
});

test("DOCX 对 ZIP bomb、虚假条目数和空文本分别阻断", async () => {
  const normalDocument = `<?xml version="1.0"?><w:document xmlns:w="${wordNamespace}"><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p></w:body></w:document>`;
  const bomb = docxFixture(normalDocument, [{ name: "custom/bomb.bin", data: Buffer.alloc(2 * 1024 * 1024, 0x41), compress: true }]);
  await assert.rejects(
    parseResearchSourceAsync({ bytes: bomb, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }),
    (error: unknown) => error instanceof ResearchIngestionParseError && error.category === "archive_compression_ratio"
  );

  const tooMany = docxFixture(normalDocument);
  tooMany.writeUInt16LE(10_001, tooMany.length - 22 + 8);
  tooMany.writeUInt16LE(10_001, tooMany.length - 22 + 10);
  await assert.rejects(
    parseResearchSourceAsync({ bytes: tooMany, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }),
    (error: unknown) => error instanceof ResearchIngestionParseError && error.category === "archive_entry_limit"
  );

  const empty = docxFixture(`<?xml version="1.0"?><w:document xmlns:w="${wordNamespace}"><w:body><w:p/></w:body></w:document>`);
  await assert.rejects(
    parseResearchSourceAsync({ bytes: empty, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }),
    (error: unknown) => error instanceof ResearchIngestionParseError && error.category === "no_extractable_text"
  );
});
