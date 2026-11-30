import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { buildAnalyticsExport, type AnalyticsExportData } from "../src/lib/analytics-export.ts";
import { parseCsv } from "../src/lib/csv-parser.ts";
import { analyticsRouter } from "../src/api/analytics.ts";
import { db } from "../src/db/client.ts";
import type { Context } from "../src/trpc.ts";
import type { auditLogs } from "../src/db/schema.ts";

const exportedAt = new Date("2026-09-17T01:02:03.000Z");
const columns = ["section", "metric", "day", "subject", "value", "source", "exported_at", "from", "to",
  "period_days", "timezone", "selected_metric"];
const admin: Context = { user: { id: 37, name: "Analytics test", role: "admin" },
  authMethod: "local", requestId: "q50-unit-export" };
const data: AnalyticsExportData = {
  window: { from: "2032-02-29", to: "2032-03-01", days: 2, timezone: "Asia/Shanghai" },
  metric: "usage", additions: { registeredUsers: 5, resources: 11 },
  days: [{ day: "02-29", visits: 12, questions: 3, favorites: 2, tasks: 4 },
    { day: "03-01", visits: 8, questions: 4, favorites: 1, tasks: 2 }],
  bySubject: [{ subject: "Test subject", value: 20 }, { subject: "Comma, quote \" and\nnewline", value: 11 }]
};

for (const metric of ["usage", "tasks"] as const) test(`analytics export ${metric}: JSON schema and CSV agree exactly`, () => {
  const fixture = { ...structuredClone(data), metric };
  const before = structuredClone(fixture);
  const json = buildAnalyticsExport(fixture, "json", exportedAt);
  const csv = buildAnalyticsExport(fixture, "csv", exportedAt);
  assert.deepEqual(fixture, before, "Export must not mutate the query result");
  assert.equal(json.filename, "admin-analytics-basic-result.json");
  assert.equal(csv.filename, "admin-analytics-basic-result.csv");
  assert.equal(json.contentType, "application/json;charset=utf-8");
  assert.equal(csv.contentType, "text/csv;charset=utf-8");
  const payload = JSON.parse(json.body);
  assert.deepEqual(payload, {
    schemaVersion: 1, kind: "analytics-basic-result", source: "analytics.trends", exportedAt: exportedAt.toISOString(),
    dataScope: { from: "2032-02-29", to: "2032-03-01", periodDays: 2, timezone: "Asia/Shanghai" }, metric,
    summary: { visits: 20, questions: 7, favorites: 3, tasks: 6, interactions: 30, registeredUsers: 5, addedResources: 11 },
    trends: data.days, subjectRanking: data.bySubject
  });
  assert.equal(json.exportedAt, payload.exportedAt);
  assert.equal(csv.exportedAt, payload.exportedAt);
  assert.equal(csv.body.charCodeAt(0), 0xFEFF);
  const rows = parseCsv(csv.body, { strictColumns: true });
  assert.deepEqual(Object.keys(rows[0]!), columns);
  assert.equal(rows.length, 7 + 4 * 2 + 2);
  assert.equal(json.rowCount, rows.length);
  assert.equal(csv.rowCount, rows.length);
  const metadata = { source: "analytics.trends", exported_at: exportedAt.toISOString(),
    from: "2032-02-29", to: "2032-03-01", period_days: "2", timezone: "Asia/Shanghai", selected_metric: metric };
  assert.deepEqual(rows, [
    ...Object.entries(payload.summary).map(([key, value]) => ({ section: "summary", metric: key, day: "", subject: "", value: String(value), ...metadata })),
    ...data.days.flatMap((day) => (["visits", "questions", "favorites", "tasks"] as const).map((key) => ({
      section: "trend", metric: key, day: day.day, subject: "", value: String(day[key]), ...metadata }))),
    ...data.bySubject.map((item) => ({ section: "subject_ranking", metric: "visits", day: "", subject: item.subject, value: String(item.value), ...metadata }))
  ]);
});

