import assert from "node:assert/strict";
import { test } from "node:test";
import { createCsv } from "../src/lib/csv.ts";

test("CSV 使用 UTF-8 BOM、CRLF 和 RFC4180 引号转义", () => {
  const csv = createCsv(["标题", "备注"], [["中文", '含逗号,换行\n和"引号"'], [null, undefined]]);
  assert.equal(csv.charCodeAt(0), 0xFEFF);
  assert.equal(csv, '\uFEFF"标题","备注"\r\n"中文","含逗号,换行\n和""引号"""\r\n"",""\r\n');
});

test("CSV 将不可信公式前缀作为文本导出，包括空白和控制字符前缀", () => {
  for (const value of ["=1+1", "+1+1", "-1+1", "@SUM(1)", " \t=1+1", "\t标题", "\r标题", "\n标题", "\uFEFF=1+1", "＝1+1", "＋1+1", "－1+1", "＠SUM(1)"]) {
    const csv = createCsv(["标题"], [[value]]);
    assert.equal(csv, `\uFEFF"标题"\r\n"'${value}"\r\n`, JSON.stringify(value));
  }
  assert.equal(createCsv(["数值"], [[-3], [0], ["普通标题"], ["公式 x=1"], ["'已是文本"]]),
    '\uFEFF"数值"\r\n"-3"\r\n"0"\r\n"普通标题"\r\n"公式 x=1"\r\n"\'已是文本"\r\n');
});

test("CSV 时间使用稳定 ISO 格式，不受机器本地时区影响", () => {
  assert.equal(createCsv(["时间"], [[new Date("2026-09-14T00:00:00+08:00")]]),
    '\uFEFF"时间"\r\n"2026-09-13T16:00:00.000Z"\r\n');
});
