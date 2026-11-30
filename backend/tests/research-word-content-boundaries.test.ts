import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { SaxesParser } from "saxes";
import yauzl from "yauzl";
import { manuscriptContentHash, manuscriptSectionInputSchema, normalizeManuscriptSections } from "../src/lib/manuscript-sections.ts";
import { buildResearchWordExportInput } from "../src/lib/research-word-worker.ts";
import { generateResearchWordExport, RESEARCH_WORD_EXPORT_GENERATOR_VERSION, type ResearchWordBlock, type ResearchWordExportInput } from "../src/lib/research-word-export.ts";
import { loadResearchWordConfig } from "../src/lib/research-word-store.ts";

function manuscript(contents: string[]): ResearchWordExportInput {
  const sections = normalizeManuscriptSections(contents.map((content, index) => manuscriptSectionInputSchema.parse({
    sectionKey: `section_${index}`, heading: `Section ${index}`, level: 1, content
  })));
  const contentHash = manuscriptContentHash(sections);
  return buildResearchWordExportInput({
    job: { projectId: 1, manuscriptId: 2, revisionId: 3, revisionContentHash: contentHash, toolchainVersion: "test-v1" },
    manuscript: { title: "Content boundaries" }, revision: { revisionNo: 7, contentHash }, sections
  } as Parameters<typeof buildResearchWordExportInput>[0]);
}

async function unzip(bytes: Buffer): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, archive) => {
      if (error || !archive) return reject(error ?? new Error("missing archive"));
      const parts = new Map<string, string>();
      archive.on("error", reject);
      archive.on("end", () => resolve(parts));
      archive.on("entry", (entry) => archive.openReadStream(entry, (streamError, stream) => {
        if (streamError || !stream) return reject(streamError ?? new Error("missing stream"));
        const chunks: Buffer[] = [];
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("error", reject);
        stream.on("end", () => {
          parts.set(entry.fileName, Buffer.concat(chunks).toString("utf8"));
          archive.readEntry();
        });
      }));
      archive.readEntry();
    });
  });
}

type XmlNode = { name: string; attrs: Record<string, string>; text: string; children: XmlNode[] };

function xml(value: string): XmlNode {
  const root: XmlNode = { name: "root", attrs: {}, text: "", children: [] };
  const stack = [root];
  const parser = new SaxesParser({ xmlns: true });
  parser.on("opentag", (tag) => {
    const node: XmlNode = {
      name: tag.name, text: "", children: [],
      attrs: Object.fromEntries(Object.values(tag.attributes).map((attr) => [attr.name, attr.value]))
    };
    stack.at(-1)!.children.push(node);
    stack.push(node);
  });
  parser.on("text", (text) => { stack.at(-1)!.text += text; });
  parser.on("closetag", () => { stack.pop(); });
  parser.write(value).close();
  return root;
}

function descendants(node: XmlNode, name: string): XmlNode[] {
  return node.children.flatMap((child) => [ ...(child.name === name ? [child] : []), ...descendants(child, name) ]);
}

async function inspect(input: ResearchWordExportInput) {
  const exported = generateResearchWordExport(input, {
    now: () => new Date("2026-09-17T00:00:00Z"), uuid: () => "11111111-1111-4111-8111-111111111111"
  });
  const parts = await unzip(exported.bytes);
  const document = xml(parts.get("word/document.xml")!);
  const numbering = xml(parts.get("word/numbering.xml")!);
  const counters = new Map<string, number>();
  const abstracts = new Map(descendants(numbering, "w:abstractNum").map((node) => [node.attrs["w:abstractNumId"], node]));
  const instances = new Map(descendants(numbering, "w:num").map((node) => [node.attrs["w:numId"], node]));
  const paragraphs = descendants(document, "w:p").map((node) => {
    const text = descendants(node, "w:t").map((run) => run.text).join("");
    const numId = descendants(node, "w:numId")[0]?.attrs["w:val"];
    let marker: string | null = null;
    if (numId) {
      const instance = instances.get(numId)!;
      assert.ok(instance, `missing numbering instance ${numId}`);
      const abstract = abstracts.get(descendants(instance, "w:abstractNumId")[0]!.attrs["w:val"])!;
      const start = Number(descendants(instance, "w:startOverride")[0]?.attrs["w:val"]
        ?? descendants(abstract, "w:start")[0]!.attrs["w:val"]);
      const value = counters.get(numId) ?? start;
      counters.set(numId, value + 1);
      marker = descendants(abstract, "w:lvlText")[0]!.attrs["w:val"]!.replace("%1", String(value));
    }
    return { text, numId, marker, style: descendants(node, "w:pStyle")[0]?.attrs["w:val"] };
  });
  return { exported, document, paragraphs };
}

