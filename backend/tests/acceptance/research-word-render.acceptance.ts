import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manuscriptContentHash, manuscriptSectionInputSchema, normalizeManuscriptSections } from "../../src/lib/manuscript-sections.ts";
import { generateResearchWordExport } from "../../src/lib/research-word-export.ts";
import { buildResearchWordExportInput, loadResearchWordWorkerConfig, runResearchWordGates } from "../../src/lib/research-word-worker.ts";

// Explicit offline acceptance: no database queries, browser, real material or model calls.
const offlineDatabaseUrl = new URL("mysql://127.0.0.1:1/sw25_offline");
offlineDatabaseUrl.username = "unused";
offlineDatabaseUrl.password = "unused";
assert.equal(process.env.DATABASE_URL, offlineDatabaseUrl.href);
for (const key of ["FONTCONFIG_FILE", "RESEARCH_WORD_LIBREOFFICE_BIN", "RESEARCH_WORD_PDFINFO_BIN",
  "RESEARCH_WORD_PDFTOTEXT_BIN", "RESEARCH_WORD_PDFTOPNG_BIN", "RESEARCH_WORD_FONTMATCH_BIN"]) {
  assert.ok(process.env[key], `explicit ${key} is required`);
}
const workspace = await mkdtemp(join(tmpdir(), "sw25-word-render-"));
const paragraphs = Array.from({ length: 501 }, (_, i) => `BODY_${i}_END`);
const numbered = Array.from({ length: 201 }, (_, i) => `ITEM_${i}_END`);
const bullets = Array.from({ length: 201 }, (_, i) => `BULLET_${i}_END`);
const content = [
  paragraphs.join("\n\n"), numbered.map((item, i) => `${i + 3}. ${item}`).join("\n"),
  "1. RESTART_A\n2. RESTART_B", "SEPARATE_PROCEDURE", "5) INDEPENDENT_A\n6) INDEPENDENT_B",
  bullets.map((item) => `- ${item}`).join("\n"),
  "| Key | Value |\n| --- | --- |\n| TABLE_END | synthetic |",
  "```text\nCODE_END\n```", "合成正文中文校验"
].join("\n\n");
const sections = normalizeManuscriptSections([manuscriptSectionInputSchema.parse({
  sectionKey: "synthetic", heading: "Synthetic boundaries", level: 1, content
})]);
const contentHash = manuscriptContentHash(sections);
const title = "SW25 合成文稿离线验收";
const input = buildResearchWordExportInput({
  job: { projectId: 1, manuscriptId: 2, revisionId: 3, revisionContentHash: contentHash, toolchainVersion: "docx+libreoffice-v1" },
  manuscript: { title }, revision: { revisionNo: 1, contentHash }, sections
} as Parameters<typeof buildResearchWordExportInput>[0]);
const generated = generateResearchWordExport(input);
const gates = await runResearchWordGates({ bytes: generated.bytes, expectedTitle: title, workspace, config: loadResearchWordWorkerConfig() });
assert.deepEqual(Object.values(gates).map((gate) => gate.status), ["passed", "passed", "passed"]);
const text = await readFile(join(workspace, "rendered.txt"), "utf8");
const markers = [...paragraphs, ...numbered, ...bullets, "RESTART_A", "RESTART_B", "INDEPENDENT_A", "INDEPENDENT_B", "TABLE_END", "CODE_END"];
for (const marker of markers) assert.equal(text.split(marker).length - 1, 1, `rendered marker ${marker} must occur exactly once`);
for (const [ordinal, marker] of [["3.", "ITEM_0_END"], ["202.", "ITEM_199_END"], ["203.", "ITEM_200_END"],
  ["1.", "RESTART_A"], ["2.", "RESTART_B"], ["5)", "INDEPENDENT_A"], ["6)", "INDEPENDENT_B"]]) {
  assert.ok(new RegExp(`${ordinal!.replace(/[.)]/g, "\\$&")}\\s*${marker}`).test(text), `rendered ordinal ${ordinal} ${marker}`);
}
assert.ok(text.replace(/\s/g, "").includes("合成正文中文校验"));
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const pages = (await readdir(workspace)).filter((name) => /^page-\d+\.png$/.test(name)).sort();
const report = {
  syntheticOnly: true, databaseQueries: 0, gates,
  generatorVersion: generated.manifest.generatorVersion,
  structure: { paragraphs: paragraphs.length, numberedItems: numbered.length, bulletItems: bullets.length,
    groupSizes: [input.revision.sections[0]!.blocks.length, ...input.revision.sections[0]!.continuationGroups!.map((group) => group.length)],
    exactRenderedMarkers: markers.length, nativeListOrdinalsChecked: [3, 202, 203, 1, 2, 5, 6],
    tableAndCodePreserved: true, cjkTextExtracted: true },
  hashes: { sourceDocx: sha256(generated.bytes), pdf: sha256(await readFile(join(workspace, "rendered/source.pdf"))),
    renderedText: sha256(text), pages: await Promise.all(pages.map(async (name) => ({ name, sha256: sha256(await readFile(join(workspace, name))) }))) }
};
await writeFile(join(workspace, "result.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ workspace, ...report }));
