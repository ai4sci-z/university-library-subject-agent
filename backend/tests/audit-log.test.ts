import assert from "node:assert/strict";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("审计记录构造器与模型无关，敏感字段和长文本一律脱敏", async () => {
  const { buildAuditRecord } = await import("../src/lib/audit.ts");
  const record = buildAuditRecord({
    actor: { id: 7, name: "管理员", role: "admin" },
    context: { requestId: "unit-audit", clientAddressHash: "ip-hash" },
    action: "expert.update",
    targetType: "expert",
    targetId: 9,
    before: { email: "private@test.invalid", phone: "13800000000", bio: "私密简介", title: "教授" },
    after: { apiKey: "secret-key", endpoint: "https://user:secret@api.test.invalid/v1?key=hidden", content: "私密正文", summary: "公开摘要", reviewedAt: new Date("2030-01-02T03:04:05.000Z"), description: "长".repeat(200) }
  });
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes("private@test.invalid"), false);
  assert.equal(serialized.includes("13800000000"), false);
  assert.equal(serialized.includes("私密简介"), false);
  assert.equal(serialized.includes("secret-key"), false);
  assert.equal(serialized.includes("api.test.invalid"), false);
  assert.equal(serialized.includes("私密正文"), false);
  assert.equal(serialized.includes("长".repeat(50)), false);
  assert.match(serialized, /REDACTED/);
  assert.equal(record.requestId, "unit-audit");
  assert.equal(record.ipHash, "ip-hash");
  assert.equal((record.afterValue as { reviewedAt?: string } | null)?.reviewedAt, "2030-01-02T03:04:05.000Z");
});

test("系统和匿名操作可以进入审计账，同时拒绝 provider 错误正文", async () => {
  const { buildAuditRecord } = await import("../src/lib/audit.ts");
  const systemRecord = buildAuditRecord({
    actor: null,
    actorRole: "system",
    action: "resource.import.openalex",
    targetType: "resource_import",
    targetId: "OpenAlex",
    after: { records: 2, created: 2, providerError: "upstream response with secret body" }
  });
  const anonymousRecord = buildAuditRecord({
    actor: null,
    actorRole: "anonymous",
    action: "resource.search.unified",
    targetType: "search",
    after: { resultCount: 3, keywordPresent: true }
  });
  assert.equal(systemRecord.actorId, null);
  assert.equal(systemRecord.actorRole, "system");
  assert.equal(anonymousRecord.actorRole, "anonymous");
  assert.equal(JSON.stringify(systemRecord).includes("upstream response with secret body"), false);
});

