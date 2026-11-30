import assert from "node:assert/strict";
import { test } from "node:test";

const URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === URL;

test("学术著作以完整书目、目录与核验入口审核后公开", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `e2e-学术著作-${Date.now()}`;
  const admin = appRouter.createCaller({ user: { id: 983001, name: "著作管理员", role: "admin" }, authMethod: "local", requestId: marker, clientAddressHash: "book-admin" });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: marker, clientAddressHash: "book-public" });
  t.after(async () => { await db.delete(schema.resources).where(orm.eq(schema.resources.title, marker)); await db.delete(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, marker)); await pool.end(); });
  const input = {
    title: marker, subject: "哲学", resourceType: "reference" as const, author: "学术资源建设课题组",
    description: "自制学术著作书目说明，不包含第三方全文。", sourceName: "高校学术出版测试中心",
    publicationYear: 2026, isbn: "978-7-0000-2026-9", publisher: "高校学术出版测试中心", edition: "修订版",
    tableOfContents: "导论 学科方法\n第一篇 理论基础\n第二篇 研究实践",
    catalogUrl: "https://catalog.example.edu/books/academic-2026", rightsStatus: "official_link_only" as const
  };
  await assert.rejects(admin.resources.create({ ...input, publicationYear: undefined }), /出版年份不能为空/);
  await assert.rejects(admin.resources.create({ ...input, rightsStatus: "unknown" }), /必须先核验/);
  const created = await admin.resources.create(input) as { id: number };
  await assert.rejects(publicCaller.resources.byId({ id: created.id }), /资源不存在/);
  await admin.resources.approve({ id: created.id, expectedStatus: "pending" });
  const detail = await publicCaller.resources.byId({ id: created.id });
  assert.equal(detail.publicationYear, 2026);
  assert.equal(detail.isbn, input.isbn);
  assert.equal(detail.publisher, input.publisher);
  assert.equal(detail.tableOfContents, input.tableOfContents);
  assert.equal(detail.catalogUrl, input.catalogUrl);
});