test("analytics CSV escapes formula-bearing subjects without changing JSON values", () => {
  const subjects = ["=1+1", "+SUM(1,2)", "-2+3", "@SUM(1,2)", "  =1", "\t=1", "\r=1", "＝1", "＋1", "＠1", "－1"];
  const fixture = { ...data, bySubject: subjects.map((subject, index) => ({ subject, value: index + 1 })) };
  const json = JSON.parse(buildAnalyticsExport(fixture, "json", exportedAt).body);
  assert.deepEqual(json.subjectRanking, fixture.bySubject);
  const rows = parseCsv(buildAnalyticsExport(fixture, "csv", exportedAt).body, { strictColumns: true });
  assert.deepEqual(rows.filter((row) => row.section === "subject_ranking").map((row) => row.subject), subjects.map((subject) => `'${subject}`));
});

test("analytics empty and 366-day windows retain zero rows and every calendar day", () => {
  for (const days of [1, 366]) {
    const fixture: AnalyticsExportData = { window: { from: "2032-01-01", to: days === 1 ? "2032-01-01" : "2032-12-31", days, timezone: "Asia/Shanghai" },
      metric: "tasks", additions: { registeredUsers: 0, resources: 0 }, bySubject: [],
      days: Array.from({ length: days }, (_, index) => ({ day: new Date(Date.UTC(2032, 0, index + 1)).toISOString().slice(5, 10),
        visits: 0, questions: 0, favorites: 0, tasks: 0 })) };
    const csv = buildAnalyticsExport(fixture, "csv", exportedAt);
    const rows = parseCsv(csv.body, { strictColumns: true });
    assert.equal(rows.length, 7 + 4 * days);
    assert.equal(csv.rowCount, rows.length);
    assert.ok(rows.every((row) => row.value === "0"));
    assert.equal(new Set(rows.filter((row) => row.section === "trend").map((row) => row.day)).size, days);
  }
});

test("analytics export ACL denies anonymous, user, expert and kicked sessions before database work", async (t) => {
  const transaction = t.mock.method(db, "transaction", () => { throw new Error("Unexpected transaction"); });
  const select = t.mock.method(db, "select", () => { throw new Error("Unexpected select"); });
  const insert = t.mock.method(db, "insert", () => { throw new Error("Unexpected audit"); });
  for (const format of ["json", "csv"] as const) {
    for (const role of [null, "user", "expert"] as const) {
      const caller = analyticsRouter.createCaller({ user: role ? { id: 38, name: "Test", role } : null, authMethod: role ? "local" : null });
      await assert.rejects(caller.export({ format }), { code: role ? "FORBIDDEN" : "UNAUTHORIZED" });
    }
    await assert.rejects(analyticsRouter.createCaller({ user: null, authMethod: null, kicked: true }).export({ format }), { code: "UNAUTHORIZED" });
  }
  assert.equal(transaction.mock.callCount() + select.mock.callCount() + insert.mock.callCount(), 0);
});

test("analytics export validates format, metric, dates and unknown fields before database work", async (t) => {
  const transaction = t.mock.method(db, "transaction", () => { throw new Error("Unexpected transaction"); });
  const insert = t.mock.method(db, "insert", () => { throw new Error("Unexpected insert"); });
  for (const input of [undefined, {}, { format: "xml" }, { format: null }, { format: "CSV" },
    { format: "csv", metric: "cost" }, { format: "json", from: null }, { format: "json", from: 0 },
    { format: "json", from: "2032-2-29" }, { format: "csv", to: "2032-03-01T00:00:00Z" },
    { format: "json", includePrivate: true }, { format: "csv", actorId: 37 }, { format: "json", pageSize: 999 }]) {
    await assert.rejects(analyticsRouter.createCaller(admin).export(input as never), { code: "BAD_REQUEST" });
  }
  assert.equal(transaction.mock.callCount() + insert.mock.callCount(), 0);
});

