import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMetadataImportPlan, DEFAULT_QUALITY_RULES, QualityRulesSchema } from "../src/lib/metadata-import-quality.ts";

test("quality rules retain storage safety and allow three independent configurable checks", () => {
  assert.equal(QualityRulesSchema.safeParse({ ...DEFAULT_QUALITY_RULES, requireHttps: false }).success, false);
  assert.equal(QualityRulesSchema.safeParse({ ...DEFAULT_QUALITY_RULES, requiredFields: ["issn"] }).success, false);
  const rules = { ...DEFAULT_QUALITY_RULES, requiredFields: ["name", "subject", "publisher"], maxNameLength: 4, allowedSubjects: ["工学"] };
  const plan = buildMetadataImportPlan("name,subject,publisher,issn\n缺出版者,工学,,1234-5679\n过长的期刊名称,工学,出版社,1234-5679\n期刊,理学,出版社,1234-5678", rules);
  assert.deepEqual(plan.summary, { inputRows: 3, validRows: 0, invalidRows: 3, duplicateRows: 0 });
  assert.ok(plan.errors[0]?.fields.includes("publisher"));
  assert.ok(plan.errors[1]?.fields.includes("name"));
  assert.ok(plan.errors[2]?.fields.includes("subject"));
  assert.ok(plan.errors[2]?.fields.includes("issn"));
});

test("CSV normalization maps aliases, preserves false, and ignores empty optional values", () => {
  const plan = buildMetadataImportPlan('\uFEFFname,subject,is_core,source_name,official_url,description\r\n"  期刊  ", 工学 ,0,来源,https://journal.example.edu,"第一行\n第二行"\r\n', DEFAULT_QUALITY_RULES);
  assert.equal(plan.summary.validRows, 1);
  assert.deepEqual(plan.records[0]?.key, { name: "期刊", subject: "工学" });
  assert.equal(plan.records[0]?.values.isCore, false);
  assert.equal(plan.records[0]?.values.metadataSourceName, "来源");
  assert.equal(plan.records[0]?.values.description, "第一行\n第二行");
});

test("duplicate business keys invalidate every duplicate row instead of silently choosing one", () => {
  const plan = buildMetadataImportPlan("name,subject,publisher\nJournal,工学,第一出版社\njournal,工学,另一出版社\nOther,理学,出版社", DEFAULT_QUALITY_RULES);
  assert.deepEqual(plan.summary, { inputRows: 3, validRows: 1, invalidRows: 2, duplicateRows: 2 });
  assert.deepEqual(plan.errors.map((row) => row.line), [2, 3]);
  assert.equal(plan.records[0]?.values.name, "Other");
});

test("structurally invalid CSV, unsupported columns, oversized input and empty datasets fail before persistence", () => {
  for (const csv of ["name,subject\nA,B,LOST", "name,subject\nA", 'name,subject\n"A"junk,B', 'name,subject\nA"junk,B', "name,subject,secret\nA,B,x", "name,name\nA,B", "name,subject\n", "name,subject\n" + "A,B\n".repeat(201)]) {
    assert.throws(() => buildMetadataImportPlan(csv, DEFAULT_QUALITY_RULES));
  }
  assert.throws(() => buildMetadataImportPlan("汉".repeat(180_000), DEFAULT_QUALITY_RULES));
});

test("optional ISSN check uses the check digit; unsafe URLs never enter normalized records or error payloads", () => {
  const credentialUrl = new URL("https://journal.example.edu");
  credentialUrl.username = "fixture";
  credentialUrl.password = "PRIVATE_SENTINEL";
  const plan = buildMetadataImportPlan(`name,subject,issn,official_url\nA,工学,1234-5679,https://journal.example.edu\nB,工学,1234-5678,${credentialUrl.href}`, DEFAULT_QUALITY_RULES);
  assert.equal(plan.summary.validRows, 1);
  assert.equal(plan.summary.invalidRows, 1);
  assert.doesNotMatch(JSON.stringify(plan), /PRIVATE_SENTINEL/);
  assert.equal(buildMetadataImportPlan("name,subject,issn\nA,工学,legacy", { ...DEFAULT_QUALITY_RULES, validateIssn: false }).summary.validRows, 1);
});

test("empty CSV data records fail required checks while physical blank records remain accounted for", () => {
  const plan = buildMetadataImportPlan('name,subject\nGood,Engineering\n\n,\n"",""\nBad,\n');
  assert.deepEqual(plan.summary, { inputRows: 4, validRows: 1, invalidRows: 3, duplicateRows: 0 });
  assert.deepEqual(plan.errors.map((row) => row.line), [4, 5, 6]);
  assert.equal(plan.trace?.blankRecordsSkipped, 1);
  assert.deepEqual(plan.trace?.rows.map((row) => row.line), [2, 4, 5, 6]);
  assert.throws(() => buildMetadataImportPlan("name,subject\nGood,Engineering\n,,\n"), /列数/);
});

test("invalid business values remain inspectable before and after normalization", () => {
  const plan = buildMetadataImportPlan('name,subject,issn,description\r\n"  Journal A  ",Engineering,1234-5678,"first\r\nsecond"\r\n\r\nJournal B,,9999-9999,last\r\n');
  assert.equal(plan.summary.invalidRows, 2);
  assert.deepEqual(plan.trace?.rows.map(({ line, startLine, endLine }) => ({ line, startLine, endLine })), [
    { line: 2, startLine: 2, endLine: 3 }, { line: 4, startLine: 5, endLine: 5 }
  ]);
  assert.deepEqual(plan.trace?.rows[0]?.values.name, { value: "  Journal A  " });
  assert.deepEqual(plan.trace?.rows[0]?.values.issn, { value: "1234-5678" });
  assert.deepEqual(plan.trace?.rows[0]?.values.description, { value: "first\r\nsecond" });
  assert.deepEqual(plan.trace?.rows[1]?.values.subject, { value: "" });
});

test("source snapshots bound business fields and redact unsafe links without retaining credentials", () => {
  const privateUrl = new URL("https://example.test/path");
  privateUrl.username = "fixture";
  privateUrl.password = "SNAPSHOT_CREDENTIAL";
  const queryUrl = new URL("https://example.test/");
  queryUrl.searchParams.set("token", "SNAPSHOT_QUERY");
  const plan = buildMetadataImportPlan(`name,subject,issn,official_url,source_url,description\n${"A".repeat(170)},Engineering,bad,${privateUrl.href},${queryUrl.href},${"D".repeat(4000)}`);
  const values = plan.trace?.rows[0]?.values;
  assert.ok(values, "invalid rows need a controlled source snapshot");
  assert.equal(values.name?.value.length, 160);
  assert.equal(values.name?.truncated, true);
  assert.ok(values.description!.value.length <= 2000);
  assert.equal(values.description?.truncated, true);
  assert.equal(values.official_url?.redacted, true);
  assert.equal(values.source_url?.redacted, true);
  assert.doesNotMatch(JSON.stringify(plan.trace), /SNAPSHOT_CREDENTIAL|SNAPSHOT_QUERY/);
  assert.throws(() => buildMetadataImportPlan("name,subject,password\nA,Engineering,hidden"), /不支持的字段/);
});
