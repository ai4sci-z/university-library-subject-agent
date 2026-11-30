import { JOURNAL_IMPORT_FIELD_LIMITS, JOURNAL_SOURCE_FIELD_MAPPING } from "./academic-metadata.js";
import type { CsvSourceRecord } from "./csv-parser.js";

export interface MetadataSourceValue { value: string; truncated?: true; redacted?: true }
export interface MetadataSourceRow {
  line: number;
  startLine: number;
  endLine: number;
  values: Record<string, MetadataSourceValue>;
}
export interface MetadataImportTrace {
  schemaVersion: "journal-import-trace-v1";
  blankRecordsSkipped: number;
  rows: MetadataSourceRow[];
}
export interface MetadataFieldChange {
  field: string;
  before: MetadataSourceValue | null;
  after: MetadataSourceValue | null;
  comparison: "changed" | "unavailable";
}
export interface MetadataCorrectionRow {
  line: number;
  parentLine: number | null;
  status: "matched" | "unmatched" | "ambiguous" | "parent_snapshot_unavailable";
  changes: MetadataFieldChange[];
}
export interface MetadataImportCorrection {
  parentBatchId: number;
  parentSnapshotAvailable: boolean;
  rows: MetadataCorrectionRow[];
  unmatchedParentLines: number[] | null;
}

function sourceValue(value: string, target: string): MetadataSourceValue {
  if (target === "url" || target === "metadataSourceUrl") {
    if (value.trim()) {
      try {
        const url = new URL(value.trim());
        if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash
          || /[\u0000-\u0020\u007f]/.test(value.trim())) return { value: "", redacted: true };
      } catch { return { value: "", redacted: true }; }
    }
  }
  // Control bytes and URL credentials are never included in a historical snapshot.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return { value: "", redacted: true };
  const maxLength = Math.min(JOURNAL_IMPORT_FIELD_LIMITS[target] ?? 40, 2000);
  return { value: value.slice(0, maxLength), ...(value.length > maxLength ? { truncated: true as const } : {}) };
}

export function buildMetadataImportTrace(records: readonly CsvSourceRecord[], blankRecordsSkipped: number): MetadataImportTrace {
  return {
    schemaVersion: "journal-import-trace-v1", blankRecordsSkipped,
    rows: records.map(({ values, ...location }) => ({ ...location, values: Object.fromEntries(
      Object.entries(JOURNAL_SOURCE_FIELD_MAPPING).filter(([source]) => Object.hasOwn(values, source))
        .map(([source, target]) => [source, sourceValue(values[source]!, target)])
    ) }))
  };
}

function key(row: MetadataSourceRow): string | null {
  const name = row.values.name;
  const subject = row.values.subject;
  if (!name || !subject || name.truncated || name.redacted || subject.truncated || subject.redacted
    || !name.value.trim() || !subject.value.trim()) return null;
  return JSON.stringify([name.value.trim(), subject.value.trim()]);
}

function foldedKey(value: string): string { return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase(); }

export function buildMetadataImportCorrection(parentBatchId: number, parent: MetadataImportTrace | undefined, child: MetadataImportTrace): MetadataImportCorrection {
  const parentRows = parent?.rows ?? [];
  const groups = (rows: MetadataSourceRow[]) => {
    const result = new Map<string, MetadataSourceRow[]>();
    for (const row of rows) {
      const value = key(row);
      if (value !== null) result.set(foldedKey(value), [...(result.get(foldedKey(value)) ?? []), row]);
    }
    return result;
  };
  const previous = groups(parentRows);
  const current = groups(child.rows);
  const matched = new Set<number>();
  const rows = child.rows.map((row): MetadataCorrectionRow => {
    const value = key(row);
    const candidates = value === null ? [] : previous.get(foldedKey(value)) ?? [];
    const result: MetadataCorrectionRow = { line: row.line, parentLine: null,
      status: parent ? "unmatched" : "parent_snapshot_unavailable", changes: [] };
    if (!parent || value === null) return result;
    if (candidates.length > 1 || (current.get(foldedKey(value))?.length ?? 0) > 1) return { ...result, status: "ambiguous" };
    const before = candidates[0];
    // Even case/accent variants are not inferred corrections. Only an unchanged unique key matches.
    if (!before || key(before) !== value) return result;
    matched.add(before.line);
    result.parentLine = before.line; result.status = "matched";
    for (const field of Object.keys(JOURNAL_SOURCE_FIELD_MAPPING)) {
      const oldValue = before.values[field] ?? null;
      const newValue = row.values[field] ?? null;
      if (oldValue?.truncated || oldValue?.redacted || newValue?.truncated || newValue?.redacted) {
        result.changes.push({ field, before: oldValue, after: newValue, comparison: "unavailable" });
      } else if (oldValue?.value !== newValue?.value) {
        result.changes.push({ field, before: oldValue, after: newValue, comparison: "changed" });
      }
    }
    return result;
  });
  return { parentBatchId, parentSnapshotAvailable: parent !== undefined, rows,
    unmatchedParentLines: parent ? parentRows.filter((row) => !matched.has(row.line)).map((row) => row.line) : null };
}
