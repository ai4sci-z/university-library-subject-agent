import { createHash } from "node:crypto";

export const researchSummaryPdfManifest = {
  title: "Research Summary and Context Packet Acceptance Fixture",
  license: "CC0-1.0",
  canonicalSource: "repository-generated:frontend/e2e/fixtures/research-summary-pdf.ts",
  expectedText: [
    "Evidence anchors must point back to the exact source passage.",
    "A context packet keeps selected and rejected evidence decisions reproducible.",
    "Revoked sources must not remain readable through summaries or agent output."
  ],
  sha256: "0ea45af2984d3d44ad0bb35720b51aa05ae168e633dcbc7af7faf1fabaa6663f"
} as const;

function pdfLiteral(value: string) {
  return value.replace(/([\\()])/g, "\\$1");
}

/**
 * Deterministic, standards-compliant one-page PDF authored for this repository.
 * It is generated locally rather than downloaded at test time, and its fixed checksum
 * prevents a Markdown/plain-text fixture from being renamed to .pdf unnoticed.
 */
export function buildResearchSummaryPdf(additionalLines: readonly string[] = []): Buffer {
  const lines = [
    researchSummaryPdfManifest.title,
    `License: ${researchSummaryPdfManifest.license}`,
    ...researchSummaryPdfManifest.expectedText,
    "The material is intentionally small so production acceptance sends only the minimum necessary text.",
    ...additionalLines
  ];
  const textCommands = lines.map((line, index) =>
    `${index === 0 ? "" : "T*\n"}(${pdfLiteral(line)}) Tj`).join("\n");
  const stream = `BT\n/F1 11 Tf\n72 720 Td\n16 TL\n${textCommands}\nET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}endstream`
  ];
  const chunks = [Buffer.from("%PDF-1.4\n% subject-agent deterministic fixture\n", "ascii")];
  const offsets = [0];
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.concat(chunks).length);
    chunks.push(Buffer.from(`${index + 1} 0 obj\n${objects[index]}\nendobj\n`, "ascii"));
  }
  const xrefOffset = Buffer.concat(chunks).length;
  const xref = [
    `xref\n0 ${objects.length + 1}\n`,
    "0000000000 65535 f \n",
    ...offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`),
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  ].join("");
  return Buffer.concat([...chunks, Buffer.from(xref, "ascii")]);
}

export function researchSummaryPdfSha256() {
  return createHash("sha256").update(buildResearchSummaryPdf()).digest("hex");
}