for (const count of [200, 201]) {
  for (const numbered of [false, true]) {
    test(`SW25 exports all ${count} ${numbered ? "numbered" : "bullet"} items exactly once`, async () => {
      const expected = Array.from({ length: count }, (_, index) => `item_${index}`);
      const input = manuscript([expected.map((text, index) => `${numbered ? `${index + 3}.` : "-"} ${text}`).join("\n")]);
      const { paragraphs } = await inspect(input);
      const items = paragraphs.filter((paragraph) => paragraph.text.startsWith("item_"));
      assert.deepEqual(items.map((item) => item.text), expected);
      if (numbered) {
        assert.deepEqual(items.map((item) => item.marker), expected.map((_, index) => `${index + 3}.`));
        assert.equal(new Set(items.map((item) => item.numId)).size, 1, "splitting a list must keep its numbering sequence");
      }
      for (const block of input.revision.sections[0]!.blocks) {
        if (block.kind === "bullet_list" || block.kind === "numbered_list") assert.ok(block.items.length <= 200);
      }
    });
  }
}

for (const count of [500, 501]) {
  test(`SW25 exports all ${count} paragraphs without extra headings or TOC entries`, async () => {
    const expected = Array.from({ length: count }, (_, index) => `paragraph_${index}`);
    const input = manuscript([expected.join("\n\n")]);
    const { paragraphs } = await inspect(input);
    assert.deepEqual(paragraphs.filter((item) => item.text.startsWith("paragraph_")).map((item) => item.text), expected);
    assert.equal(paragraphs.filter((item) => item.style === "Heading1").length, 1);
    assert.equal(paragraphs.filter((item) => item.style === "TOC1").length, 1);
    assert.equal(input.revision.sections.length, 1);
    assert.ok(input.revision.sections[0]!.blocks.length <= 500);
  });
}

test("SW25 preserves independent list starts, explicit continuation, jumps and restarts across sections", async () => {
  const input = manuscript([
    "3. item_A\n4. item_B\n\nSeparate procedure\n\n1. item_C\n2. item_D\n9. item_E\n10. item_F\n1. item_G\n2. item_H",
    "3) item_I\n4) item_J\n\nAnother procedure\n\n5) item_K\n6) item_L"
  ]);
  const { paragraphs } = await inspect(input);
  const items = paragraphs.filter((item) => item.text.startsWith("item_"));
  assert.deepEqual(items.map((item) => item.marker), ["3.", "4.", "1.", "2.", "9.", "10.", "1.", "2.", "3)", "4)", "5)", "6)"]);
  assert.equal(new Set(items.map((item) => item.numId)).size, 6);
});

test("SW25 continues a split list across section block groups and keeps following rich blocks", async () => {
  const before = Array.from({ length: 499 }, (_, index) => `paragraph_${index}`).join("\n\n");
  const list = Array.from({ length: 201 }, (_, index) => `${index + 3}. item_${index}`).join("\n");
  const input = manuscript([`${before}\n\n${list}\n\n| Key | Value |\n| --- | --- |\n| terminal_cell | intact |\n\n\`\`\`python\nprint('terminal_code')\n\`\`\``]);
  const { paragraphs, document } = await inspect(input);
  const items = paragraphs.filter((item) => item.text.startsWith("item_"));
  assert.equal(items.length, 201);
  assert.equal(items.at(-1)!.marker, "203.");
  assert.equal(new Set(items.map((item) => item.numId)).size, 1);
  assert.equal(descendants(document, "w:tbl").length, 1);
  assert.equal(paragraphs.filter((item) => item.text === "terminal_cell").length, 1);
  assert.equal(paragraphs.filter((item) => item.style === "CodeBlock" && item.text.includes("terminal_code")).length, 1);
});

test("SW25 keeps the total block and saved manuscript character budgets", async () => {
  const paragraph = (index: number) => `paragraph_${index}`;
  const exact = manuscript(Array.from({ length: 10 }, (_, section) => Array.from({ length: 500 }, (_, index) => paragraph(section * 500 + index)).join("\n\n")));
  assert.equal((await inspect(exact)).paragraphs.filter((item) => item.text.startsWith("paragraph_")).length, 5_000);
  const oversized = structuredClone(exact);
  oversized.revision.sections.push({ sectionKey: randomUUID(), heading: "Overflow", level: 1, sortOrder: 10, blocks: [{ kind: "paragraph", runs: [{ kind: "text", text: "excess" }] }] });
  assert.throws(() => generateResearchWordExport(oversized), /5000 blocks/);
  assert.throws(() => manuscript(Array.from({ length: 9 }, () => "x".repeat(60_000))), /50 万字符/);
});

