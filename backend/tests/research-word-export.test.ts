import assert from "node:assert/strict";
import { test } from "node:test";
import { SaxesParser } from "saxes";
import yauzl from "yauzl";
import { parseResearchSourceAsync } from "../src/lib/research-ingestion-parser.ts";
import {
  ACADEMIC_WORD_STYLE_TOKENS,
  RESEARCH_WORD_EQUATION_POLICY,
  RESEARCH_WORD_MEDIA_TYPE,
  generateResearchWordExport,
  type ResearchWordExportInput
} from "../src/lib/research-word-export.ts";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const MANUSCRIPT_ID = "22222222-2222-4222-8222-222222222222";
const REVISION_ID = "33333333-3333-4333-8333-333333333333";
const EXPORT_ID = "44444444-4444-4444-8444-444444444444";
const GENERATED_AT = new Date("2026-08-10T04:05:06.000Z");
const MALICIOUS = '</w:t><w:instrText>HACK</w:instrText><w:t>&"\'';

function completeInput(): ResearchWordExportInput {
  return {
    revision: {
      projectPublicId: PROJECT_ID,
      manuscriptPublicId: MANUSCRIPT_ID,
      revisionPublicId: REVISION_ID,
      revisionNumber: 7,
      revisionContentHash: "a".repeat(64),
      title: "证据约束下的科研写作",
      subtitle: "不可变版本的学术导出",
      sections: [
        {
          sectionKey: "introduction",
          heading: "引言",
          level: 1,
          sortOrder: 0,
          blocks: [
            {
              kind: "paragraph",
              runs: [
                { kind: "text", text: `研究问题${MALICIOUS}`, bold: true },
                { kind: "citation", referenceKey: "ref-a" },
                { kind: "footnote", text: `真实脚注${MALICIOUS}` },
                { kind: "endnote", text: "真实尾注" }
              ]
            },
            {
              kind: "bullet_list",
              items: [
                { runs: [{ kind: "text", text: "约束一" }] },
                { runs: [{ kind: "text", text: "约束二" }] }
              ]
            },
            {
              kind: "numbered_list",
              items: [
                { runs: [{ kind: "text", text: "第一步" }] },
                { runs: [{ kind: "text", text: "第二步" }] }
              ]
            }
          ]
        },
        {
          sectionKey: "methods",
          heading: "方法",
          level: 2,
          sortOrder: 1,
          blocks: [
            { kind: "code", language: "python", code: "def score(x):\n    return x < 0.05" },
            {
              kind: "table",
              caption: "表 1 研究变量",
              columns: [
                { key: "variable", title: "变量", widthDxa: 2_400, align: "left" },
                { key: "definition", title: "定义", widthDxa: 3_360, align: "left" },
                { key: "value", title: "值", widthDxa: 3_600, align: "right" }
              ],
              rows: [
                { cells: ["显著性", "阈值", "0.05"] },
                { cells: ["攻击文本", MALICIOUS, "安全"] }
              ]
            },
            { kind: "equation", latex: `E = mc^2 ${MALICIOUS}`, altText: "质量能量关系" }
          ]
        },
        {
          sectionKey: "results",
          heading: "结果",
          level: 3,
          sortOrder: 2,
          blocks: [
            { kind: "paragraph", runs: [{ kind: "text", text: "结果段落。", italic: true }] }
          ]
        }
      ]
    },
    references: [
      { key: "ref-a", text: "张三. 可重复研究方法[J]. 科研学报, 2026.", doi: "10.1000/example", url: "https://example.org/paper" }
    ],
    provenance: {
      pipelineVersion: "research-agent-2026.08",
      planContentHash: "b".repeat(64),
      contextPacketHash: "c".repeat(64),
      sourceSnapshotHashes: ["d".repeat(64)]
    }
  };
}

function exportFixture(input = completeInput()) {
  return generateResearchWordExport(input, { now: () => GENERATED_AT, uuid: () => EXPORT_ID });
}

async function unzip(bytes: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true }, (error, archive) => {
      if (error || !archive) return reject(error ?? new Error("ZIP_OPEN_FAILED"));
      const entries = new Map<string, Buffer>();
      archive.on("error", reject);
      archive.on("end", () => resolve(entries));
      archive.on("entry", (entry) => {
        if (/\/$/.test(entry.fileName)) return archive.readEntry();
        archive.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) return reject(streamError ?? new Error("ZIP_STREAM_FAILED"));
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", reject);
          stream.on("end", () => {
            entries.set(entry.fileName, Buffer.concat(chunks));
            archive.readEntry();
          });
        });
      });
      archive.readEntry();
    });
  });
}

function xml(entries: Map<string, Buffer>, path: string): string {
  const value = entries.get(path);
  assert.ok(value, `missing ${path}`);
  return value.toString("utf8");
}

function assertWellFormed(value: string, label: string) {
  const parser = new SaxesParser({ xmlns: true });
  let parseError: Error | null = null;
  parser.onerror = (error) => { parseError = error; };
  parser.write(value).close();
  assert.equal(parseError, null, `${label} must be well-formed XML: ${parseError?.message ?? ""}`);
}

