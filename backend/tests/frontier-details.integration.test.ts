import assert from "node:assert/strict";
import { test } from "node:test";

const URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === URL;

test("前沿动态五类按专属字段发布、公开并可归档隐藏", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `frontier-${Date.now()}`;
  const admin = appRouter.createCaller({ user: { id: 986001, name: "动态管理员", role: "admin" }, authMethod: "local", requestId: marker, clientAddressHash: "frontier-admin" });
  const visitor = appRouter.createCaller({ user: null, authMethod: null, requestId: marker, clientAddressHash: "frontier-public" });
  t.after(async () => {
    await db.delete(schema.frontierNews).where(orm.like(schema.frontierNews.title, `${marker}%`));
    await db.delete(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, marker));
    await pool.end();
  });
  const base = {
    title: `${marker}-标准`, subject: "工学", newsType: "standard" as const,
    sourceName: "测试标准机构", sourceUrl: "https://standards.example.edu/notice", summary: "自制标准摘要。",
    body: "本测试标准适用于自动化验收，不包含第三方正文。", highlights: ["明确适用范围", "提供实施日期"],
    officialDocumentUrl: "https://standards.example.edu/document", documentNumber: "T-TEST-2026",
    issuingBody: "测试标准机构", effectiveAt: new Date("2030-09-01T00:00:00Z"),
    rightsNote: "仅展示自制测试元数据和官方入口。", publishedAt: new Date("2030-01-01T00:00:00Z")
  };
  await assert.rejects(admin.frontier.create({ ...base, sourceUrl: "http://standards.example.edu" }), /HTTPS/);
  await assert.rejects(admin.frontier.create({ ...base, documentNumber: undefined }), /标准号/);
  await assert.rejects(admin.frontier.create({ ...base, newsType: "trend", author: "测试编辑", methodology: "趋势聚合方法", evidenceSources: ["仅一条"] }), /至少需要两条/);
  const created = await admin.frontier.create(base);
  const detail = await visitor.frontier.byId({ id: created.id });
  assert.equal(detail.newsType, "standard");
  assert.equal(detail.documentNumber, "T-TEST-2026");
  assert.equal(detail.officialDocumentUrl, base.officialDocumentUrl);
  assert.deepEqual(detail.highlights, base.highlights);
  assert.ok(detail.metadataVerifiedAt instanceof Date);
  await admin.frontier.update({ id: created.id, versionLabel: "待清空版本" });
  await admin.frontier.update({
    id: created.id, newsType: "news", author: "测试编辑", versionLabel: null
  });
  const [changedType] = await db.select().from(schema.frontierNews).where(orm.eq(schema.frontierNews.id, created.id));
  assert.equal(changedType?.newsType, "news");
  assert.equal(changedType?.versionLabel, null);
  assert.equal(changedType?.documentNumber, null);
  assert.equal(changedType?.officialDocumentUrl, null);
  assert.equal(changedType?.issuingBody, null);
  assert.equal(changedType?.effectiveAt, null);
  const [typeAudit] = await db.select().from(schema.auditLogs)
    .where(orm.and(orm.eq(schema.auditLogs.requestId, marker), orm.eq(schema.auditLogs.targetId, String(created.id))))
    .orderBy(orm.desc(schema.auditLogs.id)).limit(1);
  const auditedAfter = typeAudit?.afterValue as Record<string, unknown> | null;
  assert.equal(auditedAfter?.documentNumber, null);
  assert.equal(auditedAfter?.issuingBody, null);
  assert.ok(
    Math.abs(
      Math.trunc(new Date(String(auditedAfter?.metadataVerifiedAt)).getTime() / 1000)
      - Math.trunc((changedType?.metadataVerifiedAt?.getTime() ?? 0) / 1000)
    ) <= 1,
    "审计时间与 MySQL 秒精度时间应指向同一次更新"
  );
  await admin.frontier.remove({ id: created.id });
  await assert.rejects(visitor.frontier.byId({ id: created.id }), /不存在/);
  await admin.frontier.update({ id: created.id, status: "published", versionLabel: "恢复核验版" });
  const restored = await visitor.frontier.byId({ id: created.id });
  assert.equal(restored.versionLabel, "恢复核验版");
  await admin.frontier.remove({ id: created.id });
  const adminRows = await admin.frontier.adminList({ page: 1, pageSize: 100, keyword: marker });
  assert.equal(adminRows.items[0]?.status, "archived");

  const [legacyInsert] = await db.insert(schema.frontierNews).values({
    title: `${marker}-旧标准`, newsType: "standard", subject: "工学",
    summary: "0036 以前的旧摘要。", publishedAt: new Date("2026-01-01T00:00:00Z"), status: "published"
  });
  const legacyId = Number(legacyInsert.insertId);
  await admin.frontier.update({ id: legacyId, title: `${marker}-旧标准标题已修订` });
  let [legacy] = await db.select().from(schema.frontierNews).where(orm.eq(schema.frontierNews.id, legacyId));
  assert.equal(legacy?.title, `${marker}-旧标准标题已修订`);
  assert.equal(legacy?.metadataVerifiedAt, null);

  await admin.frontier.remove({ id: legacyId });
  [legacy] = await db.select().from(schema.frontierNews).where(orm.eq(schema.frontierNews.id, legacyId));
  assert.equal(legacy?.status, "archived");
  assert.equal(legacy?.metadataVerifiedAt, null);

  await admin.frontier.update({
    id: legacyId,
    sourceName: "旧数据核验机构", sourceUrl: "https://legacy.example.edu/notice",
    body: "逐步补齐的旧记录正文。", highlights: ["旧记录核验重点"], rightsNote: "仅展示核验后的元数据。"
  });
  [legacy] = await db.select().from(schema.frontierNews).where(orm.eq(schema.frontierNews.id, legacyId));
  assert.equal(legacy?.metadataVerifiedAt, null);

  await admin.frontier.update({
    id: legacyId,
    officialDocumentUrl: "https://legacy.example.edu/document", documentNumber: "T-LEGACY-2026",
    issuingBody: "旧数据核验机构", effectiveAt: new Date("2031-01-01T00:00:00Z")
  });
  [legacy] = await db.select().from(schema.frontierNews).where(orm.eq(schema.frontierNews.id, legacyId));
  assert.ok(legacy?.metadataVerifiedAt instanceof Date);
  await admin.frontier.update({ id: legacyId, status: "published" });
  assert.equal((await visitor.frontier.byId({ id: legacyId })).status, "published");

  const [pendingInsert] = await db.insert(schema.frontierNews).values({
    title: `${marker}-待审动态`, newsType: "news", subject: "工学", summary: "待审摘要。",
    author: "待审编辑", publishedAt: new Date("2026-01-02T00:00:00Z"), status: "pending"
  });
  const pendingId = Number(pendingInsert.insertId);
  await admin.frontier.update({ id: pendingId, title: `${marker}-待审动态已编辑` });
  const [pendingAfter] = await db.select().from(schema.frontierNews).where(orm.eq(schema.frontierNews.id, pendingId));
  assert.equal(pendingAfter?.status, "pending");
  await assert.rejects(visitor.frontier.byId({ id: pendingId }), /不存在/);
});
