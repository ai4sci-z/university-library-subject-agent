import assert from "node:assert/strict";
import { test } from "node:test";
import { auditRouter } from "../src/api/audit.ts";
import { resourcesRouter } from "../src/api/resources.ts";
import { db } from "../src/db/client.ts";
import type { Context } from "../src/trpc.ts";

const admin: Context = { user: { id: 3, name: "测试管理员", role: "admin" }, authMethod: "local" };

test("审计导出经真实 procedure 拒绝匿名、用户和专家，拒绝前不读取数据库", async (t) => {
  const select = t.mock.method(db, "select", () => { throw new Error("unexpected database read"); });
  for (const role of [null, "user", "expert"] as const) {
    const caller = auditRouter.createCaller(role === null ? { user: null, authMethod: null } : {
      user: { id: 1, name: "测试用户", role }, authMethod: "local"
    });
    await assert.rejects(caller.export({}), { code: role === null ? "UNAUTHORIZED" : "FORBIDDEN" });
  }
  assert.equal(select.mock.callCount(), 0);
});

test("审计查询和导出在访问数据库前拒绝反向日期、无效时间和字段注入", async (t) => {
  const select = t.mock.method(db, "select", () => { throw new Error("unexpected database read"); });
  const caller = auditRouter.createCaller(admin);
  for (const input of [
    { from: "2026-09-15T00:00:00+08:00", to: "2026-09-14T23:59:59+08:00" },
    { from: "not-a-date" }, { from: null }, { from: true }, { from: 0 },
    { from: "2026-09-14T00:00:00" }, { from: "2026-02-30T00:00:00Z" },
    { includeSensitive: true }, { actorId: -1 }
  ]) {
    await assert.rejects(caller.export(input as never), { code: "BAD_REQUEST" });
    await assert.rejects(caller.list(input as never), { code: "BAD_REQUEST" });
  }
  assert.equal(select.mock.callCount(), 0);
});

test("资源导出拒绝非法分页而不会读取数据库", async (t) => {
  const select = t.mock.method(db, "select", () => { throw new Error("unexpected database read"); });
  await assert.rejects(resourcesRouter.createCaller({ user: null, authMethod: null }).export({ pageSize: 101 }), { code: "BAD_REQUEST" });
  assert.equal(select.mock.callCount(), 0);
});

test("统一资源导出在访问数据库前拒绝未知范围与反向年份", async (t) => {
  const select = t.mock.method(db, "select", () => { throw new Error("unexpected database read"); });
  const caller = resourcesRouter.createCaller({ user: null, authMethod: null });
  await assert.rejects(caller.export({ scope: "catalogs" } as never), { code: "BAD_REQUEST" });
  await assert.rejects(caller.export({ scope: "all", fromYear: 2026, toYear: 2025 } as never), { code: "BAD_REQUEST" });
  await assert.rejects(caller.export({ format: "xlsx" } as never), { code: "BAD_REQUEST" });
  assert.equal(select.mock.callCount(), 0);
});
