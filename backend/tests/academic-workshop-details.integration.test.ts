import assert from "node:assert/strict";
import { test } from "node:test";

const URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === URL;

test("工作坊严格合同、存量修复、类型隔离、并发容量和归档恢复形成真实数据库闭环", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `工作坊纵向切片-${Date.now()}`;
  const admin = appRouter.createCaller({ user: { id: 984400, name: "工作坊管理员", role: "admin" }, authMethod: "local", requestId: marker, clientAddressHash: "workshop-admin" });
  const user = appRouter.createCaller({ user: { id: 984401, name: "普通用户", role: "user" }, authMethod: "local", requestId: `${marker}-user`, clientAddressHash: "workshop-user" });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: `${marker}-public`, clientAddressHash: "workshop-public" });
  t.after(async () => {
    const rows = await db.select({ id: schema.events.id }).from(schema.events).where(orm.like(schema.events.title, `${marker}%`));
    if (rows.length) await db.delete(schema.registrations).where(orm.inArray(schema.registrations.eventId, rows.map((row) => Number(row.id))));
    await db.delete(schema.events).where(orm.like(schema.events.title, `${marker}%`));
    await db.delete(schema.auditLogs).where(orm.like(schema.auditLogs.requestId, `${marker}%`));
    await pool.end();
  });

  const startsAt = new Date("2033-10-01T01:00:00.000Z");
  const workshop = {
    title: `${marker}-公开`, subject: "交叉学科", eventType: "workshop" as const, location: "高校图书馆数字研习室",
    startsAt, endsAt: new Date("2033-10-01T05:00:00.000Z"), organizer: "高校图书馆",
    coOrganizer: "高校数据科学中心", officialUrl: "https://workshop.example.edu/home",
    noticeUrl: "https://workshop.example.edu/notice", registrationUrl: "https://workshop.example.edu/apply",
    materialsUrl: "https://workshop.example.edu/materials", registrationDeadline: new Date("2033-09-28T15:59:00.000Z"),
    agenda: ["环境核验与示范", "分组动手实践", "成果互评与复盘"],
    guests: ["李老师 · 高校图书馆 · 讲师", "王老师 · 数据科学中心 · 助教"],
    participationNotes: "报名审核通过后参加，须按清单完成课前准备。", feeInfo: "免费",
    contactInfo: "workshop@example.edu", description: "自制工作坊验收内容，仅链接主办方自制材料。", capacity: 40,
    workshopLearningObjectives: ["能够完成一份带处理日志的数据清洗结果", "能够说明分析环境与成果复现步骤"],
    workshopAudienceLevel: "beginner" as const,
    workshopPrerequisites: "无编程先修要求；参加前须完成浏览器和机构账号核验。",
    workshopInstructors: [
      { name: "李老师", institution: "高校图书馆", role: "instructor" as const, expertise: "研究数据治理与可复现分析" },
      { name: "王老师", institution: "数据科学中心", role: "helper" as const, expertise: "Python 环境与现场排障" }
    ],
    workshopSetupItems: [
      { name: "JupyterLab", kind: "software" as const, requirement: "required" as const, platforms: ["windows" as const, "macos" as const, "linux" as const], setupUrl: "https://workshop.example.edu/setup/jupyter", note: "课前完成启动测试" },
      { name: "开放练习数据", kind: "dataset" as const, requirement: "provided" as const, setupUrl: "https://workshop.example.edu/dataset" }
    ],
    workshopHandsOnTasks: [
      { title: "清洗开放数据集", mode: "guided" as const, durationMinutes: 40, expectedOutput: "带处理日志的 CSV 文件" },
      { title: "复现并互评分析", mode: "pair" as const, durationMinutes: 50, expectedOutput: "可运行脚本与同伴复核记录" }
    ],
    workshopMaterials: [
      { title: "课前安装指南", kind: "setup" as const, officialUrl: "https://workshop.example.edu/materials/setup", access: "open" as const },
      { title: "练习代码", kind: "code" as const, officialUrl: "https://workshop.example.edu/materials/code", access: "registered" as const }
    ],
    workshopExpectedOutputs: ["一份带处理日志的数据文件", "一份可运行脚本与环境说明"],
    workshopOutcomeSummary: "主办方核准的自制成果摘要：完成两组可复核练习成果。",
    workshopOutcomeUrl: "https://workshop.example.edu/outcomes",
    sourceName: "高校图书馆工作坊官网", sourceUrl: "https://workshop.example.edu/notice",
    rightsNote: "平台仅展示工作坊元数据和官方材料入口；代码、数据及课件按来源许可访问。"
  };

  await assert.rejects(admin.events.create({ ...workshop, workshopLearningObjectives: undefined }), /学习目标/);
  await assert.rejects(admin.events.create({ ...workshop, workshopInstructors: [{ ...workshop.workshopInstructors[1]! }] }), /至少需要一名讲师/);
  await assert.rejects(admin.events.create({ ...workshop, workshopSetupItems: [{ name: "账号", kind: "account", requirement: "required" }] }), /必须提供 HTTPS 配置入口/);
  await assert.rejects(admin.events.create({ ...workshop, workshopMaterials: [{ ...workshop.workshopMaterials[0]!, officialUrl: "http://workshop.example.edu/file" }] }), /HTTPS/);
  await assert.rejects(admin.events.create({ ...workshop, workshopOutcomeUrl: "https://name:secret@workshop.example.edu/outcome" }), /用户凭据/);
  await assert.rejects(admin.events.create({ ...workshop, workshopHandsOnTasks: [{ ...workshop.workshopHandsOnTasks[0]!, extra: "禁止透传" }] } as Parameters<typeof admin.events.create>[0]), /unrecognized|extra/i);
  await assert.rejects(user.events.adminList({ page: 1, pageSize: 20 }), /FORBIDDEN|管理员/);

  const created = await admin.events.create(workshop);
  await assert.rejects(user.events.update({ id: created.id, workshopPrerequisites: "越权修改" }), /FORBIDDEN|管理员/);
  const detail = await publicCaller.events.byId({ id: created.id });
  assert.equal(detail.eventType, "workshop");
  assert.deepEqual(detail.workshopLearningObjectives, workshop.workshopLearningObjectives);
  assert.deepEqual(detail.workshopInstructors, workshop.workshopInstructors);
  assert.deepEqual(detail.workshopSetupItems, workshop.workshopSetupItems);
  assert.deepEqual(detail.workshopHandsOnTasks, workshop.workshopHandsOnTasks);
  assert.deepEqual(detail.workshopMaterials, workshop.workshopMaterials);
  assert.deepEqual(detail.workshopExpectedOutputs, workshop.workshopExpectedOutputs);
  assert.equal(detail.competitionTracks, null);
  assert.equal(detail.salonTheme, null);
  assert.equal(detail.forumTheme, null);
  assert.equal(detail.seminarResearchQuestions, null);
  assert.equal("createdAt" in detail, false);
  assert.ok(detail.metadataVerifiedAt instanceof Date);

  await assert.rejects(admin.events.update({ id: created.id, workshopPrerequisites: null }), /先修要求/);
  assert.equal((await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id)))[0]?.workshopPrerequisites, workshop.workshopPrerequisites);

  const [registrationResult] = await db.insert(schema.registrations).values({
    eventId: created.id, userId: 984499, userName: "归档保留测试用户", userEmail: "workshop-keep@example.edu",
    status: "approved", note: "验证软归档保留报名"
  });
  await admin.events.remove({ id: created.id });
  const archiveAuditCount = async () => Number((await db.select({ count: orm.count() }).from(schema.auditLogs).where(orm.and(
    orm.eq(schema.auditLogs.targetType, "event"), orm.eq(schema.auditLogs.targetId, String(created.id)), orm.eq(schema.auditLogs.action, "event.archive")
  )))[0]?.count ?? 0);
  const archivedAuditTotal = await archiveAuditCount();
  await assert.rejects(admin.events.remove({ id: created.id }), /CONFLICT|已归档/);
  assert.equal(await archiveAuditCount(), archivedAuditTotal);
  await assert.rejects(publicCaller.events.byId({ id: created.id }), /NOT_FOUND|不存在/);
  assert.equal((await db.select().from(schema.registrations).where(orm.eq(schema.registrations.id, Number(registrationResult.insertId))))[0]?.eventId, created.id);
  await admin.events.update({ id: created.id, status: "published" });

  const [legacyResult] = await db.insert(schema.events).values({
    title: `${marker}-存量`, subject: "哲学", eventType: "workshop", location: "待补充地点", startsAt,
    organizer: "存量主办方", officialUrl: "https://legacy-workshop.example.edu/home", noticeUrl: "https://legacy-workshop.example.edu/notice",
    registrationUrl: "https://legacy-workshop.example.edu/register", registrationDeadline: new Date("2033-09-01T15:59:00.000Z"),
    agenda: ["待补充"], guests: ["待补充"], participationNotes: "待补充", feeInfo: "待补充",
    contactInfo: "legacy-workshop@example.edu", description: "0044 前存量工作坊", status: "published", metadataVerifiedAt: new Date("2032-01-01T00:00:00.000Z")
  });
  const legacyId = Number(legacyResult.insertId);
  await admin.events.update({ id: legacyId, workshopLearningObjectives: ["逐步补齐的学习目标"] });
  assert.equal((await db.select().from(schema.events).where(orm.eq(schema.events.id, legacyId)))[0]?.metadataVerifiedAt, null);
  await admin.events.remove({ id: legacyId });
  await assert.rejects(admin.events.update({ id: legacyId, status: "published" }), /适合程度|先修要求/);
  assert.equal((await db.select().from(schema.events).where(orm.eq(schema.events.id, legacyId)))[0]?.status, "archived");
  await admin.events.update({
    id: legacyId, status: "published", workshopAudienceLevel: workshop.workshopAudienceLevel,
    workshopPrerequisites: workshop.workshopPrerequisites, workshopInstructors: workshop.workshopInstructors,
    workshopSetupItems: workshop.workshopSetupItems, workshopHandsOnTasks: workshop.workshopHandsOnTasks,
    workshopMaterials: workshop.workshopMaterials, workshopExpectedOutputs: workshop.workshopExpectedOutputs,
    sourceName: workshop.sourceName, sourceUrl: workshop.sourceUrl, rightsNote: workshop.rightsNote
  });

  await admin.events.update({ id: created.id, eventType: "conference" });
  const [asConference] = await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id));
  assert.equal(asConference?.workshopLearningObjectives, null);
  assert.equal(asConference?.workshopSetupItems, null);
  assert.equal(asConference?.workshopOutcomeUrl, null);
  await assert.rejects(admin.events.update({
    id: created.id, eventType: "workshop", workshopLearningObjectives: workshop.workshopLearningObjectives,
    workshopAudienceLevel: workshop.workshopAudienceLevel, workshopPrerequisites: workshop.workshopPrerequisites,
    workshopInstructors: workshop.workshopInstructors, workshopSetupItems: workshop.workshopSetupItems,
    workshopHandsOnTasks: workshop.workshopHandsOnTasks, workshopMaterials: workshop.workshopMaterials,
    workshopExpectedOutputs: workshop.workshopExpectedOutputs
  }), /重新提交信息来源/);
  assert.equal((await db.select().from(schema.events).where(orm.eq(schema.events.id, created.id)))[0]?.eventType, "conference");

  const capacityEvent = await admin.events.create({ ...workshop, title: `${marker}-并发`, capacity: 5 });
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, index) => appRouter.createCaller({
    user: { id: 985000 + index, name: `并发用户${index}`, role: "user" }, authMethod: "local",
    requestId: `${marker}-concurrent-${index}`, clientAddressHash: `workshop-${index}`
  }).registrations.enroll({ id: capacityEvent.id, userEmail: `workshop-${index}@example.edu` })));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 5, "20 人并发抢 5 个名额不得超卖");
  assert.equal(Number((await db.select({ count: orm.count() }).from(schema.registrations).where(orm.and(
    orm.eq(schema.registrations.eventId, capacityEvent.id), orm.inArray(schema.registrations.status, ["pending", "approved"])
  )))[0]?.count ?? 0), 5);
});