test("高风险写操作审计严格脱敏且仅管理员可分页读取", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "审计集成测试只能运行在 subject_agent_test");
  const [{ appRouter }, { db, pool }, schema, drizzle, audit] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/audit.ts")
  ]);
  const requestId = `audit-test-${Date.now()}`;
  const mutationRequestId = `audit-mutations-${Date.now()}`;
  const marker = `审计-${Date.now()}`;
  const actor = { id: 900001, name: "审计测试管理员", role: "admin" as const };

  const [previousLLMSetting] = await db.select().from(schema.siteSettings)
    .where(drizzle.eq(schema.siteSettings.settingKey, "llm.config")).limit(1);
  const created = { resourceId: 0, databaseId: 0, eventId: 0, frontierId: 0, expertId: 0 };
  t.after(async () => {
    await db.delete(schema.auditLogs).where(drizzle.or(
      drizzle.eq(schema.auditLogs.requestId, requestId),
      drizzle.eq(schema.auditLogs.requestId, mutationRequestId)
    ));
    if (created.resourceId) await db.delete(schema.resources).where(drizzle.eq(schema.resources.id, created.resourceId));
    if (created.databaseId) await db.delete(schema.subjectDatabases).where(drizzle.eq(schema.subjectDatabases.id, created.databaseId));
    if (created.eventId) {
      await db.delete(schema.registrations).where(drizzle.eq(schema.registrations.eventId, created.eventId));
      await db.delete(schema.events).where(drizzle.eq(schema.events.id, created.eventId));
    }
    if (created.frontierId) await db.delete(schema.frontierNews).where(drizzle.eq(schema.frontierNews.id, created.frontierId));
    if (created.expertId) await db.delete(schema.experts).where(drizzle.eq(schema.experts.id, created.expertId));
    if (previousLLMSetting) {
      await db.update(schema.siteSettings).set({
        settingValue: previousLLMSetting.settingValue,
        description: previousLLMSetting.description,
        updatedAt: previousLLMSetting.updatedAt
      }).where(drizzle.eq(schema.siteSettings.settingKey, "llm.config"));
    } else {
      await db.delete(schema.siteSettings).where(drizzle.eq(schema.siteSettings.settingKey, "llm.config"));
    }
    await pool.end();
  });

  await audit.writeAudit({
    actor,
    context: { requestId, clientAddressHash: "ip-hash-only" },
    action: "user.role.update",
    targetType: "user",
    targetId: 900002,
    before: { role: "user", email: "private@test.invalid", password: "NeverPersist123!" },
    after: { role: "expert", content: "一段不应进入审计库的咨询正文" }
  });

  const [stored] = await db.select().from(schema.auditLogs).where(drizzle.eq(schema.auditLogs.requestId, requestId)).limit(1);
  assert.ok(stored);
  const serialized = JSON.stringify(stored);
  assert.equal(serialized.includes("private@test.invalid"), false);
  assert.equal(serialized.includes("NeverPersist123!"), false);
  assert.equal(serialized.includes("一段不应进入审计库"), false);
  assert.match(serialized, /REDACTED/);
  assert.equal(stored.ipHash, "ip-hash-only");

  const adminCaller = appRouter.createCaller({ user: actor, authMethod: "local", requestId, clientAddressHash: "ip-hash-only" });
  const page = await adminCaller.audit.list({ page: 1, pageSize: 10, action: "user.role" });
  assert.ok(page.items.some((item) => item.requestId === requestId));

  const userCaller = appRouter.createCaller({
    user: { id: 900003, name: "普通用户", role: "user" }, authMethod: "local", requestId, clientAddressHash: "ip-hash-only"
  });
  await assert.rejects(userCaller.audit.list({ page: 1, pageSize: 10 }), /需要管理员权限/);

  const mutationCaller = appRouter.createCaller({
    user: actor, authMethod: "local", requestId: mutationRequestId, clientAddressHash: "ip-hash-only"
  });
  created.resourceId = (await mutationCaller.resources.create({
    title: `${marker}-资源`, subject: "哲学", resourceType: "paper", description: "资源描述"
  })).id;
  await mutationCaller.resources.update({ id: created.resourceId, title: `${marker}-资源-更新` });
  await mutationCaller.resources.reject({ id: created.resourceId, expectedStatus: "pending" });
  await mutationCaller.resources.approve({ id: created.resourceId, expectedStatus: "rejected" });
  await mutationCaller.resources.remove({ id: created.resourceId });

  created.databaseId = (await mutationCaller.databases.create({
    name: `${marker}-期刊`, englishName: `${marker} Journal`, subject: "哲学", databaseType: "journal",
    issn: "1234-5678", publisher: `${marker}-出版方`, publicationPeriod: "季刊", language: "中文",
    description: "用于审计闭环的自制期刊简介。", journalScope: "哲学理论与方法研究。",
    url: "https://journal.example.edu", submissionUrl: "https://journal.example.edu/submit",
    authorGuidelinesUrl: "https://journal.example.edu/authors", indexingInfo: "平台测试索引",
    openAccessPolicy: "订阅制", journalAccessMode: "subscription",
    accessNote: "通过学校图书馆订阅访问，开放内容以官方落地页标识为准。",
    latestIssueLabel: "Vol. 1, No. 1", latestIssuePublishedAt: new Date("2030-01-01T00:00:00Z"),
    latestIssueUrl: "https://journal.example.edu/issues/v1n1",
    metadataSourceName: "测试期刊官方网站", metadataSourceUrl: "https://journal.example.edu/about",
    rightsNote: "平台仅展示自制测试元数据与官方链接，不存储期刊全文。"
  })).id;
  await mutationCaller.databases.update({ id: created.databaseId, publisher: `${marker}-出版方` });
  await mutationCaller.databases.remove({ id: created.databaseId });

  created.eventId = (await mutationCaller.events.create({
    title: `${marker}-活动`, subject: "哲学", eventType: "conference", location: "测试地点",
    startsAt: new Date("2030-01-01T08:00:00Z"), endsAt: new Date("2030-01-01T10:00:00Z"),
    organizer: "测试高校图书馆", officialUrl: "https://events.example.edu",
    noticeUrl: "https://events.example.edu/notice", registrationUrl: "https://events.example.edu/register",
    registrationDeadline: new Date("2029-12-30T08:00:00Z"), agenda: ["09:00 开幕"],
    guests: ["测试主讲人 · 测试高校"], participationNotes: "面向高校师生开放报名。",
    feeInfo: "免费", contactInfo: "events@example.edu", description: "用于审计闭环的自制活动。"
  })).id;
  await mutationCaller.events.update({ id: created.eventId, location: "更新地点" });
  await mutationCaller.events.remove({ id: created.eventId });

  created.frontierId = (await mutationCaller.frontier.create({
    title: `${marker}-前沿`, subject: "哲学", newsType: "report", summary: "测试摘要",
    body: "测试研究报告正文。", sourceName: "测试高校研究院", sourceUrl: "https://research.example.edu/report",
    author: "测试编写组", highlights: ["测试重点"], officialDocumentUrl: "https://research.example.edu/report.pdf",
    documentNumber: "REPORT-TEST-001", methodology: "使用自制公开测试数据。", dataSources: ["测试数据集"],
    rightsNote: "仅用于自动化测试，不包含第三方材料。", publishedAt: new Date("2030-01-02T08:00:00Z")
  })).id;
  await mutationCaller.frontier.update({ id: created.frontierId, summary: "更新摘要" });
  await mutationCaller.frontier.remove({ id: created.frontierId });

  created.expertId = (await mutationCaller.experts.create({
    name: `${marker}-专家`, title: "教授", institution: "测试机构", subject: "哲学",
    email: "private-expert@test.invalid", phone: "13800000000", bio: "不应进入审计库的专家简介"
  })).id;
  await mutationCaller.experts.update({ id: created.expertId, title: "研究员", bio: "更新后的私密简介" });
  await mutationCaller.experts.remove({ id: created.expertId });

  await mutationCaller.settings.updateLLM({
    provider: "OpenAI 兼容接口", modelName: "audit-test-model", endpoint: "https://api.test.invalid/v1",
    recallLimit: 8, citationStrategy: "required", safetyEnabled: true, temperature: 0.2, maxTokens: 2048
  });

  const mutationAudits = await db.select().from(schema.auditLogs)
    .where(drizzle.eq(schema.auditLogs.requestId, mutationRequestId));
  const actions = new Set(mutationAudits.map((item) => item.action));
  for (const expected of [
    "resource.create", "resource.update", "resource.reject", "resource.approve", "resource.delete",
    "subject_database.create", "subject_database.update", "subject_database.withdraw",
    "event.create", "event.update", "event.archive",
    "frontier.create", "frontier.update", "frontier.archive",
    "expert.create", "expert.update", "expert.archive", "llm.config.update"
  ]) assert.ok(actions.has(expected), `缺少管理写操作审计：${expected}`);
  const mutationSerialized = JSON.stringify(mutationAudits);
  assert.equal(mutationSerialized.includes("private-expert@test.invalid"), false);
  assert.equal(mutationSerialized.includes("13800000000"), false);
  assert.equal(mutationSerialized.includes("不应进入审计库"), false);
  assert.equal(mutationSerialized.includes("更新后的私密简介"), false);
  assert.equal(mutationSerialized.includes("https://api.test.invalid/v1"), false);
});
