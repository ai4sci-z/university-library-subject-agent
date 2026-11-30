import assert from "node:assert/strict";
import { test } from "node:test";
import { mapCrossrefJournal, mapDoajJournal, journalRowsToCsv } from "../scripts/fetch-journals.js";
import { parseCsv } from "../src/lib/csv-parser.js";
import { buildJournalImportPlan } from "../src/lib/journal-import-plan.js";
import { buildMetadataImportPlan } from "../src/lib/metadata-import-quality.js";

const crossref = { title: ' Journal, "Research" ', ISSN: ["0378-5955"], publisher: " Publisher " };
const doaj = { title: "Open Journal", eissn: "0378-5955", publisher: { name: "OA Publisher" }, language: ["EN"] };

test("a large Crossref DOI count is metadata, not evidence of core-journal qualification", () => {
  const row = mapCrossrefJournal("理学", { ...crossref, counts: { "total-dois": 5_000_000 } });
  assert.equal(row.isCore, undefined);
  assert.equal(row.name, 'Journal, "Research"');
  assert.equal(row.issn, "0378-5955");
  assert.equal(row.publisher, "Publisher");
  assert.match(row.description, /5000000/);
});

test("missing, zero and threshold DOI counts do not assert core or non-core status", () => {
  for (const count of [undefined, 0, 5000, 5001]) {
    const row = mapCrossrefJournal("工学", { ...crossref, counts: count === undefined ? undefined : { "total-dois": count } });
    assert.equal(row.isCore, undefined, `DOI count ${count}`);
  }
});

test("DOAJ membership does not assert core or non-core qualification", () => {
  const row = mapDoajJournal("医学", doaj);
  assert.equal(row.isCore, undefined);
  assert.equal(row.issn, doaj.eissn);
  assert.equal(row.publisher, doaj.publisher.name);
  assert.match(row.description, /DOAJ/);
});

test("unknown qualification stays blank through CSV and both existing import plans", () => {
  const rows = [mapCrossrefJournal("理学", { ...crossref, counts: { "total-dois": 9000 } }), mapDoajJournal("医学", doaj)];
  const csv = journalRowsToCsv(rows);
  const parsed = parseCsv(csv);
  assert.deepEqual(parsed.map(row => row.is_core), ["", ""]);
  assert.deepEqual(parsed.map(row => row.name), rows.map(row => row.name));
  const legacy = buildJournalImportPlan(parsed);
  const quality = buildMetadataImportPlan(csv);
  for (const plan of [legacy, quality]) {
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.records.length, 2);
    for (const record of plan.records) {
      assert.equal(Object.hasOwn(record.values, "isCore"), false);
    }
  }
});

test("explicit verified boolean values remain compatible with the existing CSV contract", () => {
  const row = mapCrossrefJournal("理学", crossref);
  for (const verified of [true, false]) {
    const csv = journalRowsToCsv([{ ...row, isCore: verified }]);
    assert.equal(parseCsv(csv)[0]?.is_core, verified ? "1" : "0");
    const plan = buildMetadataImportPlan(csv);
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.records[0]?.values.isCore, verified);
  }
});
