import { buildResearchSummaryPdf, researchSummaryPdfManifest } from "../../../frontend/e2e/fixtures/research-summary-pdf.ts";
import { generateResearchWordExport } from "../../src/lib/research-word-export.ts";
import type { ResearchObjectMimeType } from "../../src/lib/research-object-store.ts";

export const researchIngestionPdfLiteralText = "Literal /Encrypt is ordinary documentation text.";

export interface ResearchFormatFixture {
  name: string;
  mimeType: ResearchObjectMimeType;
  detectedFormat: string;
  sourceKind: "text" | "pdf" | "docx";
  buffer: Buffer;
  expectedText: string;
}

/** Locally authored document bytes, with no model or network dependencies. */
export function researchIngestionFormatFixtures(): ResearchFormatFixture[] {
  const expectedDocxText = "DOCX corpus evidence preserves paragraph provenance.";
  const docx = generateResearchWordExport({
    revision: {
      projectPublicId: "11111111-1111-4111-8111-111111111111",
      manuscriptPublicId: "22222222-2222-4222-8222-222222222222",
      revisionPublicId: "33333333-3333-4333-8333-333333333333",
      revisionNumber: 1,
      revisionContentHash: "a".repeat(64),
      title: "Corpus format evidence",
      sections: [{
        sectionKey: "methods", heading: "Methods", level: 1, sortOrder: 0,
        blocks: [{ kind: "paragraph", runs: [{ kind: "text", text: expectedDocxText }] }]
      }]
    },
    references: [],
    provenance: { pipelineVersion: "local-format-fixture-v1", sourceSnapshotHashes: [] }
  }, {
    now: () => new Date("2026-09-16T00:00:00.000Z"),
    uuid: () => "44444444-4444-4444-8444-444444444444"
  });
  return [
    {
      name: "format-evidence.txt", mimeType: "text/plain", detectedFormat: "text", sourceKind: "text",
      buffer: Buffer.from("# Literal TXT heading\n\nTXT corpus evidence keeps the hash character.\n"),
      expectedText: "TXT corpus evidence keeps the hash character."
    },
    {
      name: "format-evidence.markdown", mimeType: "text/markdown", detectedFormat: "markdown", sourceKind: "text",
      buffer: Buffer.from("# Markdown heading\n\nMarkdown corpus evidence retains its heading path.\n"),
      expectedText: "Markdown corpus evidence retains its heading path."
    },
    {
      name: "format-evidence.pdf", mimeType: "application/pdf", detectedFormat: "pdf", sourceKind: "pdf",
      buffer: buildResearchSummaryPdf([researchIngestionPdfLiteralText]), expectedText: researchSummaryPdfManifest.expectedText[0]
    },
    {
      name: "format-evidence.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      detectedFormat: "docx", sourceKind: "docx", buffer: docx.bytes, expectedText: expectedDocxText
    }
  ];
}