test("生成确定性、可重开的 DOCX，并携带不可变版本 provenance manifest", async () => {
  const first = exportFixture();
  const second = exportFixture();
  assert.equal(first.mediaType, RESEARCH_WORD_MEDIA_TYPE);
  assert.equal(first.filename, "research-manuscript-r7.docx");
  assert.deepEqual(second.bytes, first.bytes, "相同输入、时间和 UUID 必须逐字节确定");
  assert.equal(first.sha256, second.sha256);
  assert.equal(first.manifest.packageSha256, first.sha256);
  assert.match(first.manifest.semanticContentHash, /^[a-f0-9]{64}$/);
  assert.equal(first.manifest.revision.revisionContentHash, "a".repeat(64));
  assert.equal(first.manifest.equationPolicy, RESEARCH_WORD_EQUATION_POLICY);
  assert.deepEqual(first.manifest.provenance.sourceSnapshotHashes, ["d".repeat(64)]);
  assert.deepEqual(first.manifest.privacy, {
    creatorRemoved: true,
    lastModifiedByRemoved: true,
    customPropertiesRemoved: true,
    revisionSessionIdsRemoved: true
  });

  const entries = await unzip(first.bytes);
  const required = [
    "[Content_Types].xml",
    "_rels/.rels",
    "docProps/core.xml",
    "word/document.xml",
    "word/styles.xml",
    "word/numbering.xml",
    "word/settings.xml",
    "word/header1.xml",
    "word/footer1.xml",
    "word/footnotes.xml",
    "word/endnotes.xml",
    "word/_rels/document.xml.rels",
    "customXml/item1.xml"
  ];
  assert.deepEqual([...entries.keys()], required);
  assert.ok([...entries.keys()].every((path) => !path.startsWith("/") && !path.includes("..") && !path.includes("\\")));
  for (const [path, bytes] of entries) if (path.endsWith(".xml") || path.endsWith(".rels")) assertWellFormed(bytes.toString("utf8"), path);

  const embedded = xml(entries, "customXml/item1.xml");
  assert.match(embedded, /research-word-export-v1/);
  assert.match(embedded, new RegExp(first.manifest.semanticContentHash));
  assert.match(embedded, new RegExp(REVISION_ID));

  const parsed = await parseResearchSourceAsync({ bytes: first.bytes, mimeType: RESEARCH_WORD_MEDIA_TYPE });
  const headings = parsed.blocks.filter((block) => block.kind === "heading").map((block) => [block.headingLevel, block.text]);
  assert.deepEqual(headings.slice(-4), [[1, "引言"], [2, "方法"], [3, "结果"], [1, "参考文献"]]);
});

test("OOXML 使用真实 Heading、编号、表格、静态目录、脚注尾注、页眉页脚和安全公式占位", async () => {
  const entries = await unzip(exportFixture().bytes);
  const document = xml(entries, "word/document.xml");
  const styles = xml(entries, "word/styles.xml");
  const numbering = xml(entries, "word/numbering.xml");
  const relationships = xml(entries, "word/_rels/document.xml.rels");
  const footnotes = xml(entries, "word/footnotes.xml");
  const endnotes = xml(entries, "word/endnotes.xml");
  const footer = xml(entries, "word/footer1.xml");

  for (const [level, heading] of [[1, "引言"], [2, "方法"], [3, "结果"]] as const) {
    assert.match(document, new RegExp(`<w:pStyle w:val="Heading${level}"[\\s\\S]*?${heading}`));
  }
  assert.match(document, /w:pStyle w:val="TOC1"/);
  assert.match(document, /w:hyperlink w:anchor="_H0001"/);
  assert.doesNotMatch(document, /TOC will populate|\[\[TOC\]\]/);
  assert.match(document, /<w:numId w:val="1"\/>/);
  assert.match(document, /<w:numId w:val="2"\/>/);
  assert.match(numbering, /w:numFmt w:val="bullet"/);
  assert.match(numbering, /w:numFmt w:val="decimal"/);

  assert.match(document, /<w:tblW w:w="9360" w:type="dxa"\/>/);
  assert.match(document, /<w:tblInd w:w="120" w:type="dxa"\/>/);
  assert.match(document, /<w:tblGrid><w:gridCol w:w="2400"\/><w:gridCol w:w="3360"\/><w:gridCol w:w="3600"\/><\/w:tblGrid>/);
  assert.equal((document.match(/<w:tcW w:w="2400" w:type="dxa"\/>/g) ?? []).length, 3);
  assert.match(document, /<w:footnoteReference w:id="1"\/>/);
  assert.match(document, /<w:endnoteReference w:id="1"\/>/);
  assert.match(footnotes, /w:type="separator" w:id="-1"/);
  assert.match(footnotes, /w:type="continuationSeparator" w:id="0"/);
  assert.match(footnotes, /<w:footnote w:id="1">/);
  assert.match(endnotes, /<w:endnote w:id="1">/);
  assert.match(relationships, /relationships\/footnotes/);
  assert.match(relationships, /relationships\/endnotes/);

  assert.match(document, /w:pStyle w:val="CodeBlock"/);
  assert.match(document, /w:pStyle w:val="EquationPlaceholder"/);
  assert.match(document, /质量能量关系/);
  assert.doesNotMatch(document, /<m:oMath|<m:oMathPara/);
  assert.match(document, /w:bookmarkStart[^>]+w:name="_REF0001"/);
  assert.match(document, /w:hyperlink w:anchor="_REF0001"/);
  assert.match(document, /w:pStyle w:val="Bibliography"[\s\S]*?<w:numId w:val="3"/);

  assert.match(styles, new RegExp(`w:ascii="${ACADEMIC_WORD_STYLE_TOKENS.typography.latinFont}"`));
  assert.match(styles, new RegExp(`w:eastAsia="${ACADEMIC_WORD_STYLE_TOKENS.typography.eastAsiaFont}"`));
  assert.match(styles, /w:styleId="Heading1"/);
  assert.match(styles, /w:styleId="Heading2"/);
  assert.match(styles, /w:styleId="Heading3"/);
  assert.match(xml(entries, "word/header1.xml"), /证据约束下的科研写作/);
  assert.match(footer, /<w:instrText xml:space="preserve"> PAGE <\/w:instrText>/);
});

