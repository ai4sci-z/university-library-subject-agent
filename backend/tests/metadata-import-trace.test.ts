import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMetadataImportPlan, DEFAULT_QUALITY_RULES } from "../src/lib/metadata-import-quality.ts";
import { buildMetadataImportCorrection, buildMetadataImportTrace } from "../src/lib/metadata-import-trace.ts";
import { metadataImportCsv } from "../src/lib/metadata-import-export.ts";
import { parseCsv } from "../src/lib/csv-parser.ts";

const plan = (rows: string) => buildMetadataImportPlan(`name,subject,issn,publisher\n${rows}`);

test("correction matches only unique unchanged business keys despite reorder, insertion and removal", () => {
  const parent = plan("A,Engineering,bad,P\nB,Science,1234-5679,Q\nRemoved,Science,,R");
  const child = plan("B,Science,1234-5679,Q\nNew,Science,,N\nA,Engineering,1234-5679,P");
  const correction = buildMetadataImportCorrection(7, parent.trace, child.trace!);
  assert.deepEqual(correction.rows.map(({ line, parentLine, status }) => ({ line, parentLine, status })), [
    { line: 2, parentLine: 3, status: "matched" }, { line: 3, parentLine: null, status: "unmatched" },
    { line: 4, parentLine: 2, status: "matched" }
  ]);
  assert.deepEqual(correction.unmatchedParentLines, [4]);
  assert.deepEqual(correction.rows[2]?.changes, [{ field: "issn", before: { value: "bad" }, after: { value: "1234-5679" }, comparison: "changed" }]);
  assert.deepEqual(correction.rows[0]?.changes, []);
  assert.equal(parent.trace?.rows[0]?.values.issn?.value, "bad");
});

test("missing or changed keys, duplicates and legacy parents never manufacture row-number matches", () => {
  const cases = [
    ["A,,bad,P", "A,Engineering,1234-5679,P", "unmatched"],
    ["A,Engineering,bad,P", "Renamed,Engineering,1234-5679,P", "unmatched"],
    ["A,Engineering,bad,P", "a,Engineering,1234-5679,P", "unmatched"],
    ["A,Engineering,bad,P\nA,Engineering,bad,Q", "A,Engineering,1234-5679,P", "ambiguous"],
    ["A,Engineering,bad,P", "A,Engineering,1234-5679,P\na,Engineering,1234-5679,P", "ambiguous"],
    [`${"A".repeat(161)},Engineering,bad,P`, `${"A".repeat(160)},Engineering,1234-5679,P`, "unmatched"]
  ];
  for (const [before, after, status] of cases) {
    const result = buildMetadataImportCorrection(1, plan(before!).trace, plan(after!).trace!);
    assert.equal(result.rows[0]?.status, status);
    assert.equal(result.rows[0]?.parentLine, null);
    assert.deepEqual(result.rows[0]?.changes, []);
  }
  const legacy = buildMetadataImportCorrection(1, undefined, plan("A,Engineering,1234-5679,P").trace!);
  assert.equal(legacy.parentSnapshotAvailable, false);
  assert.equal(legacy.unmatchedParentLines, null);
  assert.equal(legacy.rows[0]?.status, "parent_snapshot_unavailable");
  assert.deepEqual(legacy.rows[0]?.changes, []);
});

test("redacted or truncated values are never asserted equal or different", () => {
  const before = buildMetadataImportPlan(`name,subject,description,official_url\nA,Engineering,${"D".repeat(2100)},broken-link`);
  const after = buildMetadataImportPlan(`name,subject,description,official_url\nA,Engineering,${"D".repeat(2000)},https://example.test`);
  const result = buildMetadataImportCorrection(1, before.trace, after.trace!);
  assert.equal(result.rows[0]?.status, "matched");
  assert.deepEqual(result.rows[0]?.changes.map(({ field, comparison }) => ({ field, comparison })), [
    { field: "description", comparison: "unavailable" }, { field: "official_url", comparison: "unavailable" }
  ]);
});

test("snapshot helper admits only known own business fields", () => {
  const values = Object.assign(Object.create({ name: "inherited" }), { subject: "Engineering", password: "SYNTHETIC_UNKNOWN", issn: "bad" });
  const trace = buildMetadataImportTrace([{ line: 2, startLine: 2, endLine: 2, values }], 0);
  assert.deepEqual(trace.rows[0]?.values, { subject: { value: "Engineering" }, issn: { value: "bad" } });
  assert.doesNotMatch(JSON.stringify(trace), /SYNTHETIC_UNKNOWN|inherited/);
});

test("CSV exports trace and conservative differences with formula protection and explicit legacy absence", () => {
  const parent = plan("=FORMULA(),Engineering,bad,P");
  const child = plan("=FORMULA(),Engineering,1234-5679,P");
  child.correction = buildMetadataImportCorrection(1, parent.trace, child.trace!);
  const batch = { id: 2, sourceName: "=SOURCE()", inputHash: "a".repeat(64), rules: DEFAULT_QUALITY_RULES,
    status: "validated" as const, parentBatchId: 1, createdAt: new Date("2026-09-17T00:00:00Z"),
    appliedAt: null, result: null, plan: child, snapshotStatus: "available" as const };
  const output = parseCsv(metadataImportCsv(batch, new Date("2026-09-17T01:00:00Z")));
  assert.equal(output[0]?.source_name, "'=SOURCE()");
  assert.equal(output[0]?.snapshot_status, "available");
  assert.equal(output[0]?.correction_status, "matched");
  assert.equal(output[0]?.parent_record, "2");
  assert.equal(JSON.parse(output[0]!.source_values!).name.value, "=FORMULA()");
  assert.equal(JSON.parse(output[0]!.field_changes!)[0].before.value, "bad");
  // Nested source values occupy a JSON cell, never an executable spreadsheet cell.
  assert.ok(output[0]?.source_values?.startsWith("{"));
  const { trace: _trace, correction: _correction, ...oldPlan } = child;
  const old = parseCsv(metadataImportCsv({ ...batch, plan: oldPlan, snapshotStatus: "unavailable" }, new Date()));
  assert.equal(old[0]?.snapshot_status, "unavailable");
  assert.equal(old[0]?.source_values, "");
  assert.equal(old[0]?.field_changes, "");
  assert.equal(old[0]?.blank_records_skipped, "");
});

test("legacy empty batches still export their summary instead of a header-only CSV", () => {
  const emptyPlan = { schemaVersion: "journal-quality-v1" as const, records: [], errors: [],
    summary: { inputRows: 0, validRows: 0, invalidRows: 0, duplicateRows: 0 } };
  const batch = { id: 9, sourceName: "Legacy", inputHash: "a".repeat(64), rules: DEFAULT_QUALITY_RULES,
    status: "invalid" as const, parentBatchId: null, createdAt: new Date("2026-09-17T00:00:00Z"),
    appliedAt: null, result: null, plan: emptyPlan, snapshotStatus: "unavailable" as const };
  const rows = parseCsv(metadataImportCsv(batch, new Date()), { strictColumns: true });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.batch_id, "9");
  assert.equal(rows[0]?.source_name, "Legacy");
  assert.equal(rows[0]?.input_rows, "0");
  assert.equal(rows[0]?.snapshot_status, "unavailable");
  assert.equal(rows[0]?.line, "");
  assert.equal(rows[0]?.source_values, "");
});
