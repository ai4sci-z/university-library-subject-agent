import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveAnalyticsWindow, shanghaiDateKey } from "../src/api/analytics.ts";

test("analytics.trends 默认窗口保持最近 30 个上海自然日", () => {
  const now = new Date("2026-09-15T03:00:00.000Z");
  const window = resolveAnalyticsWindow(undefined, now);
  assert.deepEqual({ from: window.from, to: window.to, days: window.days }, { from: "2026-08-17", to: "2026-09-15", days: 30 });
});

test("analytics.trends 日期参数是含首尾两天的上海自然日窗口", () => {
  const window = resolveAnalyticsWindow({ from: "2026-09-01", to: "2026-09-03" });
  assert.equal(window.days, 3);
  assert.equal(shanghaiDateKey(window.fromDate), "2026-09-01");
  assert.equal(shanghaiDateKey(new Date(window.toExclusiveDate.getTime() - 1)), "2026-09-03");
});

test("analytics.trends 拒绝反向、非法和过长日期窗口", () => {
  assert.throws(() => resolveAnalyticsWindow({ from: "2026-09-03", to: "2026-09-01" }), { code: "BAD_REQUEST", message: "统计日期范围无效" });
  assert.throws(() => resolveAnalyticsWindow({ from: "2026-02-30", to: "2026-03-01" }), { code: "BAD_REQUEST", message: "统计日期范围无效" });
  assert.throws(() => resolveAnalyticsWindow({ from: "2025-01-01", to: "2026-01-02" }), { code: "BAD_REQUEST", message: "统计日期范围不能超过 366 天" });
});
