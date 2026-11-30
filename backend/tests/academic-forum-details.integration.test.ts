import assert from "node:assert/strict";
import { test } from "node:test";

const URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === URL;

test("学术论坛详情、严格结构、类型清理和归档恢复形成真实数据库闭环", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `论坛纵向切片-${Date.now()}`;
  const admin = appRouter.createCaller({ user: { id: 984200, name: "论坛管理员", role: "admin" }, authMethod: "local", requestId: marker, clientAddressHash: "forum-admin" });
  const user = appRouter.createCaller({ user: { id: 984201, name: "普通用户", role: "user" }, authMethod: "local", requestId: `${marker}-user`, clientAddressHash: "forum-user" });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: `${marker}-public`, clientAddressHash: "forum-public" });
  t.after(async () => {
    const rows = await db.select({ id: schema.events.id }).from(schema.events).where(orm.like(schema.events.title, `${marker}%`));
    if (rows.length) await db.delete(schema.registrations).where(orm.inArray(schema.registrations.eventId, rows.map((row) => Number(row.id))));
    await db.delete(schema.events).where(orm.like(schema.events.title, `${marker}%`));
    await db.delete(schema.auditLogs).where(orm.like(schema.auditLogs.requestId, `${marker}%`));
    await pool.end();
  });

  const startsAt = new Date("2032-06-20T01:00:00.000Z");
  const forum = {
    title: `${marker}-公开`, subject: "管理学", eventType: "forum" as const, location: "高校图书馆报告厅",
    startsAt, endsAt: new Date("2032-06-20T09:00:00.000Z"), organizer: "高校图书馆",
    officialUrl: "https://forum.example.edu/home", noticeUrl: "https://forum.example.edu/notice",
    registrationUrl: "https://forum.example.edu/register", materialsUrl: "https://forum.example.edu/materials",
    registrationDeadline: new Date("2032-06-18T15:59:00.000Z"),
    agenda: ["开幕与主旨演讲", "主论坛与分论坛", "成果发布"], guests: ["张老师 · 高校图书馆 · 主旨嘉宾"],
    participationNotes: "审核通过后凭报名信息参会。", feeInfo: "免费", contactInfo: "forum@example.edu",
    description: "自制学术论坛验收内容，不包含第三方全文。", capacity: 300,
    forumTheme: "开放科学与大学知识基础设施",
    forumKeynote: "围绕开放获取、研究数据治理与高校知识基础设施形成跨机构对话。",
    forumModerators: ["李老师 · 高校图书馆 · 主论坛主持人"],
    forumSpeakers: [
      { name: "张老师", institution: "高校图书馆", role: "主旨演讲嘉宾" },
      { name: "周老师", institution: "研究生院", role: "分论坛报告人" }
    ],
    forumSessions: [
      { title: "开放科学基础设施", kind: "main" as const, moderator: "李老师", startsAt: "09:30-11:30", topics: ["开放获取", "研究数据治理"] },
      { title: "可信科研工作流", kind: "sub" as const, moderator: "王老师", startsAt: "14:00-16:00", topics: ["可复现研究", "数据与代码保存"] }
    ],
    forumAudience: "面向高校师生、图书馆员、科研管理人员和相关研究机构代表。",
    forumCapacityNote: "主会场限 300 人；分论坛按场地限额，满额后进入候补。",
    forumRegistrationNotes: "实名报名，经主办方审核确认；候补和改签以邮件通知为准。",
    forumInteractionRules: ["现场提问须经主持人确认", "线上问题审核后进入问答环节", "未经授权不得录制演讲内容"],
    forumResourceLinks: [
      { title: "论坛议程", kind: "material" as const, officialUrl: "https://forum.example.edu/agenda", access: "open" as const },
      { title: "论坛直播", kind: "livestream" as const, officialUrl: "https://forum.example.edu/live", access: "restricted" as const },
      { title: "论坛成果", kind: "outcome" as const, officialUrl: "https://forum.example.edu/outcome", access: "open" as const }
    ],
    forumOutcomeSummary: "主办方确认的成果摘要包括开放科学服务倡议与后续工作计划。",
    sourceName: "高校图书馆论坛官网", sourceUrl: "https://forum.example.edu/notice",
    rightsNote: "平台仅展示论坛元数据与官方入口；演讲、直播、回放和成果权利以主办方授权为准。"
  };

  await assert.rejects(admin.events.create({ ...forum, forumSessions: undefined }), /主论坛|分论坛/);
  await assert.rejects(admin.events.create({ ...forum, forumSpeakers: [{ name: "张老师", institution: "高校图书馆", role: "" }] }), /too_small|角色|String/);
  await assert.rejects(admin.events.create({ ...forum, forumSessions: [{ ...forum.forumSessions[0]!, kind: "panel" as "main" }] }), /Invalid option|main|sub/);
  await assert.rejects(admin.events.create({ ...forum, forumResourceLinks: [{ ...forum.forumResourceLinks[0]!, officialUrl: "http://forum.example.edu/agenda" }] }), /HTTPS/);
  await assert.rejects(admin.events.create({ ...forum, forumResourceLinks: [{ ...forum.forumResourceLinks[0]!, kind: "download" as "material" }] }), /Invalid option|material|livestream/);
  await assert.rejects(user.events.adminList({ page: 1, pageSize: 20 }), /FORBIDDEN|管理员/);

  const created = await admin.events.create(forum);
  await assert.rejects(user.events.update({ id: created.id, forumTheme: "越权修改" }), /FORBIDDEN|管理员/);
  await assert.rejects(user.events.remove({ id: created.id }), /FORBIDDEN|管理员/);
  const [registrationResult] = await db.insert(schema.registrations).values({
    eventId: created.id, userId: 984299, userName: "归档保留测试用户", userEmail: "forum-keep@example.edu",
    status: "approved", note: "验证软归档保留报名"
  });
  const detail = await publicCaller.events.byId({ id: created.id });
  assert.equal(detail.eventType, "forum");
  assert.equal(detail.forumTheme, forum.forumTheme);
  assert.deepEqual(detail.forumSpeakers, forum.forumSpeakers);
  assert.deepEqual(detail.forumSessions, forum.forumSessions);
  assert.deepEqual(detail.forumResourceLinks, forum.forumResourceLinks);
  assert.equal(detail.competitionTracks, null, "论坛公开 DTO 必须裁剪竞赛字段");
  assert.equal(detail.salonTheme, null, "论坛公开 DTO 必须裁剪沙龙字段");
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
  const [keptRegistration] = await db.select().from(schema.registrations).where(orm.eq(schema.registrations.id, Number(registrationResult.insertId)));
  assert.equal(keptRegistration?.eventId, created.id, "软归档必须保留既有报名记录");
  await admin.events.update({ id: created.id, status: "published" });
  await assert.rejects(admin.events.update({ id: created.id, forumTheme: null }), /论坛主题/);
  assert.equal((await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id)))[0]?.forumTheme, forum.forumTheme);

  const [legacyResult] = await db.insert(schema.events).values({
    title: `${marker}-存量`, subject: "哲学", eventType: "forum", location: "待补充地点", startsAt,
    organizer: "存量主办方", officialUrl: "https://legacy-forum.example.edu/home", noticeUrl: "https://legacy-forum.example.edu/notice",
    registrationUrl: "https://legacy-forum.example.edu/register", registrationDeadline: new Date("2032-06-01T15:59:00.000Z"),
    agenda: ["待补充"], guests: ["待补充"], participationNotes: "待补充", feeInfo: "待补充",
    contactInfo: "legacy-forum@example.edu", description: "0042 前存量论坛", status: "published",
    metadataVerifiedAt: new Date("2031-01-01T00:00:00.000Z")
  });
  const legacyId = Number(legacyResult.insertId);
  await admin.events.update({ id: legacyId, forumTheme: "逐步补齐的论坛主题" });
  const [partiallyCompleted] = await db.select().from(schema.events).where(orm.eq(schema.events.id, legacyId));
  assert.equal(partiallyCompleted?.status, "published");
  assert.equal(partiallyCompleted?.metadataVerifiedAt, null, "旧核验时间不代表符合 0042 合同");
  await admin.events.remove({ id: legacyId });
  await assert.rejects(admin.events.update({ id: legacyId, status: "published" }), /论坛主旨|主持人/);
  const [stillArchived] = await db.select().from(schema.events).where(orm.eq(schema.events.id, legacyId));
  assert.equal(stillArchived?.status, "archived", "不完整恢复必须零副作用");
  await admin.events.update({
    id: legacyId, status: "published", forumKeynote: forum.forumKeynote, forumModerators: forum.forumModerators,
    forumSpeakers: forum.forumSpeakers, forumSessions: forum.forumSessions, forumAudience: forum.forumAudience,
    forumCapacityNote: forum.forumCapacityNote, forumRegistrationNotes: forum.forumRegistrationNotes,
    forumInteractionRules: forum.forumInteractionRules, forumResourceLinks: forum.forumResourceLinks,
    sourceName: forum.sourceName, sourceUrl: forum.sourceUrl, rightsNote: forum.rightsNote
  });
  assert.equal((await publicCaller.events.byId({ id: legacyId })).forumTheme, "逐步补齐的论坛主题");

  const competition = {
    eventType: "competition" as const,
    competitionTracks: ["开放科学创新赛道"], eligibility: "高校在读学生", teamRules: "每队 1 至 5 人",
    competitionSchedule: ["报名", "评审", "决赛"], submissionRequirements: "提交原创作品与声明",
    judgingCriteria: ["学术价值 50%", "实践价值 50%"], awards: ["一等奖 1 项"], appealProcess: "公示期内通过官方邮箱申诉",
    sourceName: "竞赛官网", sourceUrl: "https://forum.example.edu/competition", rightsNote: "参赛材料权利以主办方规则为准"
  };
  const { sourceName: _competitionSourceName, sourceUrl: _competitionSourceUrl, rightsNote: _competitionRightsNote, ...competitionWithoutSource } = competition;
  await assert.rejects(admin.events.update({ id: created.id, ...competitionWithoutSource }), /重新提交信息来源|来源链接|权利说明/);
  assert.equal((await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id)))[0]?.eventType, "forum", "缺少新来源的类型切换必须零副作用");
  await admin.events.update({ id: created.id, ...competition });
  const [asCompetition] = await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id));
  assert.equal(asCompetition?.forumTheme, null);
  assert.equal(asCompetition?.forumSessions, null);

  const salon = {
    eventType: "salon" as const, salonTheme: "科研诚信沙龙", salonFacilitators: ["林老师 · 主引导人"],
    salonCapacityNote: "限 30 人，满额候补", salonDiscussionRules: ["尊重发言顺序"],
    salonPreReadingItems: [{ title: "公开指南", sourceName: "高校图书馆", officialUrl: "https://forum.example.edu/guide", access: "open" as const }],
    salonDiscussionPrompts: ["如何落实开放科学？"], sourceName: "沙龙官网",
    sourceUrl: "https://forum.example.edu/salon", rightsNote: "仅展示官方入口"
  };
  await admin.events.update({ id: created.id, ...salon });
  const [asSalon] = await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id));
  assert.equal(asSalon?.competitionTracks, null);
  assert.equal(asSalon?.forumTheme, null);
  assert.equal(asSalon?.salonTheme, salon.salonTheme);
  const [audit] = await db.select().from(schema.auditLogs)
    .where(orm.and(orm.eq(schema.auditLogs.targetType, "event"), orm.eq(schema.auditLogs.targetId, String(created.id))))
    .orderBy(orm.desc(schema.auditLogs.id)).limit(1);
  assert.equal((audit?.afterValue as Record<string, unknown>)?.eventType, "salon");
  assert.equal((audit?.afterValue as Record<string, unknown>)?.forumTheme, null, "审计 after 必须反映实际清理结果");
  assert.equal((audit?.afterValue as Record<string, unknown>)?.competitionTracks, null);
});