test("analytics export requests a read-only repeatable-read snapshot and audits the completed envelope", async (t) => {
  const records: typeof auditLogs.$inferInsert[] = [];
  const transaction = t.mock.method(db, "transaction", async () => structuredClone(data) as never);
  const select = t.mock.method(db, "select", () => { throw new Error("Reader escaped transaction"); });
  t.mock.method(db, "insert", () => ({ values: async (row: typeof auditLogs.$inferInsert) => { records.push(row); } }) as never);
  for (const format of ["json", "csv"] as const) {
    const envelope = await analyticsRouter.createCaller(admin).export({ from: data.window.from, to: data.window.to, format });
    assert.equal(envelope.rowCount, 17);
    assert.deepEqual(transaction.mock.calls.at(-1)!.arguments[1], { isolationLevel: "repeatable read", accessMode: "read only" });
    assert.deepEqual(records.at(-1), { actorId: 37, actorRole: "admin", action: "analytics.export", targetType: "analytics_export",
      targetId: null, requestId: admin.requestId, ipHash: null, outcome: "success", reason: null,
      beforeValue: undefined, afterValue: { format, metric: "usage", from: data.window.from, to: data.window.to, days: 2, rowCount: 17 } });
  }
  assert.equal(transaction.mock.callCount(), 2);
  assert.equal(select.mock.callCount(), 0);
  assert.equal(records.length, 2);
});

for (const auditFails of [false, true]) test(`analytics export internal failure is private-safe even when failure audit ${auditFails ? "fails" : "succeeds"}`, async (t) => {
  const sentinel = "Q50_PRIVATE_SQL_PASSWORD_CONTENT";
  const records: typeof auditLogs.$inferInsert[] = [];
  t.mock.method(db, "transaction", async () => { throw new Error(sentinel); });
  t.mock.method(db, "insert", () => ({ values: async (row: typeof auditLogs.$inferInsert) => {
    records.push(row);
    if (auditFails) throw new Error("Q50_PRIVATE_AUDIT_PASSWORD");
  } }) as never);
  const response = await fetchRequestHandler({ endpoint: "/trpc", router: analyticsRouter, createContext: async () => admin,
    req: new Request(`http://127.0.0.1/trpc/export?input=${encodeURIComponent(JSON.stringify({ format: "csv" }))}`) });
  assert.equal(response.status, 500);
  const text = await response.text();
  assert.equal(JSON.parse(text).error.message, "分析导出失败，请稍后重试。");
  assert.equal(JSON.parse(text).error.data.code, "INTERNAL_SERVER_ERROR");
  assert.equal(text.includes("Q50_PRIVATE_"), false, "Internal SQL/audit detail must not enter an HTTP error response");
  assert.equal(text.includes("admin-analytics-basic-result"), false);
  assert.equal(records.length, 1);
  assert.equal(records[0]!.outcome, "failure");
  assert.equal(records[0]!.reason, "INTERNAL_SERVER_ERROR");
  assert.equal(JSON.stringify(records).includes(sentinel), false);
});

test("analytics export cannot return a body when its success audit fails", async (t) => {
  const records: typeof auditLogs.$inferInsert[] = [];
  t.mock.method(db, "transaction", async () => structuredClone(data) as never);
  t.mock.method(db, "insert", () => ({ values: async (row: typeof auditLogs.$inferInsert) => {
    records.push(row);
    if (row.outcome === "success") throw new Error("Q50_PRIVATE_AUDIT_PASSWORD");
  } }) as never);
  const response = await fetchRequestHandler({ endpoint: "/trpc", router: analyticsRouter, createContext: async () => admin,
    req: new Request(`http://127.0.0.1/trpc/export?input=${encodeURIComponent(JSON.stringify({ format: "json" }))}`) });
  const text = await response.text();
  assert.equal(response.status, 500);
  assert.equal(JSON.parse(text).error.message, "分析导出失败，请稍后重试。");
  assert.equal(JSON.parse(text).error.data.code, "INTERNAL_SERVER_ERROR");
  assert.equal(text.includes("Q50_PRIVATE_"), false);
  assert.equal(text.includes("analytics-basic-result"), false);
  assert.deepEqual(records.map((row) => row.outcome), ["success", "failure"]);
  assert.equal(records[1]!.reason, "INTERNAL_SERVER_ERROR");
});
