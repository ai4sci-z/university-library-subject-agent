import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("用户投稿结果中心：反馈、资源举报与期刊评价只返回本人真实处理结果", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "投稿结果集成测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const ids = { owner: 997_201, outsider: 997_202, admin: 997_203 };
  const userIds = Object.values(ids);
  const created = { feedback: 0, report: 0, publishedResource: 0, draftResource: 0, journalReview: 0, approvedJournalReview: 0 };

  t.after(async () => {
    await db.delete(schema.notifications).where(drizzle.inArray(schema.notifications.userId, userIds));
    await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
    if (created.feedback) await db.delete(schema.feedbacks).where(drizzle.eq(schema.feedbacks.id, created.feedback));
    if (created.report) await db.delete(schema.resourceReports).where(drizzle.eq(schema.resourceReports.id, created.report));
    if (created.publishedResource) await db.delete(schema.resources).where(drizzle.eq(schema.resources.id, created.publishedResource));
    if (created.draftResource) await db.delete(schema.resources).where(drizzle.eq(schema.resources.id, created.draftResource));
    if (created.journalReview) await db.delete(schema.journalReviews).where(drizzle.eq(schema.journalReviews.id, created.journalReview));
    if (created.approvedJournalReview) await db.delete(schema.journalReviews).where(drizzle.eq(schema.journalReviews.id, created.approvedJournalReview));
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds));
    await pool.end();
  });

  await db.insert(schema.users).values([
    { id: ids.owner, name: `投稿用户甲-${marker}`, email: `${marker}-owner@example.invalid`, role: "user" },
    { id: ids.outsider, name: `投稿用户乙-${marker}`, email: `${marker}-outsider@example.invalid`, role: "user" },
    { id: ids.admin, name: `投稿审核员-${marker}`, email: `${marker}-admin@example.invalid`, role: "admin" }
  ]);

  const context = (id: number, role: "user" | "admin") => ({
    user: { id, name: `测试账号 ${id}`, role },
    authMethod: "local" as const,
    requestId: `${marker}-${id}`,
    clientAddressHash: "submission-results-test"
  });
  const owner = appRouter.createCaller(context(ids.owner, "user"));
  const outsider = appRouter.createCaller(context(ids.outsider, "user"));
  const admin = appRouter.createCaller(context(ids.admin, "admin"));

  const [publishedResource] = await db.insert(schema.resources).values({
    title: `投稿结果测试资源-${marker}`, resourceType: "paper", subject: "哲学", status: "published"
  });
  created.publishedResource = Number(publishedResource.insertId);

  const feedbackContent = `请修复检索交互-${marker}`;
  const feedbackReply = `已修复并完成回归-${marker}`;
  created.feedback = (await owner.feedback.submit({
    feedbackType: "bug",
    title: `检索问题-${marker}`,
    content: feedbackContent
  })).id;
  await admin.feedback.reply({ id: created.feedback, adminReply: feedbackReply });
  const feedbackResult = (await owner.feedback.listMine()).items.find((item) => Number(item.id) === created.feedback);
  assert.equal(feedbackResult?.status, "resolved");
  assert.equal(feedbackResult?.adminReply, feedbackReply);
  assert.ok(feedbackResult?.handledAt instanceof Date, "反馈处理时间必须来自真实管理员审计事件");
  assert.equal((await outsider.feedback.listMine()).items.some((item) => Number(item.id) === created.feedback), false);
  const feedbackNotice = (await db.select().from(schema.notifications).where(drizzle.eq(schema.notifications.userId, ids.owner)))
    .find((item) => item.title === "反馈已回复");
  assert.equal(feedbackNotice?.title, "反馈已回复");
  await assert.rejects(
    admin.feedback.reply({ id: created.feedback, adminReply: `不应覆盖原回复-${marker}` }),
    (error: unknown) => (error as { code?: string }).code === "CONFLICT",
    "已解决反馈不能再次被管理员改写"
  );
  const feedbackAfterDuplicate = (await owner.feedback.listMine()).items.find((item) => Number(item.id) === created.feedback);
  assert.equal(feedbackAfterDuplicate?.adminReply, feedbackReply);

  const reportReason = `链接失效-${marker}`;
  const reportReply = `已核验并更新官方链接-${marker}`;
  await assert.rejects(
    owner.reports.submit({ resourceId: 9_999_999, reason: "不存在资源" }),
    (error: unknown) => (error as { code?: string }).code === "NOT_FOUND",
    "举报不能指向不存在的资源"
  );
  const [draftResource] = await db.insert(schema.resources).values({
    title: `不可公开资源-${marker}`, resourceType: "paper", subject: "哲学", status: "draft"
  });
  created.draftResource = Number(draftResource.insertId);
  await assert.rejects(
    owner.reports.submit({ resourceId: created.draftResource, reason: "草稿资源" }),
    (error: unknown) => (error as { code?: string }).code === "NOT_FOUND",
    "举报不能指向未公开资源"
  );
  created.report = (await owner.reports.submit({
    resourceId: created.publishedResource,
    reason: reportReason,
    description: `旧链接返回 404-${marker}`
  })).id;
  await admin.reports.resolve({ id: created.report, adminReply: reportReply });
  const reportResult = (await owner.reports.listMine()).items.find((item) => Number(item.id) === created.report);
  assert.equal(reportResult?.status, "resolved");
  assert.equal(reportResult?.adminReply, reportReply);
  assert.ok(reportResult?.handledAt instanceof Date, "资源举报处理时间必须来自真实管理员审计事件");
  assert.equal((await outsider.reports.listMine()).items.some((item) => Number(item.id) === created.report), false);
  const reportNotice = (await db.select().from(schema.notifications).where(drizzle.eq(schema.notifications.userId, ids.owner)))
    .find((item) => item.title === "举报已处理");
  assert.equal(reportNotice?.title, "举报已处理");
  await assert.rejects(
    admin.reports.resolve({ id: created.report, adminReply: `不应覆盖原处理结果-${marker}` }),
    (error: unknown) => (error as { code?: string }).code === "CONFLICT",
    "已解决举报不能再次被管理员改写"
  );
  const reportAfterDuplicate = (await owner.reports.listMine()).items.find((item) => Number(item.id) === created.report);
  assert.equal(reportAfterDuplicate?.adminReply, reportReply);

  const rejectReason = `缺少可核验的审稿周期证据-${marker}`;
  created.journalReview = (await owner.journalReviews.submit({
    journalName: `隔离测试期刊-${marker}`,
    reviewCycle: "约 3 个月",
    acceptanceExperience: `编辑沟通清晰，审稿意见具体，测试标识 ${marker}`,
    pitfalls: "投稿前应逐项核对格式和数据可用性。",
    rating: 4
  })).id;
  await admin.journalReviews.reject({ id: created.journalReview, adminNotes: rejectReason });
  const reviewResult = (await owner.journalReviews.listMine()).items.find((item) => Number(item.id) === created.journalReview);
  assert.equal(reviewResult?.status, "rejected");
  assert.equal(reviewResult?.adminNotes, rejectReason);
  assert.ok(reviewResult?.handledAt instanceof Date, "期刊评价处理时间必须来自真实管理员审计事件");
  assert.equal((await outsider.journalReviews.listMine()).items.some((item) => Number(item.id) === created.journalReview), false);
  await assert.rejects(
    admin.journalReviews.approve({ id: created.journalReview }),
    (error: unknown) => (error as { code?: string }).code === "CONFLICT",
    "已驳回期刊评价不能重新通过"
  );
  const reviewAfterDuplicate = (await owner.journalReviews.listMine()).items.find((item) => Number(item.id) === created.journalReview);
  assert.equal(reviewAfterDuplicate?.status, "rejected");
  assert.equal(reviewAfterDuplicate?.adminNotes, rejectReason);

  created.approvedJournalReview = (await owner.journalReviews.submit({
    journalName: `通过分支测试期刊-${marker}`,
    reviewCycle: "约 2 个月",
    acceptanceExperience: `通过分支的真实投稿经验-${marker}`,
    pitfalls: "投稿前核对格式要求。",
    rating: 5
  })).id;
  await admin.journalReviews.approve({ id: created.approvedJournalReview, adminNotes: `已核验-${marker}` });
  const approvedReviewResult = (await owner.journalReviews.listMine()).items.find((item) => Number(item.id) === created.approvedJournalReview);
  assert.equal(approvedReviewResult?.status, "approved");
  assert.equal(approvedReviewResult?.adminNotes, `已核验-${marker}`);
  assert.ok(approvedReviewResult?.handledAt instanceof Date, "通过的期刊评价也必须有真实处理时间");
  const approvalNotice = (await db.select().from(schema.notifications).where(drizzle.eq(schema.notifications.userId, ids.owner)))
    .find((item) => item.content.includes("通过分支测试期刊"));
  assert.equal(approvalNotice?.title, "投稿评价已通过审核");
  await assert.rejects(
    admin.journalReviews.reject({ id: created.approvedJournalReview, adminNotes: `不应改判-${marker}` }),
    (error: unknown) => (error as { code?: string }).code === "CONFLICT",
    "已通过期刊评价不能再次驳回"
  );

  const auditRows = await db.select({ action: schema.auditLogs.action, targetType: schema.auditLogs.targetType, targetId: schema.auditLogs.targetId })
    .from(schema.auditLogs)
    .where(drizzle.and(
      drizzle.eq(schema.auditLogs.actorId, ids.admin),
      drizzle.inArray(schema.auditLogs.action, ["feedback.reply", "resource_report.resolve", "journal_review.reject", "journal_review.approve"])
    ));
  assert.deepEqual(new Set(auditRows.map((row) => `${row.action}:${row.targetType}:${row.targetId}`)), new Set([
    `feedback.reply:feedback:${created.feedback}`,
    `resource_report.resolve:resource_report:${created.report}`,
    `journal_review.reject:journal_review:${created.journalReview}`,
    `journal_review.approve:journal_review:${created.approvedJournalReview}`
  ]));
});
