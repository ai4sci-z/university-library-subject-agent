import { createCsv } from "./csv.js";
import type { MetadataImportBatchDetail } from "./metadata-import-store.js";

type ExportBatch = Omit<MetadataImportBatchDetail, "createdAt" | "appliedAt"> & {
  createdAt: string | Date;
  appliedAt: string | Date | null;
};

export function metadataImportCsv(batch: ExportBatch, exportedAt: Date) {
  const prefix = [batch.id, batch.sourceName, batch.inputHash, batch.status, batch.parentBatchId,
    batch.createdAt, batch.appliedAt, exportedAt, JSON.stringify(batch.rules), JSON.stringify(batch.result),
    batch.plan.summary.inputRows, batch.plan.summary.validRows, batch.plan.summary.invalidRows, batch.plan.summary.duplicateRows];
  const sourceRows = new Map(batch.plan.trace?.rows.map((row) => [row.line, row]));
  const corrections = new Map(batch.plan.correction?.rows.map((row) => [row.line, row]));
  const rows = [
    ...batch.plan.records.map((record) => ({ line: record.line, kind: "valid", fields: "", message: "", values: JSON.stringify(record.values) })),
    ...batch.plan.errors.map((error) => ({ line: error.line, kind: "invalid", fields: error.fields.join(";"), message: error.message, values: "" }))
  ].sort((a, b) => a.line - b.line);
  return createCsv([
    "batch_id", "source_name", "input_hash", "status", "parent_batch_id", "created_at", "applied_at", "exported_at", "rules", "result",
    "input_rows", "valid_rows", "invalid_rows", "duplicate_rows", "line", "row_status", "fields", "message", "values",
    "snapshot_status", "blank_records_skipped", "source_start_line", "source_end_line", "source_values",
    "correction_status", "parent_record", "field_changes", "unmatched_parent_records"
  ], rows.length ? rows.map((entry) => {
    const source = sourceRows.get(entry.line);
    const correction = corrections.get(entry.line);
    return [...prefix, entry.line, entry.kind, entry.fields, entry.message, entry.values,
      source ? "available" : "unavailable", batch.plan.trace?.blankRecordsSkipped,
      source?.startLine, source?.endLine, source ? JSON.stringify(source.values) : "",
      correction?.status ?? (batch.parentBatchId ? "unavailable" : "not_applicable"), correction?.parentLine,
      correction ? JSON.stringify(correction.changes) : "",
      batch.plan.correction?.unmatchedParentLines ? JSON.stringify(batch.plan.correction.unmatchedParentLines) : ""];
  }) : [[...prefix, "", "", "", "", "", "unavailable", "", "", "", "", "unavailable", "", "", ""]]);
}
