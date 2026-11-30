import assert from "node:assert/strict";
import { test } from "node:test";
import { serializeManuscriptRevision } from "../src/lib/manuscript-export.ts";
import { manuscriptContentHash, normalizeManuscriptSections } from "../src/lib/manuscript-sections.ts";

const sections = normalizeManuscriptSections([
  { sectionKey: "section_one", heading: "Introduction", level: 1, content: "  exact whitespace\n\n中文 😀 <tag> & \\\"\t\n" },
  { sectionKey: "section_two", heading: "Empty section", level: 3, content: "" },
  { sectionKey: "section_end", heading: "Conclusion", level: 2, content: "Final paragraph\n" }
]);
const identity = { projectId: 7, manuscriptId: 11, revisionId: 13, revisionNo: 2,
  title: "../../Unsafe title.docx", contentHash: manuscriptContentHash(sections) };

test("TXT/JSON preserve ordered saved strings, revision identity and accurate file types", () => {
  const result = serializeManuscriptRevision({ ...identity, format: "json",
    sections: [...sections].reverse().map(section => ({ ...section, createdBy: 99 })) });
  assert.equal(result.mimeType, "application/json;charset=utf-8");
  assert.match(result.fileName, /^manuscript-11-revision-13-v2\.json$/);
  assert.equal(result.revisionId, identity.revisionId);
  assert.equal(result.contentHash, identity.contentHash);
  const parsed = JSON.parse(result.content);
  assert.deepEqual(parsed, { schemaVersion: "manuscript-revision-export-v1", ...identity, sections });
  assert.equal(result.sectionCount, 3);
  assert.equal(result.characterCount, sections.reduce((total, section) => total + section.heading.length + section.content.length, 0));
  const txt = serializeManuscriptRevision({ ...identity, format: "txt", sections: [...sections].reverse() });
  assert.equal(txt.mimeType, "text/plain;charset=utf-8");
  assert.equal(txt.fileName, "manuscript-11-revision-13-v2.txt");
  assert.ok(txt.content.includes(`Revision: 13 (v2)\nSHA-256: ${identity.contentHash}`));
  assert.ok(txt.content.endsWith(sections.map(section => `${section.heading}\n\n${section.content}`).join("\n\n")));
  assert.doesNotMatch(txt.mimeType, /word|officedocument/);
});

test("both formats export the full 500000-character budget and reject excess or incomplete revisions", () => {
  const full = normalizeManuscriptSections(Array.from({ length: 10 }, (_, index) => ({
    sectionKey: `section_${index}`, heading: `Heading ${index}`, level: 1,
    content: `${String(index).repeat(49_981)}\nTHE-END-${index}`
  })));
  assert.equal(full.reduce((sum, section) => sum + section.heading.length + section.content.length, 0), 500_000);
  for (const format of ["txt", "json"] as const) {
    const result = serializeManuscriptRevision({ ...identity, contentHash: manuscriptContentHash(full), sections: full, format });
    assert.equal(result.characterCount, 500_000);
    if (format === "json") assert.deepEqual(JSON.parse(result.content).sections, full);
    else for (const section of full) assert.ok(result.content.includes(`${section.heading}\n\n${section.content}`));
  }
  const oversized = [{ ...full[0]!, heading: "H", content: "x".repeat(500_000) }];
  for (const format of ["txt", "json"] as const) {
    assert.throws(() => serializeManuscriptRevision({ ...identity, sections: oversized, format }), { code: "PAYLOAD_TOO_LARGE" });
    assert.throws(() => serializeManuscriptRevision({ ...identity, sections: sections.slice(0, 2), format }), { code: "CONFLICT" });
    assert.throws(() => serializeManuscriptRevision({ ...identity, sections: [], format }), { code: "CONFLICT" });
  }
});
