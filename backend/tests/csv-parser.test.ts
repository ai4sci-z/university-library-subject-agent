import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCsv, parseCsvRecords } from "../src/lib/csv-parser.ts";

test("期刊 CSV 解析支持 BOM、引号逗号、转义引号和字段换行", () => {
  const rows = parseCsv('\uFEFFname,description,is_core\r\n"核心,期刊","第一行\n第二行，含""引号""",true\r\n');
  assert.deepEqual(rows, [{ name: "核心,期刊", description: "第一行\n第二行，含\"引号\"", is_core: "true" }]);
});

test("located CSV distinguishes blank lines, empty fields and quoted multiline values", () => {
  const csv = '\uFEFFname,description\r\n\r\n,\r\n"",""\r\n" A ","one\r\ntwo,\"\"three\"\""\r\nB,last';
  const parsed = parseCsvRecords(csv, { strictColumns: true });
  assert.equal(parsed.blankRecordsSkipped, 1);
  assert.deepEqual(parsed.records, [
    { line: 3, startLine: 3, endLine: 3, values: { name: "", description: "" } },
    { line: 4, startLine: 4, endLine: 4, values: { name: "", description: "" } },
    { line: 5, startLine: 5, endLine: 6, values: { name: " A ", description: 'one\r\ntwo,"three"' } },
    { line: 6, startLine: 7, endLine: 7, values: { name: "B", description: "last" } }
  ]);
  assert.deepEqual(parseCsv(csv), [{ name: "A", description: 'one\r\ntwo,"three"' }, { name: "B", description: "last" }]);
});

test("located parser checks empty-row widths, retains quoted EOF and treats spaces as CSV data", () => {
  assert.throws(() => parseCsvRecords("a,b\n,,\n", { strictColumns: true }), /列数/);
  assert.throws(() => parseCsvRecords("a,b\n   \n", { strictColumns: true }), /列数/);
  assert.deepEqual(parseCsvRecords('a\n""', { strictColumns: true }).records[0]?.values, { a: "" });
  assert.equal(parseCsvRecords("a\n\n").blankRecordsSkipped, 1);
  assert.equal(parseCsvRecords("a\n").blankRecordsSkipped, 0);
  assert.deepEqual(parseCsv("a,b\n,\nA,B", { strictColumns: true }), [{ a: "A", b: "B" }]);
  assert.deepEqual(parseCsv("a,b\nA,B,legacy-extra"), [{ a: "A", b: "B" }]);
});

test("generic strict CSV checks nonphysical empty records before legacy empty-value filtering", () => {
  for (const row of [",,", '""', "   "]) {
    assert.throws(() => parseCsv(`a,b\n${row}\nA,B`, { strictColumns: true }), /列数/);
    assert.deepEqual(parseCsv(`a,b\n${row}\nA,B`), [{ a: "A", b: "B" }]);
  }
  assert.deepEqual(parseCsv('a,b\r\n\r\n,\r\n"",""\r\nA,B\r\n', { strictColumns: true }), [{ a: "A", b: "B" }]);
});

test("期刊 CSV 解析拒绝未闭合引号和重复表头", () => {
  assert.throws(() => parseCsv("name,name\na,b\n"), /表头不能重复/);
  assert.throws(() => parseCsv('name,description\n"a,b\n'), /未闭合的引号/);
});
