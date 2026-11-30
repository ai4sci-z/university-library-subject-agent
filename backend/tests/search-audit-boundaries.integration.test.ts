import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) throw new Error("Isolated MySQL is required");

test("检索超过5000条仍完整分页，审计导出超过10000条明确拒绝", { skip: !enabled }, async (t) => {
  const [{ db, pool }, { resources, auditLogs }, { eq, like }, { appRouter }, { parseCsv }] = await Promise.all([
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"),
    import("../src/api/root.ts"), import("../src/lib/csv-parser.ts")
  ]);
  const marker = `bounds-${randomUUID()}`;
  const caller = appRouter.createCaller({ user: { id: 300, role: "admin", name: "审计验收" }, authMethod: "local", requestId: marker });
  t.after(async () => {
    try {
      await db.delete(resources).where(eq(resources.sourceName, marker));
      await db.delete(auditLogs).where(eq(auditLogs.requestId, marker));
    } finally { await pool.end(); }
  });
  await t.test("资源检索与导出在5000边界之后仍对齐，等时间排序可重复", async () => {
    for (let start = 0; start < 5001; start += 500) {
      await db.insert(resources).values(Array.from({ length: Math.min(500, 5001 - start) }, (_, index) => ({
        title: `record-${start + index}`, subject: "工学", resourceType: "paper" as const, status: "published" as const,
        sourceName: marker, createdAt: new Date("2026-01-01T00:00:00Z")
      })));
    }
    const filters = { keyword: marker, type: "paper", page: 51, pageSize: 100 };
    const result = await caller.resources.unifiedSearch(filters);
    assert.equal(result.total, 5001);
    assert.equal(result.truncated, false);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0]?.title, "record-0");
    const again = await caller.resources.unifiedSearch(filters);
    assert.deepEqual(again, result);
    const csv = parseCsv(await caller.resources.export({ ...filters, scope: "all" }));
    assert.equal(csv.length, result.total);
    assert.equal(new Set(csv.map((row) => row.id)).size, result.total);
  });
  await t.test("审计CSV一万条完整导出，10001拒绝且记录安全失败事件", async () => {
    for (let start = 0; start < 10000; start += 500) {
      await db.insert(auditLogs).values(Array.from({ length: 500 }, () => ({
        actorId: 300, actorRole: "admin", action: marker, targetType: "fixture", requestId: marker
      })));
    }
    const csv = parseCsv(await caller.audit.export({ action: marker }));
    assert.equal(csv.length, 10000);
    assert.ok(csv.every((row) => Number.isFinite(Date.parse(row["导出时间"]!))));
    assert.equal(new Set(csv.map((row) => row["导出时间"])).size, 1);
    await db.insert(auditLogs).values({ actorId: 300, action: marker, targetType: "fixture", requestId: marker });
    await assert.rejects(caller.audit.export({ action: marker }), { code: "BAD_REQUEST", message: /10000/ });
    const failures = await caller.audit.list({ actorId: 300, action: "audit.export", outcome: "failure" });
    assert.ok(failures.items.some((row) => row.requestId === marker && row.reason === "BAD_REQUEST"));
  });
  await t.test("自由输入筛选不写入审计正文，失败原因不含数据库异常", async () => {
    const sentinel = "FILTER_PRIVATE_SENTINEL";
    await caller.resources.unifiedSearch({ keyword: sentinel, subject: sentinel });
    await caller.resources.list({ keyword: sentinel, subject: sentinel, type: "paper", page: 2, pageSize: 7 });
    await caller.resources.export({ keyword: sentinel, subject: sentinel });
    const selected = await db.select().from(auditLogs).where(eq(auditLogs.requestId, marker));
    assert.equal(JSON.stringify(selected).includes(sentinel), false);
    assert.ok(selected.some((row) => row.action === "resource.search.unified"));
    const ordinarySuccess = selected.find((row) => row.action === "resource.search.list" && row.outcome === "success");
    assert.ok(ordinarySuccess);
    assert.deepEqual(ordinarySuccess?.afterValue, {
      keywordPresent: true, subjectPresent: true, type: "paper", page: 2, pageSize: 7, resultCount: 0, total: 0
    });
    assert.ok(selected.some((row) => row.action === "resource.export"));
    await assert.rejects(caller.resources.list({ keyword: sentinel, type: "TYPE_PRIVATE_SENTINEL" }));
    const afterInvalidType = await db.select().from(auditLogs).where(eq(auditLogs.requestId, marker));
    assert.equal(JSON.stringify(afterInvalidType).includes("TYPE_PRIVATE_SENTINEL"), false);
    const failure = t.mock.method(db, "select", () => { throw new Error("SQL PRIVATE_SENTINEL"); });
    await assert.rejects(caller.resources.export({ keyword: sentinel }));
    failure.mock.restore();
    const listFailure = t.mock.method(db, "select", () => { throw new Error("SQL LIST_PRIVATE_SENTINEL"); });
    await assert.rejects(caller.resources.list({ keyword: sentinel }));
    listFailure.mock.restore();
    const logged = await db.select().from(auditLogs).where(like(auditLogs.action, "resource.export"));
    assert.ok(logged.some((row) => row.requestId === marker && row.outcome === "failure"));
    assert.equal(JSON.stringify(logged).includes("PRIVATE_SENTINEL"), false);
    const listFailures = await db.select().from(auditLogs).where(like(auditLogs.action, "resource.search.list"));
    assert.ok(listFailures.some((row) => row.requestId === marker && row.outcome === "failure" && row.reason === "INTERNAL_SERVER_ERROR"));
    assert.equal(JSON.stringify(listFailures).includes("LIST_PRIVATE_SENTINEL"), false);
  });
});
