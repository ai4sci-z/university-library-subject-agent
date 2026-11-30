import assert from "node:assert/strict";
import { test } from "node:test";

const URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === URL;

test("期刊导航公开 DTO、许可、期次、撤回恢复与权限形成闭环", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `期刊纵向切片-${Date.now()}`;
  const ctx = (role: "admin" | "user" | null, id: number) => ({ user: role ? { id, name: `${role}-${id}`, role } : null, authMethod: role ? "local" as const : null, requestId: `${marker}-${role}-${id}`, clientAddressHash: marker });
  const admin = appRouter.createCaller(ctx("admin", 984001));
  const user = appRouter.createCaller(ctx("user", 984002));
  const anonymous = appRouter.createCaller(ctx(null, 0));
  let createdId = 0;
  let legacyId = 0;
  t.after(async () => {
    if (createdId) await db.delete(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.id, createdId));
    if (legacyId) await db.delete(schema.subjectDatabases).where(orm.eq(schema.subjectDatabases.id, legacyId));
    await db.delete(schema.auditLogs).where(orm.like(schema.auditLogs.requestId, `${marker}%`));
    await pool.end();
  });
  const input = {
    name: marker, englishName: "Journal Navigation Vertical Slice", subject: "哲学", databaseType: "journal" as const,
    issn: "1234-5678", eissn: "8765-4321", publisher: "高校学术出版测试中心", publicationPeriod: "季刊", language: "中文",
    description: "平台自制的期刊导航验收简介，不包含任何第三方正文。", journalScope: "哲学理论、方法与跨学科研究。",
    url: "https://journal.example.edu/home", submissionUrl: "https://journal.example.edu/submit", authorGuidelinesUrl: "https://journal.example.edu/authors",
    indexingInfo: "平台测试索引、开放目录", openAccessPolicy: "混合开放，逐篇访问状态以官方落地页为准", journalAccessMode: "hybrid" as const,
    licenseName: "逐篇核验", accessNote: "开放文章可从官方落地页访问，其余内容需要机构订阅。",
    latestIssueLabel: "Vol. 12, No. 3", latestIssuePublishedAt: new Date("2026-08-01T00:00:00+08:00"), latestIssueUrl: "https://journal.example.edu/issues/v12n3",
    latestIssueContents: [{ title: "自制测试文章目录项", authors: "测试作者", landingUrl: "https://journal.example.edu/articles/test", access: "restricted" as const }],
    metadataSourceName: "期刊官方页面", metadataSourceUrl: "https://journal.example.edu/about", rightsNote: "仅提供元数据和官方落地页，不缓存未经授权 PDF。",
    accessType: "subscription" as const, isCore: true
  };
  await assert.rejects(admin.databases.create({ ...input, url: "http://journal.example.edu" }), /HTTPS/);
  await assert.rejects(admin.databases.create({ ...input, latestIssueLabel: undefined }), /最新期次不能为空/);
  await assert.rejects(user.databases.create(input), /FORBIDDEN|管理员/);
  const created = await admin.databases.create(input); createdId = created.id;

  const publicDetail = await anonymous.databases.byId({ id: createdId });
  assert.equal(publicDetail.journalAccessMode, "hybrid");
  assert.equal(publicDetail.latestIssueLabel, input.latestIssueLabel);
  assert.deepEqual(publicDetail.latestIssueContents, input.latestIssueContents);
  assert.equal(publicDetail.rightsNote, input.rightsNote);
  assert.equal("sortOrder" in publicDetail, false, "公开 DTO 不应泄露内部排序字段");
  assert.equal("status" in publicDetail, false, "公开 DTO 不应泄露内部发布状态");
  assert.equal("updatedAt" in publicDetail, false, "公开 DTO 不应泄露内部写入时间");
  await assert.rejects(user.databases.adminList({ type: "journal", page: 1, pageSize: 20 }), /FORBIDDEN|管理员/);
  await assert.rejects(admin.databases.update({ id: createdId, metadataSourceName: "" }), /元数据来源不能为空|资料不完整/);
  const afterRejectedClear = await anonymous.databases.byId({ id: createdId });
  assert.equal(afterRejectedClear.metadataSourceName, input.metadataSourceName, "已核验记录清空必填来源必须零副作用");
  await admin.databases.update({ id: createdId, licenseUrl: null, latestIssueContents: null });
  const afterOptionalClear = await anonymous.databases.byId({ id: createdId });
  assert.equal(afterOptionalClear.licenseUrl, null, "可空许可证链接应支持显式清空");
  assert.equal(afterOptionalClear.latestIssueContents, null, "可空期次文章目录应支持显式清空");
  await admin.databases.update({ id: createdId, description: "编辑后保持原状态的自制简介。" });
  assert.equal((await admin.databases.adminList({ keyword: marker, type: "journal", page: 1, pageSize: 20 })).items[0]?.status, "published", "普通编辑不得隐式改变原发布状态");

  const [legacyResult] = await db.insert(schema.subjectDatabases).values({
    name: `${marker}-存量`, englishName: "Legacy Journal", subject: "哲学", databaseType: "journal", issn: "2222-3333",
    publisher: "存量出版机构", publicationPeriod: "年刊", language: "中文", description: "0039 之前的存量记录。",
    accessType: "subscription", status: "archived", journalAccessMode: "subscription", accessNote: "逐步补齐中。",
    metadataSourceName: "存量出版机构", rightsNote: "仅提供元数据和官方入口。"
  });
  legacyId = Number(legacyResult.insertId);
  await admin.databases.update({ id: legacyId, indexingInfo: "第一步补齐索引" });
  const legacyAfterPartial = (await admin.databases.adminList({ keyword: `${marker}-存量`, type: "journal", page: 1, pageSize: 20 })).items[0];
  assert.equal(legacyAfterPartial?.indexingInfo, "第一步补齐索引", "存量记录应允许渐进补齐");
  assert.equal(legacyAfterPartial?.metadataVerifiedAt, null, "不完整存量记录不能伪造已核验时间");
  await assert.rejects(admin.databases.update({ id: legacyId, status: "published" }), /资料不完整|最新期次/);
  assert.equal((await admin.databases.adminList({ keyword: `${marker}-存量`, type: "journal", page: 1, pageSize: 20 })).items[0]?.status, "archived", "恢复失败必须零副作用");
  await admin.databases.update({ id: legacyId, ...input, name: `${marker}-存量`, status: "published" });
  assert.ok((await anonymous.databases.byId({ id: legacyId })).metadataVerifiedAt instanceof Date, "完整补齐并发布后才写核验时间");

  await admin.databases.remove({ id: createdId });
  await assert.rejects(anonymous.databases.byId({ id: createdId }), /NOT_FOUND|不存在/);
  const archived = (await admin.databases.adminList({ keyword: marker, type: "journal", page: 1, pageSize: 20 })).items[0];
  assert.equal(archived?.status, "archived");
  await admin.databases.update({ id: createdId, status: "published" });
  assert.equal((await anonymous.databases.byId({ id: createdId })).name, marker);

  const actions = await db.select({ action: schema.auditLogs.action, after: schema.auditLogs.afterValue }).from(schema.auditLogs).where(orm.eq(schema.auditLogs.targetId, String(createdId)));
  assert.deepEqual(actions.map((item) => item.action).sort(), ["subject_database.create", "subject_database.update", "subject_database.update", "subject_database.update", "subject_database.withdraw"].sort());
  const optionalClearAudit = actions.find((item) => item.action === "subject_database.update" && (item.after as { licenseUrl?: unknown } | null)?.licenseUrl === null);
  assert.equal((optionalClearAudit?.after as { name?: unknown } | null)?.name, marker, "审计 after 必须对应可选字段清空后的真实记录；文章目录按审计脱敏策略隐藏");
  const restoreAudit = actions.find((item) => item.action === "subject_database.update" && (item.after as { status?: unknown } | null)?.status === "published");
  assert.equal((restoreAudit?.after as { name?: unknown } | null)?.name, marker, "恢复发布审计 after 应包含锁内真实记录");
});
