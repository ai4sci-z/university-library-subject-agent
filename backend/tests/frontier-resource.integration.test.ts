import assert from "node:assert/strict";
import { test } from "node:test";

const URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === URL;

test("学科资源前沿导读与独立前沿动态表保持分离并经审核公开", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `e2e-资源前沿-${Date.now()}`;
  const admin = appRouter.createCaller({ user: { id: 983002, name: "资源前沿管理员", role: "admin" }, authMethod: "local", requestId: marker, clientAddressHash: "frontier-resource-admin" });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: marker, clientAddressHash: "frontier-resource-public" });
  t.after(async () => {
    await db.delete(schema.resources).where(orm.eq(schema.resources.title, marker));
    await db.delete(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, marker));
    await pool.end();
  });
  const input = {
    title: marker, subject: "理学", resourceType: "frontier" as const,
    description: "自制的学科前沿专题导读，说明研究背景、关键问题和权威追踪入口。",
    sourceName: "高校理学前沿测试中心", url: "https://science.example.edu/topics/frontier-2026",
    publicationYear: 2026, rightsStatus: "official_link_only" as const
  };
  await assert.rejects(admin.resources.create({ ...input, sourceName: undefined }), /权威来源机构不能为空/);
  await assert.rejects(admin.resources.create({ ...input, rightsStatus: "unknown" }), /必须先核验权威来源入口/);
  const created = await admin.resources.create(input) as { id: number };
  await assert.rejects(publicCaller.resources.byId({ id: created.id }), /资源不存在/);
  await admin.resources.approve({ id: created.id, expectedStatus: "pending" });
  const detail = await publicCaller.resources.byId({ id: created.id });
  assert.equal(detail.sourceName, input.sourceName);
  assert.equal(detail.url, input.url);
  assert.equal(detail.resourceType, "frontier");
  const independent = await db.select({ value: orm.count() }).from(schema.frontierNews).where(orm.eq(schema.frontierNews.title, marker));
  assert.equal(independent[0]?.value, 0, "学科资源导读不得伪造为独立前沿动态记录");
});
