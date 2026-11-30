import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("内容管理状态、资源审核和公开详情边界保持闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "内容可见性测试只能运行在隔离测试库");
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.js"),
    import("../src/db/client.js"),
    import("../src/db/schema.js"),
    import("drizzle-orm")
  ]);
  const marker = `visibility-${randomUUID()}`;
  const admin = appRouter.createCaller({
    user: { id: 997001, name: "内容审核管理员", role: "admin" },
    authMethod: "local",
    requestId: marker,
    clientAddressHash: "content-visibility-admin"
  });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: marker });
  const resourceIds: number[] = [];
  const databaseIds: number[] = [];
  const partnerIds: number[] = [];
  const friendLinkIds: number[] = [];
  const faqIds: number[] = [];
  const expertIds: number[] = [];

  t.after(async () => {
    try {
      if (resourceIds.length) await db.delete(schema.resources).where(orm.inArray(schema.resources.id, resourceIds));
      if (databaseIds.length) await db.delete(schema.subjectDatabases).where(orm.inArray(schema.subjectDatabases.id, databaseIds));
      if (partnerIds.length) await db.delete(schema.partners).where(orm.inArray(schema.partners.id, partnerIds));
      if (friendLinkIds.length) await db.delete(schema.friendLinks).where(orm.inArray(schema.friendLinks.id, friendLinkIds));
      if (faqIds.length) await db.delete(schema.faqs).where(orm.inArray(schema.faqs.id, faqIds));
      if (expertIds.length) await db.delete(schema.experts).where(orm.inArray(schema.experts.id, expertIds));
      await db.delete(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, marker));
    } finally {
      await pool.end();
    }
  });

  await t.test("资源待审、通过、驳回与公开检索使用同一发布边界", async () => {
    const created = await admin.resources.create({
      title: `${marker}-resource`, subject: "工学", resourceType: "paper",
      author: "内容审核测试作者", description: "用于可见性回归的公开资源说明。",
      sourceName: "内容审核测试来源", url: "https://visibility.example.edu/resource",
      publicationYear: 2026, rightsStatus: "official_link_only"
    });
    resourceIds.push(created.id);

    assert.equal((await admin.resources.adminList({ keyword: marker, status: "pending", page: 1, pageSize: 20 })).items.some((row) => row.id === created.id), true);
    await assert.rejects(publicCaller.resources.byId({ id: created.id }), { code: "NOT_FOUND" });
    assert.equal((await publicCaller.resources.list({ keyword: marker, page: 1, pageSize: 20 })).total, 0);
    assert.equal((await publicCaller.resources.unifiedSearch({ keyword: marker, page: 1, pageSize: 20 })).total, 0);

    await admin.resources.approve({ id: created.id, expectedStatus: "pending" });
    assert.equal((await publicCaller.resources.byId({ id: created.id })).title, `${marker}-resource`);
    assert.equal((await publicCaller.resources.unifiedSearch({ keyword: marker, page: 1, pageSize: 20 })).total, 1);

    await admin.resources.reject({ id: created.id, expectedStatus: "published" });
    await assert.rejects(publicCaller.resources.byId({ id: created.id }), { code: "NOT_FOUND" });
    assert.equal((await publicCaller.resources.unifiedSearch({ keyword: marker, page: 1, pageSize: 20 })).total, 0);
    assert.equal((await admin.resources.adminList({ keyword: marker, page: 1, pageSize: 20 })).items.find((row) => row.id === created.id)?.status, "rejected");
  });

  await t.test("合作伙伴和友情链接隐藏后仍可由管理员全量读取并恢复", async () => {
    const partner = await admin.partners.create({ name: `${marker}-partner`, visible: true });
    partnerIds.push(partner.id);
    await admin.partners.update({ id: partner.id, visible: false });
    assert.equal((await publicCaller.partners.list()).items.some((row) => row.id === partner.id), false);
    assert.equal((await admin.partners.adminList()).items.find((row) => row.id === partner.id)?.visible, false);
    await admin.partners.update({ id: partner.id, visible: true });
    assert.equal((await publicCaller.partners.list()).items.some((row) => row.id === partner.id), true);

    const friendLink = await admin.friendLinks.create({ name: `${marker}-link`, url: "https://visibility.example.edu/link", visible: true });
    friendLinkIds.push(friendLink.id);
    await admin.friendLinks.update({ id: friendLink.id, visible: false });
    assert.equal((await publicCaller.friendLinks.list()).items.some((row) => row.id === friendLink.id), false);
    assert.equal((await admin.friendLinks.adminList()).items.find((row) => row.id === friendLink.id)?.visible, false);
    await admin.friendLinks.update({ id: friendLink.id, visible: true });
    assert.equal((await publicCaller.friendLinks.list()).items.some((row) => row.id === friendLink.id), true);
  });

  await t.test("FAQ 撤回后仍可在管理端恢复，数据库不同发布状态不泄露公开详情", async () => {
    const faq = await admin.faqs.create({
      category: "数据溯源", question: `${marker} 如何核验来源？`,
      answer: "这是用于状态可见性回归的完整帮助文章正文。",
      summary: "用于状态可见性回归的帮助文章摘要。",
      sourceName: "内容审核测试说明", rightsNote: "仅用于自动化测试。", published: true
    });
    faqIds.push(faq.id);
    await admin.faqs.remove({ id: faq.id });
    assert.equal((await publicCaller.faqs.list({ keyword: marker, page: 1, pageSize: 20 })).total, 0);
    assert.equal((await admin.faqs.adminList({ keyword: marker, page: 1, pageSize: 20 })).items.find((row) => row.id === faq.id)?.published, false);
    await admin.faqs.update({ id: faq.id, published: true });
    assert.equal((await publicCaller.faqs.list({ keyword: marker, page: 1, pageSize: 20 })).total, 1);

    const database = await admin.databases.create({
      name: `${marker}-database`, subject: "工学", databaseType: "database",
      description: "用于发布状态回归的数据库目录项。", url: "https://visibility.example.edu/database",
      status: "pending"
    });
    databaseIds.push(database.id);
    await assert.rejects(publicCaller.databases.byId({ id: database.id }), { code: "NOT_FOUND" });
    assert.equal((await admin.databases.adminList({ keyword: marker, page: 1, pageSize: 20 })).items.find((row) => row.id === database.id)?.status, "pending");
    await admin.databases.update({ id: database.id, status: "published" });
    assert.equal((await publicCaller.databases.byId({ id: database.id })).name, `${marker}-database`);
    await admin.databases.remove({ id: database.id });
    await assert.rejects(publicCaller.databases.byId({ id: database.id }), { code: "NOT_FOUND" });
    assert.equal((await admin.databases.adminList({ keyword: marker, page: 1, pageSize: 20 })).items.find((row) => row.id === database.id)?.status, "archived");
  });

  await t.test("停用专家不能通过公开详情直链读取", async () => {
    const [inserted] = await db.insert(schema.experts).values({
      name: `${marker}-expert`, title: "测试研究员", institution: "测试大学", subject: "工学", isActive: false
    });
    const expertId = Number(inserted.insertId);
    expertIds.push(expertId);
    await assert.rejects(publicCaller.experts.byId({ id: expertId }), { code: "NOT_FOUND" });
    assert.equal((await publicCaller.experts.list({ keyword: marker, page: 1, pageSize: 20 })).items.some((row) => row.id === expertId), false);
  });
});
