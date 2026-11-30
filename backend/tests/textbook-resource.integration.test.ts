import assert from "node:assert/strict";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("教材资源先审核再公开，并完整保留书目、目录、权利与馆藏入口", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "教材集成测试只能运行在 subject_agent_test");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = `e2e-教材资源-${Date.now()}`;
  const adminCaller = appRouter.createCaller({
    user: { id: 981_001, name: "教材测试管理员", role: "admin" },
    authMethod: "local",
    requestId: marker,
    clientAddressHash: "textbook-admin"
  });
  const publicCaller = appRouter.createCaller({
    user: null,
    authMethod: null,
    requestId: marker,
    clientAddressHash: "textbook-public"
  });

  t.after(async () => {
    await db.delete(schema.resources).where(drizzle.eq(schema.resources.title, marker));
    await db.delete(schema.auditLogs).where(drizzle.eq(schema.auditLogs.requestId, marker));
    await pool.end();
  });

  const input = {
    title: marker,
    subject: "教育学",
    resourceType: "textbook" as const,
    author: "图书馆课程资源建设组",
    description: "用于隔离数据库验收的自制教材书目说明，不包含第三方全文。",
    sourceName: "高校教材出版测试中心",
    isbn: "978-7-0000-2026-8",
    publisher: "高校教材出版测试中心",
    edition: "第2版",
    educationalLevel: "本科高年级",
    tableOfContents: "第一章 学科信息检索\n第二章 学术资源评价\n第三章 引用与研究伦理",
    catalogUrl: "https://catalog.example.edu/record/textbook-2026",
    rightsStatus: "official_link_only" as const,
    tags: ["信息素养", "课程教材"]
  };

  await assert.rejects(
    adminCaller.resources.create({ ...input, isbn: "" }),
    /ISBN不能为空/
  );
  assert.equal(Number((await db.select({ value: drizzle.count() }).from(schema.resources)
    .where(drizzle.eq(schema.resources.title, marker)))[0]?.value ?? 0), 0, "非法教材不得产生半条资源");

  const created = await adminCaller.resources.create(input) as { id: number };
  assert.ok(Number.isInteger(created.id));
  const [pending] = await db.select().from(schema.resources).where(drizzle.eq(schema.resources.id, created.id)).limit(1);
  assert.equal(pending?.status, "pending", "管理员录入也必须先进入审核，不能绕过来源与权利核验");
  await assert.rejects(publicCaller.resources.byId({ id: created.id }), /资源不存在/);
  assert.equal((await publicCaller.resources.list({ keyword: marker, type: "textbook", page: 1, pageSize: 10 })).total, 0);

  await adminCaller.resources.approve({ id: created.id, expectedStatus: "pending" });
  const detail = await publicCaller.resources.byId({ id: created.id }) as unknown as typeof pending;
  assert.equal(detail.title, marker);
  assert.equal(detail.isbn, input.isbn);
  assert.equal(detail.publisher, input.publisher);
  assert.equal(detail.edition, input.edition);
  assert.equal(detail.educationalLevel, input.educationalLevel);
  assert.equal(detail.tableOfContents, input.tableOfContents);
  assert.equal(detail.catalogUrl, input.catalogUrl);
  assert.equal(detail.rightsStatus, "official_link_only");
  assert.ok(detail.verifiedAt instanceof Date);
  assert.equal((await publicCaller.resources.list({ keyword: marker, type: "textbook", page: 1, pageSize: 10 })).total, 1);

  await assert.rejects(
    adminCaller.resources.update({ id: created.id, isbn: "" }),
    /ISBN不能为空/
  );
  assert.equal((await publicCaller.resources.byId({ id: created.id }) as unknown as typeof pending).isbn, input.isbn,
    "已发布教材的部分编辑也必须维持完整契约，不能把公开详情改坏");

  await adminCaller.resources.reject({ id: created.id, expectedStatus: "published" });
  await assert.rejects(publicCaller.resources.byId({ id: created.id }), /资源不存在/);
  assert.equal((await publicCaller.resources.list({ keyword: marker, type: "textbook", page: 1, pageSize: 10 })).total, 0);
});
