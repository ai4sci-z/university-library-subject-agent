import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseResearchSourceAsync } from "../src/lib/research-ingestion-parser.ts";
import { LocalResearchObjectStore, ResearchObjectValidationError } from "../src/lib/research-object-store.ts";
import { researchIngestionFormatFixtures, researchIngestionPdfLiteralText } from "./fixtures/research-ingestion-formats.ts";

test("four real corpus formats pass object validation and preserve parser-specific provenance offline", async (t) => {
  const fetchGuard = t.mock.method(globalThis, "fetch", async () => { throw new Error("Corpus format fixtures must stay offline"); });
  const directory = await mkdtemp(join(tmpdir(), "research-format-fixtures-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new LocalResearchObjectStore(join(directory, "objects"));
  for (const fixture of researchIngestionFormatFixtures()) {
    await t.test(fixture.name, async () => {
      const sourcePath = join(directory, fixture.name);
      await writeFile(sourcePath, fixture.buffer);
      const stored = await store.putFile({ sourcePath, originalFilename: fixture.name, declaredMimeType: fixture.mimeType });
      assert.equal(stored.mimeType, fixture.mimeType);
      assert.equal(stored.detectedFormat, fixture.detectedFormat === "text" ? "txt" : fixture.detectedFormat);
      const bytes = await store.read(stored.objectKey);
      assert.deepEqual(bytes, fixture.buffer);
      const parsed = await parseResearchSourceAsync({ bytes, mimeType: stored.mimeType });
      assert.ok(parsed.blocks.some((block) => block.text.includes(fixture.expectedText)));
      assert.ok(parsed.blocks.every((block) => block.locator.sourceKind === fixture.sourceKind));
      if (fixture.mimeType === "text/plain") {
        assert.equal(parsed.blocks[0]?.kind, "paragraph");
        assert.equal(parsed.blocks[0]?.text, "# Literal TXT heading");
      } else if (fixture.mimeType === "text/markdown") {
        assert.equal(parsed.blocks[0]?.kind, "heading");
        assert.deepEqual(parsed.blocks[1]?.locator.headingPath, ["Markdown heading"]);
      } else if (fixture.sourceKind === "pdf") {
        assert.ok(parsed.blocks.every((block) => block.locator.pageStart === 1));
        assert.ok(parsed.blocks.some((block) => block.text === researchIngestionPdfLiteralText));
      } else {
        const paragraph = parsed.blocks.find((block) => block.text === fixture.expectedText);
        assert.ok(paragraph?.locator.paragraphStart);
        assert.ok(paragraph?.locator.headingPath.includes("Methods"));
      }
    });
  }
  const sourcePath = join(directory, "forged.pdf");
  await writeFile(sourcePath, "Plain text cannot become a PDF by changing its name.");
  await assert.rejects(store.putFile({ sourcePath, originalFilename: "forged.pdf", declaredMimeType: "application/pdf" }),
    (error: unknown) => error instanceof ResearchObjectValidationError);
  assert.equal(fetchGuard.mock.callCount(), 0);
});
