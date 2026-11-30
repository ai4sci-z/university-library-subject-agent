import assert from "node:assert/strict";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("管理端统计按上海自然日、会话和五类待办返回真实完整口径", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const [{ appRouter }, { db, pool }, schema, drizzle, analytics] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/api/analytics.ts")
  ]);
  const marker = `admin-truth-${Date.now()}`;
  const actor = { id: 990_001, name: "统计测试管理员", role: "admin" as const };
  const caller = appRouter.createCaller({ user: actor, authMethod: "local", requestId: marker });
  const beforeCenter = await caller.analytics.userCenter();
  const beforeTrends = await caller.analytics.trends();

  const now = new Date();
  const today = analytics.shanghaiDateKey(now);
  const [year, month, day] = today.split("-").map(Number);
  // 上海当天 00:30；数据库列按 UTC 存储，因此应落在前一天 16:30Z。
  const boundaryUtc = new Date(Date.UTC(year, month - 1, day, -8, 30));
  const ids: Record<string, number> = {};
  const consultationSessionId = `expert-${marker}`;
  t.after(async () => {
    await db.delete(schema.llmCallLogs).where(drizzle.eq(schema.llmCallLogs.sessionId, marker));
    await db.delete(schema.chatMessages).where(drizzle.inArray(schema.chatMessages.sessionId, [marker, consultationSessionId]));
    if (ids.favorite) await db.delete(schema.resourceFavorites).where(drizzle.eq(schema.resourceFavorites.id, ids.favorite));
    if (ids.browse) await db.delete(schema.browseRecords).where(drizzle.eq(schema.browseRecords.id, ids.browse));
    if (ids.publication) await db.delete(schema.userPublications).where(drizzle.eq(schema.userPublications.id, ids.publication));
    if (ids.application) await db.delete(schema.expertApplications).where(drizzle.eq(schema.expertApplications.id, ids.application));
    if (ids.review) await db.delete(schema.journalReviews).where(drizzle.eq(schema.journalReviews.id, ids.review));
    if (ids.resource) await db.delete(schema.resources).where(drizzle.eq(schema.resources.id, ids.resource));
    if (ids.feedback) await db.delete(schema.feedbacks).where(drizzle.eq(schema.feedbacks.id, ids.feedback));
    await pool.end();
  });

  const [browseInsert] = await db.insert(schema.browseRecords).values({
    userId: 990_002, module: "resource", itemId: marker, title: marker, subject: "哲学", createdAt: boundaryUtc
  });
  ids.browse = Number(browseInsert.insertId);
  const [favoriteInsert] = await db.insert(schema.resourceFavorites).values({
    userId: 990_002, resourceId: 990_003, createdAt: boundaryUtc
  });
  ids.favorite = Number(favoriteInsert.insertId);
  await db.insert(schema.chatMessages).values([
    { userId: 990_002, sessionId: consultationSessionId, role: "user", content: "第一条咨询" },
    { userId: 990_002, sessionId: consultationSessionId, role: "expert", content: "同一会话回复" },
    { userId: 990_002, sessionId: marker, role: "user", content: "智能问答", createdAt: boundaryUtc }
  ]);
  await db.insert(schema.llmCallLogs).values({
    userId: 990_002, sessionId: marker, feature: "chat", mode: "general", question: "统计边界",
    status: "success", latencyMs: 100, answerChars: 4, modelName: "truth-test", createdAt: boundaryUtc
  });
  const [publicationInsert] = await db.insert(schema.userPublications).values({
    userId: 990_002, title: marker, publicationType: "论文", status: "pending"
  });
  ids.publication = Number(publicationInsert.insertId);
  const [applicationInsert] = await db.insert(schema.expertApplications).values({
    userId: 990_002, name: marker, title: "教授", institution: "测试机构", subject: "哲学",
    email: `${marker}@test.invalid`, status: "pending"
  });
  ids.application = Number(applicationInsert.insertId);
  const [reviewInsert] = await db.insert(schema.journalReviews).values({
    journalName: marker, userId: 990_002, userName: marker, status: "pending"
  });
  ids.review = Number(reviewInsert.insertId);
  const [resourceInsert] = await db.insert(schema.resources).values({
    title: marker, subject: "哲学", resourceType: "paper", status: "pending"
  });
  ids.resource = Number(resourceInsert.insertId);
  const [feedbackInsert] = await db.insert(schema.feedbacks).values({
    userId: 990_002, title: marker, content: marker, status: "pending"
  });
  ids.feedback = Number(feedbackInsert.insertId);

  const trends = await caller.analytics.trends();
  const dayLabel = today.slice(5);
  assert.equal(
    trends.days.find((row) => row.day === dayLabel)?.visits,
    (beforeTrends.days.find((row) => row.day === dayLabel)?.visits ?? 0) + 1,
    "上海凌晨记录必须归入上海当天"
  );

  const ops = await caller.analytics.llmOps();
  assert.equal(ops.byDay.length, 7, "近七天序列必须补齐无调用日期");
  assert.deepEqual(ops.byDay.map((row) => row.day), [...ops.byDay.map((row) => row.day)].sort());
  assert.ok(ops.byDay.some((row) => row.day === today && row.total >= 1));

  const center = await caller.analytics.userCenter();
  assert.equal(center.activity.consultations, beforeCenter.activity.consultations + 1, "同一咨询的两条消息只能计一个会话");
  assert.equal(center.pendingItems, beforeCenter.pendingItems + 5, "成果、专家、期刊、资源、反馈五类待办必须全部计入");
});
