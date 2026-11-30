import assert from "node:assert/strict";
import { test } from "node:test";

const URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === URL;

test("帮助文章严格校验、公开读取、修订、撤回与恢复形成闭环", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `help-${Date.now()}`;
  const admin = appRouter.createCaller({ user: { id: 988001, name: "帮助管理员", role: "admin" }, authMethod: "local", requestId: marker, clientAddressHash: "help-admin" });
  const visitor = appRouter.createCaller({ user: null, authMethod: null, requestId: marker, clientAddressHash: "help-public" });
  t.after(async () => {
    await db.delete(schema.faqs).where(orm.like(schema.faqs.question, `${marker}%`));
    await db.delete(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, marker));
    await pool.end();
  });
  const input = {
    category: "数据溯源" as const, question: `${marker} 如何核验数据来源？`,
    summary: "通过来源、官方入口和最后复核时间核验公开内容。",
    answer: "详情页会展示内容来源、官方入口、权利说明与最后复核时间。发现链接失效或字段错误时，应通过在线反馈提交纠错。",
    steps: ["查看详情页的内容来源", "打开官方入口核对", "发现错误后提交在线反馈"],
    sourceName: "测试数据治理说明", sourceUrl: "https://help.example.edu/provenance",
    relatedQuestions: ["资源数据来自哪里？"], rightsNote: "自制测试说明，仅用于自动化验收。", sortOrder: 90, published: true
  };
  await assert.rejects(admin.faqs.create({ ...input, category: "错误分类" as never }), /Invalid option/);
  await assert.rejects(admin.faqs.create({ ...input, sourceUrl: "http://help.example.edu" }), /HTTPS/);
  const created = await admin.faqs.create(input);
  const visible = await visitor.faqs.list({ type: "数据溯源", keyword: marker, page: 1, pageSize: 10 });
  assert.equal(visible.total, 1);
  assert.deepEqual(visible.items[0]?.steps, input.steps);
  for (const governanceField of ["sourceName", "sourceUrl", "rightsNote", "reviewedAt", "published", "sortOrder", "createdAt", "updatedAt"] as const) {
    assert.equal(Object.hasOwn(visible.items[0] ?? {}, governanceField), false, `公开帮助 DTO 不得返回 ${governanceField}`);
  }
  assert.equal((await visitor.faqs.list({ keyword: "测试数据治理说明", page: 1, pageSize: 10 })).total, 0,
    "公开搜索不得通过后台来源名称命中治理元数据");
  const adminVisible = await admin.faqs.adminList({ keyword: marker, page: 1, pageSize: 10 });
  assert.equal(adminVisible.items[0]?.sourceUrl, input.sourceUrl);
  assert.ok(adminVisible.items[0]?.reviewedAt instanceof Date);
  await admin.faqs.update({ id: created.id, summary: "修订后摘要：来源与复核时间均清楚展示。" });
  const revised = await visitor.faqs.list({ type: "数据溯源", keyword: marker, page: 1, pageSize: 10 });
  assert.match(revised.items[0]?.summary ?? "", /修订后摘要/);
  await admin.faqs.remove({ id: created.id });
  assert.equal((await visitor.faqs.list({ type: "数据溯源", keyword: marker, page: 1, pageSize: 10 })).total, 0);
  assert.equal((await admin.faqs.adminList({ keyword: marker, page: 1, pageSize: 10 })).items[0]?.published, false);
  const reviewedBeforeRestore = (await admin.faqs.adminList({ keyword: marker, page: 1, pageSize: 10 })).items[0]?.reviewedAt;
  await admin.faqs.update({ id: created.id, published: true });
  assert.equal((await visitor.faqs.list({ type: "数据溯源", keyword: marker, page: 1, pageSize: 10 })).total, 1);
  assert.equal((await admin.faqs.adminList({ keyword: marker, page: 1, pageSize: 10 })).items[0]?.reviewedAt?.getTime(), reviewedBeforeRestore?.getTime(),
    "仅恢复发布不得伪造重新复核时间");
  const auditRows = await db.select({ action: schema.auditLogs.action }).from(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, marker));
  assert.deepEqual(auditRows.map((row) => row.action), ["faq.create", "faq.update", "faq.withdraw", "faq.update"]);
});