test("所有用户文本逐字 XML 转义，不能注入 OOXML、关系或字段", async () => {
  const entries = await unzip(exportFixture().bytes);
  const userFacingParts = ["word/document.xml", "word/footnotes.xml", "word/endnotes.xml", "word/header1.xml", "docProps/core.xml"];
  for (const path of userFacingParts) {
    const value = xml(entries, path);
    assert.doesNotMatch(value, /<w:instrText>HACK<\/w:instrText>/, `${path} must not contain injected nodes`);
    assert.doesNotMatch(value, /TargetMode="External"/);
  }
  const document = xml(entries, "word/document.xml");
  assert.match(document, /&lt;\/w:t&gt;&lt;w:instrText&gt;HACK&lt;\/w:instrText&gt;&lt;w:t&gt;&amp;&quot;&apos;/);
  assert.match(xml(entries, "word/footnotes.xml"), /真实脚注&lt;\/w:t&gt;/);
  assert.equal((document.match(/<w:instrText/g) ?? []).length, 0, "document body has no field-code surface");

  const rels = xml(entries, "word/_rels/document.xml.rels");
  assert.doesNotMatch(rels, /example\.org|HACK|TargetMode="External"/);
});

test("隐私元数据无作者、修改者、自定义属性或 rsid", async () => {
  const entries = await unzip(exportFixture().bytes);
  assert.equal(entries.has("docProps/custom.xml"), false);
  const core = xml(entries, "docProps/core.xml");
  assert.doesNotMatch(core, /dc:creator|cp:lastModifiedBy|administrator|root@|Users\//i);
  for (const [path, bytes] of entries) {
    if (!path.endsWith(".xml")) continue;
    assert.doesNotMatch(bytes.toString("utf8"), /w:rsid[A-Za-z]*=/);
  }
});

test("严格结构边界拒绝乱序章节、错误表宽、未解析引用、控制字符和未知字段", () => {
  const cases: ResearchWordExportInput[] = [];
  const badOrder = completeInput();
  badOrder.revision.sections[1]!.sortOrder = 9;
  cases.push(badOrder);
  const badWidth = completeInput();
  const table = badWidth.revision.sections[1]!.blocks[1];
  assert.equal(table?.kind, "table");
  if (table?.kind === "table") table.columns[0]!.widthDxa -= 1;
  cases.push(badWidth);
  const badCitation = completeInput();
  badCitation.references = [];
  cases.push(badCitation);
  const badControl = completeInput();
  const paragraph = badControl.revision.sections[0]!.blocks[0];
  assert.equal(paragraph?.kind, "paragraph");
  if (paragraph?.kind === "paragraph" && paragraph.runs[0]?.kind === "text") paragraph.runs[0].text += "\u0000";
  cases.push(badControl);
  for (const item of cases) assert.throws(() => exportFixture(item));

  const unknown = completeInput() as ResearchWordExportInput & { objectKey?: string };
  unknown.objectKey = "client-controlled.docx";
  assert.throws(() => exportFixture(unknown));
});

test("provenance 不改变语义内容 hash，但会改变可审计包 hash", () => {
  const firstInput = completeInput();
  const secondInput = completeInput();
  secondInput.provenance.pipelineVersion = "research-agent-2026.08.1";
  const first = exportFixture(firstInput);
  const second = exportFixture(secondInput);
  assert.equal(first.manifest.semanticContentHash, second.manifest.semanticContentHash);
  assert.notEqual(first.sha256, second.sha256);
});
