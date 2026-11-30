import assert from "node:assert/strict";
import { test } from "node:test";

const URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === URL;

test("学术研讨会严格合同、存量修复、类型隔离和归档恢复形成真实数据库闭环", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `研讨会纵向切片-${Date.now()}`;
  const admin = appRouter.createCaller({ user: { id: 984300, name: "研讨会管理员", role: "admin" }, authMethod: "local", requestId: marker, clientAddressHash: "seminar-admin" });
  const user = appRouter.createCaller({ user: { id: 984301, name: "普通用户", role: "user" }, authMethod: "local", requestId: `${marker}-user`, clientAddressHash: "seminar-user" });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: `${marker}-public`, clientAddressHash: "seminar-public" });
  t.after(async () => {
    const rows = await db.select({ id: schema.events.id }).from(schema.events).where(orm.like(schema.events.title, `${marker}%`));
    if (rows.length) await db.delete(schema.registrations).where(orm.inArray(schema.registrations.eventId, rows.map((row) => Number(row.id))));
    await db.delete(schema.events).where(orm.like(schema.events.title, `${marker}%`));
    await db.delete(schema.auditLogs).where(orm.like(schema.auditLogs.requestId, `${marker}%`));
    await pool.end();
  });

  const startsAt = new Date("2033-09-01T01:00:00.000Z");
  const seminar = {
    title: `${marker}-公开`, subject: "交叉学科", eventType: "seminar" as const, location: "高校研究院研讨室",
    startsAt, endsAt: new Date("2033-09-01T05:00:00.000Z"), organizer: "高校研究院",
    coOrganizer: "高校图书馆", officialUrl: "https://seminar.example.edu/home",
    noticeUrl: "https://seminar.example.edu/notice", registrationUrl: "https://seminar.example.edu/apply",
    materialsUrl: "https://seminar.example.edu/materials", registrationDeadline: new Date("2033-08-28T15:59:00.000Z"),
    agenda: ["研究问题界定", "专题报告与学术评议", "集中讨论与总结"],
    guests: ["李老师 · 高校研究院 · 报告人", "王老师 · 高校图书馆 · 评议人"],
    participationNotes: "申请审核通过后参加，受邀者须完成预读。", feeInfo: "免费",
    contactInfo: "seminar@example.edu", description: "自制学术研讨会验收内容，不包含第三方全文。", capacity: 40,
    seminarResearchQuestions: ["怎样建立可复核的跨学科研究证据链？", "如何记录仍待验证的分歧？"],
    seminarParticipationMode: "application" as const,
    seminarParticipantCriteria: "面向相关研究方向师生；申请时提交研究兴趣，参加前完成指定预读。",
    seminarContributors: [
      { name: "陈老师", institution: "高校研究院", role: "chair" as const },
      { name: "李老师", institution: "高校研究院", role: "presenter" as const },
      { name: "王老师", institution: "高校图书馆", role: "discussant" as const },
      { name: "周老师", institution: "高校研究院", role: "rapporteur" as const }
    ],
    seminarPreReadingItems: [
      { title: "研究数据治理公开指南", sourceName: "高校研究院", officialLandingUrl: "https://seminar.example.edu/reading/data", access: "open" as const },
      { title: "研讨案例材料", sourceName: "高校研究院", officialLandingUrl: "https://seminar.example.edu/reading/case", access: "registered" as const }
    ],
    seminarAgendaItems: [
      { title: "问题界定", phase: "framing" as const, lead: "陈老师", startsAt: "2033-09-01T09:00:00+08:00", durationMinutes: 20 },
      { title: "专题报告", phase: "presentation" as const, lead: "李老师", startsAt: "2033-09-01T09:20:00+08:00", durationMinutes: 40 },
      { title: "学术评议", phase: "commentary" as const, lead: "王老师", startsAt: "2033-09-01T10:00:00+08:00", durationMinutes: 30 },
      { title: "集中讨论", phase: "discussion" as const, lead: "全体与会者", startsAt: "2033-09-01T10:30:00+08:00", durationMinutes: 60 },
      { title: "总结与后续", phase: "synthesis" as const, lead: "周老师", startsAt: "2033-09-01T11:30:00+08:00", durationMinutes: 30 }
    ],
    seminarDiscussionRules: ["发言须回应研究问题并说明证据来源", "引用他人未公开发言前须取得授权"],
    seminarDocumentationPolicy: "仅形成经参与者复核的文字纪要；不录音；公开摘要须由主办方和被引述者确认。",
    seminarMinutesSummary: "主办方核准的自制纪要摘要：形成一项方法共识，并保留一个开放问题。",
    seminarMinutesUrl: "https://seminar.example.edu/minutes",
    seminarConsensusItems: [
      { kind: "consensus" as const, statement: "研究判断须绑定可回溯证据。" },
      { kind: "open_question" as const, statement: "跨机构证据保存期限仍待比较。" },
      { kind: "follow_up" as const, statement: "补充开放数据许可比较。", owner: "王老师" }
    ],
    sourceName: "高校研究院学术研讨会官网", sourceUrl: "https://seminar.example.edu/notice",
    rightsNote: "平台仅展示研讨会元数据与官方入口；预读材料、发言和纪要按来源许可与参与者授权访问。"
  };

  await assert.rejects(admin.events.create({ ...seminar, seminarResearchQuestions: undefined }), /研究问题/);
  await assert.rejects(admin.events.create({ ...seminar, seminarAgendaItems: seminar.seminarAgendaItems.filter((item) => item.phase !== "discussion") }), /讨论阶段/);
  await assert.rejects(admin.events.create({ ...seminar, seminarAgendaItems: seminar.seminarAgendaItems.filter((item) => item.phase !== "synthesis") }), /总结阶段/);
  await assert.rejects(admin.events.create({ ...seminar, seminarContributors: [{ name: "甲", institution: "高校", role: "guest" as "chair" }] }), /Invalid option|chair|presenter/);
  await assert.rejects(admin.events.create({ ...seminar, seminarPreReadingItems: [{ ...seminar.seminarPreReadingItems[0]!, officialLandingUrl: "http://seminar.example.edu/reading" }] }), /HTTPS/);
  await assert.rejects(admin.events.create({ ...seminar, seminarConsensusItems: [{ kind: "consensus" as const, statement: "共识", extra: "禁止透传" }] }), /unrecognized|extra/i);
  await assert.rejects(user.events.adminList({ page: 1, pageSize: 20 }), /FORBIDDEN|管理员/);

  const created = await admin.events.create(seminar);
  await assert.rejects(user.events.update({ id: created.id, seminarParticipantCriteria: "越权修改" }), /FORBIDDEN|管理员/);
  await assert.rejects(user.events.remove({ id: created.id }), /FORBIDDEN|管理员/);
  const [registrationResult] = await db.insert(schema.registrations).values({
    eventId: created.id, userId: 984399, userName: "归档保留测试用户", userEmail: "seminar-keep@example.edu",
    status: "approved", note: "验证软归档保留报名"
  });
  const detail = await publicCaller.events.byId({ id: created.id });
  assert.equal(detail.eventType, "seminar");
  assert.deepEqual(detail.seminarResearchQuestions, seminar.seminarResearchQuestions);
  assert.deepEqual(detail.seminarContributors, seminar.seminarContributors);
  assert.deepEqual(detail.seminarPreReadingItems, seminar.seminarPreReadingItems);
  assert.deepEqual(detail.seminarAgendaItems, seminar.seminarAgendaItems);
  assert.deepEqual(detail.seminarConsensusItems, seminar.seminarConsensusItems);
  assert.equal(detail.competitionTracks, null, "研讨会公开 DTO 必须裁剪竞赛字段");
  assert.equal(detail.salonTheme, null, "研讨会公开 DTO 必须裁剪沙龙字段");
  assert.equal(detail.forumTheme, null, "研讨会公开 DTO 必须裁剪论坛字段");
  assert.equal("createdAt" in detail, false, "公开 DTO 不应暴露内部创建时间");
  assert.ok(detail.metadataVerifiedAt instanceof Date);

  await assert.rejects(admin.events.update({ id: created.id, seminarDocumentationPolicy: null }), /记录与公开方案/);
  assert.equal((await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id)))[0]?.seminarDocumentationPolicy, seminar.seminarDocumentationPolicy);
  await admin.events.remove({ id: created.id });
  const archiveAuditCount = async () => Number((await db.select({ count: orm.count() }).from(schema.auditLogs).where(orm.and(
    orm.eq(schema.auditLogs.targetType, "event"), orm.eq(schema.auditLogs.targetId, String(created.id)), orm.eq(schema.auditLogs.action, "event.archive")
  )))[0]?.count ?? 0);
  const archivedAuditTotal = await archiveAuditCount();
  await assert.rejects(admin.events.remove({ id: created.id }), /CONFLICT|已归档/);
  assert.equal(await archiveAuditCount(), archivedAuditTotal, "重复归档不得生成第二条成功审计");
  await assert.rejects(publicCaller.events.byId({ id: created.id }), /NOT_FOUND|不存在/);
  const [keptRegistration] = await db.select().from(schema.registrations).where(orm.eq(schema.registrations.id, Number(registrationResult.insertId)));
  assert.equal(keptRegistration?.eventId, created.id, "软归档必须保留既有报名记录");
  await admin.events.update({ id: created.id, status: "published" });
  assert.equal((await publicCaller.events.byId({ id: created.id })).seminarParticipationMode, "application");

  const [legacyResult] = await db.insert(schema.events).values({
    title: `${marker}-存量`, subject: "哲学", eventType: "seminar", location: "待补充地点", startsAt,
    organizer: "存量主办方", officialUrl: "https://legacy-seminar.example.edu/home", noticeUrl: "https://legacy-seminar.example.edu/notice",
    registrationUrl: "https://legacy-seminar.example.edu/register", registrationDeadline: new Date("2033-08-01T15:59:00.000Z"),
    agenda: ["待补充"], guests: ["待补充"], participationNotes: "待补充", feeInfo: "待补充",
    contactInfo: "legacy-seminar@example.edu", description: "0043 前存量研讨会", status: "published",
    metadataVerifiedAt: new Date("2032-01-01T00:00:00.000Z")
  });
  const legacyId = Number(legacyResult.insertId);
  await admin.events.update({ id: legacyId, seminarResearchQuestions: ["逐步补齐的研究问题"] });
  const [partiallyCompleted] = await db.select().from(schema.events).where(orm.eq(schema.events.id, legacyId));
  assert.equal(partiallyCompleted?.status, "published");
  assert.equal(partiallyCompleted?.metadataVerifiedAt, null, "旧核验时间不代表符合 0043 当前合同");
  await admin.events.remove({ id: legacyId });
  await assert.rejects(admin.events.update({ id: legacyId, status: "published" }), /参与方式|参与对象/);
  assert.equal((await db.select().from(schema.events).where(orm.eq(schema.events.id, legacyId)))[0]?.status, "archived", "不完整恢复必须零副作用");
  await admin.events.update({
    id: legacyId, status: "published", seminarParticipationMode: seminar.seminarParticipationMode,
    seminarParticipantCriteria: seminar.seminarParticipantCriteria, seminarContributors: seminar.seminarContributors,
    seminarPreReadingItems: seminar.seminarPreReadingItems, seminarAgendaItems: seminar.seminarAgendaItems,
    seminarDiscussionRules: seminar.seminarDiscussionRules, seminarDocumentationPolicy: seminar.seminarDocumentationPolicy,
    sourceName: seminar.sourceName, sourceUrl: seminar.sourceUrl, rightsNote: seminar.rightsNote
  });
  assert.deepEqual((await publicCaller.events.byId({ id: legacyId })).seminarResearchQuestions, ["逐步补齐的研究问题"]);

  await admin.events.update({ id: created.id, eventType: "conference" });
  const [asConference] = await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id));
  assert.equal(asConference?.seminarResearchQuestions, null);
  assert.equal(asConference?.seminarAgendaItems, null);
  assert.equal(asConference?.seminarMinutesUrl, null);
  await assert.rejects(admin.events.update({
    id: created.id, eventType: "seminar", seminarResearchQuestions: seminar.seminarResearchQuestions,
    seminarParticipationMode: seminar.seminarParticipationMode, seminarParticipantCriteria: seminar.seminarParticipantCriteria,
    seminarContributors: seminar.seminarContributors, seminarPreReadingItems: seminar.seminarPreReadingItems,
    seminarAgendaItems: seminar.seminarAgendaItems, seminarDiscussionRules: seminar.seminarDiscussionRules,
    seminarDocumentationPolicy: seminar.seminarDocumentationPolicy
  }), /重新提交信息来源/);
  assert.equal((await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id)))[0]?.eventType, "conference", "来源未重提交的类型切换必须零副作用");
  await admin.events.update({
    id: created.id, eventType: "seminar", seminarResearchQuestions: seminar.seminarResearchQuestions,
    seminarParticipationMode: seminar.seminarParticipationMode, seminarParticipantCriteria: seminar.seminarParticipantCriteria,
    seminarContributors: seminar.seminarContributors, seminarPreReadingItems: seminar.seminarPreReadingItems,
    seminarAgendaItems: seminar.seminarAgendaItems, seminarDiscussionRules: seminar.seminarDiscussionRules,
    seminarDocumentationPolicy: seminar.seminarDocumentationPolicy, sourceName: seminar.sourceName,
    sourceUrl: seminar.sourceUrl, rightsNote: seminar.rightsNote
  });
  const [audit] = await db.select().from(schema.auditLogs)
    .where(orm.and(orm.eq(schema.auditLogs.targetType, "event"), orm.eq(schema.auditLogs.targetId, String(created.id))))
    .orderBy(orm.desc(schema.auditLogs.id)).limit(1);
  assert.equal((audit?.afterValue as Record<string, unknown>)?.eventType, "seminar");
  assert.equal(
    (audit?.afterValue as Record<string, unknown>)?.seminarResearchQuestions,
    "[REDACTED]",
    "审计只证明研究问题字段参与变更，不能复制研讨问题正文"
  );
  assert.equal((audit?.afterValue as Record<string, unknown>)?.forumTheme, null, "审计 after 必须反映实际类型清理结果");
});
