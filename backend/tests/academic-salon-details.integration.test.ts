import assert from "node:assert/strict";
import { test } from "node:test";

const URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === URL;

test("学术沙龙详情、权限、渐进补齐和归档恢复形成真实数据库闭环", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `沙龙纵向切片-${Date.now()}`;
  const admin = appRouter.createCaller({ user: { id: 984100, name: "沙龙管理员", role: "admin" }, authMethod: "local", requestId: marker, clientAddressHash: "salon-admin" });
  const user = appRouter.createCaller({ user: { id: 984101, name: "普通用户", role: "user" }, authMethod: "local", requestId: `${marker}-user`, clientAddressHash: "salon-user" });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: `${marker}-public`, clientAddressHash: "salon-public" });
  t.after(async () => {
    const rows = await db.select({ id: schema.events.id }).from(schema.events).where(orm.like(schema.events.title, `${marker}%`));
    if (rows.length) await db.delete(schema.registrations).where(orm.inArray(schema.registrations.eventId, rows.map((row) => Number(row.id))));
    await db.delete(schema.events).where(orm.like(schema.events.title, `${marker}%`));
    await db.delete(schema.auditLogs).where(orm.like(schema.auditLogs.requestId, `${marker}%`));
    await pool.end();
  });

  const startsAt = new Date("2032-05-10T06:00:00.000Z");
  const base = {
    title: `${marker}-公开`, subject: "交叉学科", eventType: "salon" as const, location: "高校图书馆研讨室",
    startsAt, endsAt: new Date("2032-05-10T09:00:00.000Z"), organizer: "高校图书馆",
    officialUrl: "https://salon.example.edu/home", noticeUrl: "https://salon.example.edu/notice",
    registrationUrl: "https://salon.example.edu/register", materialsUrl: "https://salon.example.edu/materials",
    registrationDeadline: new Date("2032-05-08T15:59:00.000Z"),
    agenda: ["引导人主题导入", "分组讨论与共同总结"], guests: ["林老师 · 高校图书馆 · 引导人"],
    participationNotes: "报名审核通过后参与小规模线下交流。", feeInfo: "免费", contactInfo: "salon@example.edu",
    description: "自制学术沙龙验收内容，不包含第三方全文。", capacity: 30,
    salonTheme: "生成式人工智能与科研诚信",
    salonFacilitators: ["林老师 · 高校图书馆 · 主引导人", "周老师 · 研究生院 · 共同引导人"],
    salonCapacityNote: "限 30 人；满额后按报名时间进入候补，空缺时由主办方依次通知。",
    salonDiscussionRules: ["尊重发言顺序与不同观点", "未经同意不得录制或公开他人发言"],
    salonPreReadingItems: [{ title: "科研诚信公开指南", sourceName: "高校图书馆", officialUrl: "https://salon.example.edu/reading/integrity", access: "open" as const }],
    salonDiscussionPrompts: ["如何在研究工作流中披露生成式人工智能的使用？", "哪些研究环节必须保留人工复核？"],
    salonExchangeRecordSummary: "交流记录仅汇总经参与者确认的共识，不记录可识别个人的发言。",
    salonExchangeRecordUrl: "https://salon.example.edu/records/summary",
    sourceName: "高校图书馆沙龙官网", sourceUrl: "https://salon.example.edu/notice",
    rightsNote: "平台仅展示沙龙元数据和官方材料入口；发言与交流记录按参与者授权范围公开。"
  };

  await assert.rejects(admin.events.create({ ...base, salonDiscussionRules: undefined }), /讨论规则/);
  await assert.rejects(admin.events.create({ ...base, salonPreReadingItems: [{ ...base.salonPreReadingItems[0]!, officialUrl: "http://salon.example.edu/reading" }] }), /HTTPS/);
  await assert.rejects(user.events.adminList({ page: 1, pageSize: 20 }), /FORBIDDEN|管理员/);

  const created = await admin.events.create(base);
  await assert.rejects(user.events.update({ id: created.id, salonTheme: "越权修改" }), /FORBIDDEN|管理员/);
  await assert.rejects(user.events.remove({ id: created.id }), /FORBIDDEN|管理员/);
  const [registrationResult] = await db.insert(schema.registrations).values({
    eventId: created.id, userId: 984199, userName: "归档保留测试用户", userEmail: "salon-keep@example.edu",
    status: "approved", note: "验证软归档保留报名"
  });
  const detail = await publicCaller.events.byId({ id: created.id });
  assert.equal(detail.eventType, "salon");
  assert.equal(detail.salonTheme, base.salonTheme);
  assert.deepEqual(detail.salonFacilitators, base.salonFacilitators);
  assert.deepEqual(detail.salonPreReadingItems, base.salonPreReadingItems);
  assert.equal("createdAt" in detail, false, "公开 DTO 不应暴露内部创建时间");

  await admin.events.remove({ id: created.id });
  const archiveAuditCount = async () => Number((await db.select({ count: orm.count() }).from(schema.auditLogs).where(orm.and(
    orm.eq(schema.auditLogs.targetType, "event"), orm.eq(schema.auditLogs.targetId, String(created.id)),
    orm.eq(schema.auditLogs.action, "event.archive")
  )))[0]?.count ?? 0);
  const archivedAuditTotal = await archiveAuditCount();
  await assert.rejects(admin.events.remove({ id: created.id }), /CONFLICT|已归档/);
  assert.equal(await archiveAuditCount(), archivedAuditTotal, "重复归档不得生成第二条成功审计");
  await assert.rejects(publicCaller.events.byId({ id: created.id }), /NOT_FOUND|不存在/);
  const archivedList = await publicCaller.events.list({ subject: "交叉学科", type: "salon", page: 1, pageSize: 20 });
  assert.equal(archivedList.items.some((row) => row.id === created.id), false, "归档活动不得出现在公开列表");
  const [keptRegistration] = await db.select().from(schema.registrations).where(orm.eq(schema.registrations.id, Number(registrationResult.insertId)));
  assert.equal(keptRegistration?.eventId, created.id, "软归档必须保留既有报名记录");
  await admin.events.update({ id: created.id, status: "published" });
  await assert.rejects(admin.events.update({ id: created.id, salonTheme: null }), /讨论主题/);
  const [unchangedVerified] = await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id));
  assert.equal(unchangedVerified?.salonTheme, base.salonTheme, "已核验沙龙清空必填主题必须零副作用");

  const [legacyResult] = await db.insert(schema.events).values({
    title: `${marker}-存量`, subject: "哲学", eventType: "salon", location: "待补充地点", startsAt,
    organizer: "存量主办方", officialUrl: "https://legacy-salon.example.edu/home", noticeUrl: "https://legacy-salon.example.edu/notice",
    registrationUrl: "https://legacy-salon.example.edu/register", registrationDeadline: new Date("2032-05-01T15:59:00.000Z"),
    agenda: ["待补充"], guests: ["待补充"], participationNotes: "待补充", feeInfo: "待补充",
    contactInfo: "legacy-salon@example.edu", description: "0041 前存量沙龙", status: "published",
    metadataVerifiedAt: new Date("2031-01-01T00:00:00.000Z")
  });
  const legacyId = Number(legacyResult.insertId);
  await admin.events.update({ id: legacyId, salonTheme: "逐步补齐的主题" });
  const [partiallyCompleted] = await db.select().from(schema.events).where(orm.eq(schema.events.id, legacyId));
  assert.equal(partiallyCompleted?.status, "published");
  assert.equal(partiallyCompleted?.metadataVerifiedAt, null, "旧核验时间不代表符合 0041 合同，渐进补齐后必须失效");
  await admin.events.remove({ id: legacyId });
  await assert.rejects(admin.events.update({ id: legacyId, status: "published" }), /引导人|小规模/);
  const [stillArchived] = await db.select().from(schema.events).where(orm.eq(schema.events.id, legacyId));
  assert.equal(stillArchived?.status, "archived");
  assert.equal(stillArchived?.metadataVerifiedAt, null);
  await admin.events.update({
    id: legacyId, status: "published", salonFacilitators: base.salonFacilitators,
    salonCapacityNote: base.salonCapacityNote, salonDiscussionRules: base.salonDiscussionRules,
    salonPreReadingItems: base.salonPreReadingItems, salonDiscussionPrompts: base.salonDiscussionPrompts,
    sourceName: base.sourceName, sourceUrl: base.sourceUrl, rightsNote: base.rightsNote
  });
  assert.equal((await publicCaller.events.byId({ id: legacyId })).salonTheme, "逐步补齐的主题");

  // 0044 起工作坊与论坛都有独立严格发布合同；纯验证沙龙字段清理时切到共用会议类型。
  await admin.events.update({ id: created.id, eventType: "conference" });
  const [switched] = await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id));
  assert.equal(switched?.eventType, "conference");
  assert.equal(switched?.salonTheme, null);
  assert.equal(switched?.salonPreReadingItems, null);
  const [audit] = await db.select().from(schema.auditLogs)
    .where(orm.and(orm.eq(schema.auditLogs.targetType, "event"), orm.eq(schema.auditLogs.targetId, String(created.id))))
    .orderBy(orm.desc(schema.auditLogs.id)).limit(1);
  assert.equal((audit?.afterValue as Record<string, unknown>)?.eventType, "conference");
  assert.equal((audit?.afterValue as Record<string, unknown>)?.salonTheme, null, "审计 after 必须反映实际清理结果");
});