test("SW25 accepts exactly 5000 grouped blocks but rejects saved text beyond the total structure budget", async () => {
  const source = Array.from({ length: 5_000 }, (_, index) => `p_${index}`).join("\n\n");
  assert.ok(source.length < 60_000);
  const input = manuscript([source]);
  const section = input.revision.sections[0]!;
  assert.equal(section.blocks.length, 500);
  assert.equal(section.continuationGroups?.length, 9);
  assert.ok(section.continuationGroups!.every((group) => group.length === 500));
  const { paragraphs } = await inspect(input);
  assert.deepEqual(paragraphs.filter((item) => item.text.startsWith("p_")).map((item) => item.text), source.split("\n\n"));
  const tooManyBlocks = `${source}\n\np_overflow`;
  assert.ok(manuscriptSectionInputSchema.safeParse({ heading: "Valid saved text", content: tooManyBlocks }).success);
  assert.throws(() => manuscript([tooManyBlocks]), /WORD_BLOCK_LIMIT_EXCEEDED/);
});

test("SW25 continuation groups retain strict per-group, per-list, aggregate and content validation", () => {
  const paragraph: ResearchWordBlock = { kind: "paragraph", runs: [{ kind: "text", text: "safe" }] };
  const input = manuscript(["baseline"]);
  const withGroups = (groups: ResearchWordBlock[][]) => {
    const changed = structuredClone(input);
    changed.revision.sections[0]!.continuationGroups = groups;
    return changed;
  };
  assert.throws(() => generateResearchWordExport(withGroups([Array(501).fill(paragraph)])), /<=500/);
  assert.throws(() => generateResearchWordExport(withGroups(Array.from({ length: 10 }, () => [paragraph]))), /<=9/);
  assert.throws(() => generateResearchWordExport(withGroups([[{ kind: "bullet_list", items: Array(201).fill({ runs: [{ kind: "text", text: "safe" }] }) }]])), /<=200/);
  assert.throws(() => generateResearchWordExport(withGroups([[{ kind: "paragraph", runs: [{ kind: "text", text: "\u0000" }] }]])), /XML 1.0/);
  assert.throws(() => generateResearchWordExport(withGroups([[{ kind: "paragraph", runs: [{ kind: "citation", referenceKey: "missing" }] }]])), /unresolved citation/);
  const tooMany = withGroups(Array.from({ length: 9 }, () => Array(500).fill(paragraph)));
  tooMany.revision.sections[0]!.blocks = Array(500).fill(paragraph);
  tooMany.revision.sections.push({ sectionKey: "overflow", heading: "Overflow", level: 1, sortOrder: 1, blocks: [paragraph] });
  assert.throws(() => generateResearchWordExport(tooMany), /5000 blocks/);
  const tooLong = withGroups([Array.from({ length: 34 }, () => ({ kind: "paragraph", runs: [{ kind: "text", text: "x".repeat(60_000) }] }))]);
  assert.throws(() => generateResearchWordExport(tooLong), /2000000 characters/);
});

test("SW25 rejects forged continuation and out-of-range numbering without changing text into paragraphs", async () => {
  const input = manuscript(["3. item_A\n4. item_B"]);
  const first = input.revision.sections[0]!.blocks[0]!;
  assert.equal(first.kind, "numbered_list");
  if (first.kind !== "numbered_list") return;
  const invalidFirst = structuredClone(input);
  invalidFirst.revision.sections[0]!.blocks[0] = { ...first, continuePrevious: true };
  assert.throws(() => generateResearchWordExport(invalidFirst), /continuation/);
  for (const changed of [
    { ...first, start: 6, continuePrevious: true },
    { ...first, start: 5, delimiter: ")" as const, continuePrevious: true }
  ]) {
    const invalidNext = structuredClone(input);
    invalidNext.revision.sections[0]!.continuationGroups = [[changed]];
    assert.throws(() => generateResearchWordExport(invalidNext), /continuation/);
  }
  const acrossSections = structuredClone(input);
  acrossSections.revision.sections.push({ sectionKey: "next_section", heading: "Next", level: 1, sortOrder: 1, blocks: [{ ...first, start: 5, continuePrevious: true }] });
  assert.throws(() => generateResearchWordExport(acrossSections), /continuation/);
  const overflow = structuredClone(input);
  overflow.revision.sections[0]!.blocks[0] = { ...first, start: 2_147_483_647 };
  assert.throws(() => generateResearchWordExport(overflow), /ordinal range/);
  assert.throws(() => manuscript(["2147483648. item_outside_word_range"]), /WORD_NUMBERING_RANGE_EXCEEDED/);
  const { paragraphs } = await inspect(manuscript(["0. item_zero\n1. item_one\n2) item_changed_delimiter"]));
  assert.deepEqual(paragraphs.filter((item) => item.text.startsWith("item_")).map((item) => item.marker), ["0.", "1.", "2)"]);
});

test("SW25 generator upgrade participates in job identity and rejects a pinned old generator", () => {
  assert.equal(RESEARCH_WORD_EXPORT_GENERATOR_VERSION, "ooxml-academic-v2");
  assert.equal(loadResearchWordConfig({}).generatorVersion, RESEARCH_WORD_EXPORT_GENERATOR_VERSION);
  assert.throws(() => loadResearchWordConfig({ RESEARCH_WORD_GENERATOR_VERSION: "ooxml-academic-v1" }), /工具链版本/);
});
