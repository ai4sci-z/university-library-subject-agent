import assert from "node:assert/strict";
import { test } from "node:test";

const URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === URL;

test("学术竞赛详情、权限、渐进补齐和归档恢复形成真实数据库闭环", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `竞赛纵向切片-${Date.now()}`;
  const admin = appRouter.createCaller({ user: { id: 984040, name: "竞赛管理员", role: "admin" }, authMethod: "local", requestId: marker, clientAddressHash: "competition-admin" });
  const user = appRouter.createCaller({ user: { id: 984041, name: "普通用户", role: "user" }, authMethod: "local", requestId: `${marker}-user`, clientAddressHash: "competition-user" });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: `${marker}-public`, clientAddressHash: "competition-public" });
  t.after(async () => {
    const rows = await db.select({ id: schema.events.id }).from(schema.events).where(orm.like(schema.events.title, `${marker}%`));
    if (rows.length) await db.delete(schema.registrations).where(orm.inArray(schema.registrations.eventId, rows.map((row) => Number(row.id))));
    await db.delete(schema.events).where(orm.like(schema.events.title, `${marker}%`));
    await db.delete(schema.auditLogs).where(orm.like(schema.auditLogs.requestId, `${marker}%`));
    await pool.end();
  });

  const startsAt = new Date("2031-10-10T01:00:00.000Z");
  const base = {
    title: `${marker}-公开`, subject: "交叉学科", eventType: "competition" as const, location: "高校创新中心",
    startsAt, endsAt: new Date("2031-10-12T09:00:00.000Z"), organizer: "高校图书馆",
    officialUrl: "https://competition.example.edu/home", noticeUrl: "https://competition.example.edu/notice",
    registrationUrl: "https://competition.example.edu/register", materialsUrl: "https://competition.example.edu/rules",
    registrationDeadline: new Date("2031-09-20T15:59:00.000Z"),
    agenda: ["开幕与规则说明", "现场答辩"], guests: ["评审委员会 · 高校联合专家组"],
    participationNotes: "通过官方入口报名并接受资格审核。", feeInfo: "免费", contactInfo: "competition@example.edu",
    description: "面向高校师生的自制学术创新竞赛验收内容。", capacity: 200,
    competitionTracks: ["人文社会科学创新赛道", "交叉学科方法赛道"],
    eligibility: "高校在读学生与青年教师均可报名，须通过资格审核。",
    teamRules: "每队 2—5 人，每人仅可加入一个团队。",
    competitionSchedule: ["2031-08-01 至 09-20：报名与资格审核", "2031-10-10 至 10-12：现场答辩"],
    submissionRequirements: "提交匿名 PDF 作品、原创声明与数据来源说明；文件不超过 20MB。",
    judgingCriteria: ["学术价值 40%", "方法严谨性 30%", "创新与表达 30%"],
    awards: ["一等奖 1 项", "二等奖 2 项", "优秀奖若干"],
    appealProcess: "结果公示 5 个工作日；异议须通过主办方官网实名提交，主办方在 10 个工作日内答复。",
    sourceName: "高校图书馆竞赛官网", sourceUrl: "https://competition.example.edu/rules",
    rightsNote: "平台仅展示竞赛元数据并链接官方入口；参赛材料、评审与奖项规则以主办方通知为准。"
  };

  await assert.rejects(admin.events.create({ ...base, judgingCriteria: undefined }), /评审标准/);
  await assert.rejects(user.events.adminList({ page: 1, pageSize: 20 }), /FORBIDDEN|管理员/);

  const created = await admin.events.create(base);
  const [registrationResult] = await db.insert(schema.registrations).values({
    eventId: created.id, userId: 984099, userName: "归档保留测试用户", userEmail: "archive-keep@example.edu",
    status: "approved", note: "验证软归档保留报名"
  });
  const detail = await publicCaller.events.byId({ id: created.id });
  assert.equal(detail.eventType, "competition");
  assert.deepEqual(detail.competitionTracks, base.competitionTracks);
  assert.deepEqual(detail.judgingCriteria, base.judgingCriteria);
  assert.equal(detail.sourceUrl, base.sourceUrl);
  assert.equal("createdAt" in detail, false, "公开 DTO 不应暴露内部创建时间");
  assert.equal("metadataVerifiedAt" in detail, true);

  await admin.events.remove({ id: created.id });
  await assert.rejects(publicCaller.events.byId({ id: created.id }), /NOT_FOUND|不存在/);
  const [archived] = await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id));
  assert.equal(archived?.status, "archived", "归档不能硬删除活动");
  const [keptRegistration] = await db.select().from(schema.registrations).where(orm.eq(schema.registrations.id, Number(registrationResult.insertId)));
  assert.equal(keptRegistration?.eventId, created.id, "软归档必须保留既有报名记录");
  await admin.events.update({ id: created.id, status: "published" });
  assert.equal((await publicCaller.events.byId({ id: created.id })).title, base.title);
  await assert.rejects(admin.events.update({ id: created.id, sourceUrl: null }), /来源链接/);
  const [unchangedVerified] = await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id));
  assert.equal(unchangedVerified?.sourceUrl, base.sourceUrl, "已核验竞赛清空必填来源必须零副作用");

  const [legacyResult] = await db.insert(schema.events).values({
    title: `${marker}-存量`, subject: "哲学", eventType: "competition", location: "待补充地点",
    startsAt, endsAt: null, organizer: null, officialUrl: null, noticeUrl: null,
    registrationUrl: null, registrationDeadline: null, agenda: null, guests: null,
    participationNotes: null, feeInfo: null, contactInfo: null, description: null,
    status: "published", metadataVerifiedAt: null
  });
  const legacyId = Number(legacyResult.insertId);
  await admin.events.update({ id: legacyId, title: `${marker}-存量-渐进补齐` });
  await admin.events.update({ id: legacyId, officialUrl: "https://legacy.example.edu/home" });
  const [partiallyRepaired] = await db.select().from(schema.events).where(orm.eq(schema.events.id, legacyId));
  assert.equal(partiallyRepaired?.title, `${marker}-存量-渐进补齐`);
  assert.equal(partiallyRepaired?.officialUrl, "https://legacy.example.edu/home");
  assert.equal(partiallyRepaired?.metadataVerifiedAt, null, "尚未完整的存量行不得被伪标为已核验");
  await admin.events.remove({ id: legacyId });
  await assert.rejects(
    admin.events.update({ id: legacyId, status: "published" }),
    /organizer|主办|noticeUrl|通知|赛道设置|参赛资格/,
    "基础详情或竞赛专属合同仍不完整时都必须阻断恢复发布"
  );
  const [stillArchived] = await db.select().from(schema.events).where(orm.eq(schema.events.id, legacyId));
  assert.equal(stillArchived?.status, "archived", "恢复失败不得产生副作用");
  assert.equal(stillArchived?.metadataVerifiedAt, null);

  await admin.events.update({
    id: legacyId, status: "published", organizer: "存量主办方",
    noticeUrl: "https://legacy.example.edu/notice", registrationUrl: "https://legacy.example.edu/register",
    registrationDeadline: new Date("2031-09-10T15:59:00.000Z"), agenda: ["待补充赛程"],
    guests: ["待补充评委"], participationNotes: "待补充", feeInfo: "待补充",
    contactInfo: "legacy@example.edu", description: "0040 前存量竞赛",
    competitionTracks: base.competitionTracks,
    eligibility: base.eligibility, teamRules: base.teamRules, competitionSchedule: base.competitionSchedule,
    submissionRequirements: base.submissionRequirements, judgingCriteria: base.judgingCriteria,
    awards: base.awards, appealProcess: base.appealProcess, sourceName: base.sourceName,
    sourceUrl: base.sourceUrl, rightsNote: base.rightsNote
  });
  assert.equal((await publicCaller.events.byId({ id: legacyId })).title, `${marker}-存量-渐进补齐`);

  // 0044 起工作坊有独立严格发布合同；纯验证竞赛字段清理时切到共用会议类型。
  await admin.events.update({ id: created.id, eventType: "conference" });
  const [switched] = await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id));
  assert.equal(switched?.eventType, "conference");
  assert.equal(switched?.competitionTracks, null);
  assert.equal(switched?.appealProcess, null);
  const [audit] = await db.select().from(schema.auditLogs)
    .where(orm.and(orm.eq(schema.auditLogs.targetType, "event"), orm.eq(schema.auditLogs.targetId, String(created.id))))
    .orderBy(orm.desc(schema.auditLogs.id)).limit(1);
  assert.equal((audit?.afterValue as Record<string, unknown>)?.eventType, "conference");
  assert.equal((audit?.afterValue as Record<string, unknown>)?.competitionTracks, null, "审计 after 必须反映实际清理结果");
});
