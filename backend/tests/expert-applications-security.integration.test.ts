import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = process.env.EXPERT_APPLICATION_TEST_DATABASE_URL
  ?? "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

async function expectCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });
}

test("专家入驻申请完成提交、本人查询、管理员审核和并发安全闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "专家入驻安全测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const ids = {
    reviewer: 996_101,
    secondReviewer: 996_102,
    selfAdmin: 996_103,
    ordinary: 996_104,
    applicant: 996_105,
    unverified: 996_106,
    expert: 996_107,
    concurrent: 996_108,
    rejected: 996_109,
    race: 996_110
  };
  const userIds = Object.values(ids);

  t.after(async () => {
    await db.delete(schema.notifications).where(drizzle.inArray(schema.notifications.userId, userIds));
    await db.delete(schema.auditLogs).where(drizzle.or(
      drizzle.inArray(schema.auditLogs.actorId, userIds),
      drizzle.eq(schema.auditLogs.requestId, marker)
    ));
    await db.delete(schema.expertApplications).where(drizzle.inArray(schema.expertApplications.userId, userIds));
    await db.delete(schema.experts).where(drizzle.inArray(schema.experts.userId, userIds));
    await db.delete(schema.localUsers).where(drizzle.inArray(schema.localUsers.userId, userIds));
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds));
    await pool.end();
  });

  await db.insert(schema.users).values(userIds.map((id) => ({
    id,
    name: `测试账号 ${id}`,
    email: `${marker}-${id}@test.invalid`,
    role: id === ids.reviewer || id === ids.secondReviewer || id === ids.selfAdmin ? "admin" as const : id === ids.expert ? "expert" as const : "user" as const
  })));
  await db.insert(schema.localUsers).values(userIds.map((id) => ({
    userId: id,
    username: `${marker}-${id}`,
    displayName: `测试账号 ${id}`,
    email: `${marker}-${id}@test.invalid`,
    role: id === ids.reviewer || id === ids.secondReviewer || id === ids.selfAdmin ? "admin" as const : id === ids.expert ? "expert" as const : "user" as const,
    passwordHash: "not-used",
    status: "active" as const,
    emailVerifiedAt: id === ids.unverified ? null : new Date()
  })));

  const context = (id: number, role: "user" | "admin" | "expert") => ({
    user: { id, name: `测试账号 ${id}`, role },
    authMethod: "local" as const,
    requestId: marker,
    clientAddressHash: `expert-application-security-${id}`
  });
  const reviewerCaller = appRouter.createCaller(context(ids.reviewer, "admin"));
  const secondReviewerCaller = appRouter.createCaller(context(ids.secondReviewer, "admin"));
  const selfAdminCaller = appRouter.createCaller(context(ids.selfAdmin, "admin"));
  const ordinaryCaller = appRouter.createCaller(context(ids.ordinary, "user"));
  const applicantCaller = appRouter.createCaller(context(ids.applicant, "user"));
  const unverifiedCaller = appRouter.createCaller(context(ids.unverified, "user"));
  const expertCaller = appRouter.createCaller(context(ids.expert, "expert"));
  const concurrentCaller = appRouter.createCaller(context(ids.concurrent, "user"));
  const rejectedCaller = appRouter.createCaller(context(ids.rejected, "user"));
  const raceCaller = appRouter.createCaller(context(ids.race, "user"));

  const applicationInput = (suffix: string) => ({
    name: `申请人-${suffix}`,
    title: "副教授",
    institution: "测试大学",
    subject: "哲学",
    bio: "用于隔离测试的专家申请简介。",
    researchAreas: ["数字人文", "学术资源治理"],
    email: `${marker}-${suffix}-application@test.invalid`,
    phone: "13800000000",
    publications: [{ title: "测试成果", year: 2026 }],
    degrees: [{ degree: "博士", institution: "测试大学" }]
  });

  const submitted = await ordinaryCaller.expertApplications.submit(applicationInput("ordinary"));
  assert.equal(submitted.ok, true);
  assert.equal(submitted.status, "pending");
  const ownApplications = await ordinaryCaller.expertApplications.listMine();
  assert.deepEqual(ownApplications.items.map((item) => item.id), [submitted.id]);
  assert.equal(ownApplications.items[0]?.adminNotes, null);
  const otherApplications = await applicantCaller.expertApplications.listMine();
  assert.equal(otherApplications.items.length, 0, "个人查询不得看到其他人的申请");
  await expectCode(ordinaryCaller.expertApplications.submit(applicationInput("ordinary-duplicate")), "CONFLICT");

  await expectCode(selfAdminCaller.expertApplications.submit(applicationInput("admin")), "FORBIDDEN");
  await expectCode(expertCaller.expertApplications.submit(applicationInput("expert")), "FORBIDDEN");
  await expectCode(unverifiedCaller.expertApplications.submit(applicationInput("unverified")), "CONFLICT");

  const [selfApplicationResult] = await db.insert(schema.expertApplications).values({
    ...applicationInput("self"),
    userId: ids.selfAdmin
  });
  await expectCode(selfAdminCaller.expertApplications.approve({ id: Number(selfApplicationResult.insertId) }), "FORBIDDEN");
  const [selfAfter] = await db.select({ role: schema.users.role }).from(schema.users)
    .where(drizzle.eq(schema.users.id, ids.selfAdmin)).limit(1);
  assert.equal(selfAfter?.role, "admin", "管理员自审失败后角色必须保留");

  const [unverifiedApplicationResult] = await db.insert(schema.expertApplications).values({
    ...applicationInput("unverified-direct"),
    userId: ids.unverified
  });
  const reviewQueueBefore = await reviewerCaller.expertApplications.list();
  assert.equal(reviewQueueBefore.items.find((item) => item.id === submitted.id)?.canApprove, true);
  assert.equal(reviewQueueBefore.items.find((item) => item.id === Number(selfApplicationResult.insertId))?.canApprove, false);
  assert.equal(reviewQueueBefore.items.find((item) => item.id === Number(unverifiedApplicationResult.insertId))?.canApprove, false);
  await expectCode(reviewerCaller.expertApplications.approve({ id: Number(unverifiedApplicationResult.insertId) }), "CONFLICT");

  const applicantSubmission = await applicantCaller.expertApplications.submit(applicationInput("applicant"));
  const approved = await reviewerCaller.expertApplications.approve({ id: applicantSubmission.id, adminNotes: "身份已由学校核验" });
  assert.equal(approved.ok, true);
  await expectCode(reviewerCaller.expertApplications.approve({ id: applicantSubmission.id }), "CONFLICT");
  const applicantApplications = await applicantCaller.expertApplications.listMine();
  assert.equal(applicantApplications.items[0]?.status, "approved");
  assert.equal(applicantApplications.items[0]?.adminNotes, "身份已由学校核验");
  const [expertAfter] = await db.select({ role: schema.users.role }).from(schema.users)
    .where(drizzle.eq(schema.users.id, ids.applicant)).limit(1);
  const [localExpertAfter] = await db.select({ role: schema.localUsers.role }).from(schema.localUsers)
    .where(drizzle.eq(schema.localUsers.userId, ids.applicant)).limit(1);
  const [profileAfter] = await db.select({ verified: schema.experts.verified, active: schema.experts.isActive }).from(schema.experts)
    .where(drizzle.eq(schema.experts.userId, ids.applicant)).limit(1);
  assert.equal(expertAfter?.role, "expert");
  assert.equal(localExpertAfter?.role, "expert");
  assert.deepEqual(profileAfter, { verified: true, active: true });

  const rejectedSubmission = await rejectedCaller.expertApplications.submit(applicationInput("rejected"));
  await reviewerCaller.expertApplications.reject({ id: rejectedSubmission.id, adminNotes: "请补充学校职称证明后重新提交" });
  const rejectedApplications = await rejectedCaller.expertApplications.listMine();
  assert.equal(rejectedApplications.items[0]?.status, "rejected");
  assert.equal(rejectedApplications.items[0]?.adminNotes, "请补充学校职称证明后重新提交");
  const resubmitted = await rejectedCaller.expertApplications.submit(applicationInput("rejected-resubmission"));
  assert.equal(resubmitted.status, "pending", "驳回后允许在新材料准备好时重新提交");

  const concurrentResults = await Promise.allSettled([
    concurrentCaller.expertApplications.submit(applicationInput("concurrent-a")),
    concurrentCaller.expertApplications.submit(applicationInput("concurrent-b"))
  ]);
  assert.equal(concurrentResults.filter((result) => result.status === "fulfilled").length, 1, "并发提交只能成功一次");
  assert.equal(concurrentResults.filter((result) => result.status === "rejected").length, 1);
  const [concurrentCount] = await db.select({ value: drizzle.count() }).from(schema.expertApplications)
    .where(drizzle.and(drizzle.eq(schema.expertApplications.userId, ids.concurrent), drizzle.eq(schema.expertApplications.status, "pending")));
  assert.equal(Number(concurrentCount?.value), 1);

  const raceSubmission = await raceCaller.expertApplications.submit(applicationInput("race"));
  const reviewResults = await Promise.allSettled([
    reviewerCaller.expertApplications.approve({ id: raceSubmission.id, adminNotes: "并发通过" }),
    secondReviewerCaller.expertApplications.reject({ id: raceSubmission.id, adminNotes: "并发驳回" })
  ]);
  assert.equal(reviewResults.filter((result) => result.status === "fulfilled").length, 1, "并发审批只能成功一次");
  assert.equal(reviewResults.filter((result) => result.status === "rejected").length, 1);
  const [raceAfter] = await db.select({ status: schema.expertApplications.status }).from(schema.expertApplications)
    .where(drizzle.eq(schema.expertApplications.id, raceSubmission.id)).limit(1);
  assert.ok(raceAfter?.status === "approved" || raceAfter?.status === "rejected");

  const auditRows = await db.select({ action: schema.auditLogs.action }).from(schema.auditLogs)
    .where(drizzle.and(
      drizzle.eq(schema.auditLogs.requestId, marker),
      drizzle.eq(schema.auditLogs.targetType, "expert_application")
    ));
  assert.ok(auditRows.some((row) => row.action === "expert_application.submit"));
  assert.ok(auditRows.some((row) => row.action === "expert_application.approve"));
  assert.ok(auditRows.some((row) => row.action === "expert_application.reject"));
});
