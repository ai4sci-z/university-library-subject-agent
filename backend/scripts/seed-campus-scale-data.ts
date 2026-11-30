import { randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";
import { asc, like, sql } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { env } from "../src/env.js";
import {
  auditLogs,
  authSecurityEvents,
  browseRecords,
  chatMessages,
  events,
  expertApplications,
  feedbacks,
  journalReviews,
  knowledgeChunks,
  knowledgeDocuments,
  llmCallLogs,
  llmDailyQuota,
  localUsers,
  notifications,
  registrations,
  resourceFavorites,
  resourceReports,
  resources,
  reviewLikes,
  subjectDatabases,
  userProfiles,
  userPublications,
  userReviews,
  users
} from "../src/db/schema.js";

const scryptAsync = promisify(scrypt);
const USER_TOTAL = 12_000;
const DEMO_EMAIL_PATTERN = "campus-demo-%@example.edu.cn";
const MARKER = "[本地高校演示]";
const SUBJECTS = ["哲学", "经济学", "法学", "教育学", "文学", "历史学", "理学", "工学", "农学", "医学", "管理学", "艺术学", "交叉学科"] as const;
const COLLEGES = ["人文学院", "经济管理学院", "法学院", "教育学院", "外国语学院", "历史文化学院", "数学与统计学院", "信息工程学院", "农学院", "医学院", "公共管理学院", "艺术学院", "交叉科学研究院"];
const RESEARCH_FIELDS = ["人工智能", "数字人文", "知识组织", "智能检索", "公共治理", "材料科学", "生命健康", "绿色农业", "教育技术", "金融科技", "法学理论", "文化遗产", "复杂系统"];
const SURNAMES = "赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜".split("");
const GIVEN_NAMES = ["文轩", "思远", "若溪", "明哲", "雨桐", "浩然", "静姝", "承宇", "怀瑾", "知微", "行知", "清源", "砚秋", "松岩", "语彤", "书宁"];

let seed = 20260827;
function rand() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}
function pick<T>(items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)];
}
function dateWithin(daysBack: number) {
  const value = new Date();
  value.setDate(value.getDate() - Math.floor(rand() * daysBack));
  value.setHours(8 + Math.floor(rand() * 12), Math.floor(rand() * 60), 0, 0);
  return value;
}
function campusName(index: number) {
  return `${pick(SURNAMES)}${pick(GIVEN_NAMES)}${String(index + 1).padStart(5, "0")}`;
}
async function insertChunked<T>(table: unknown, rows: T[], size = 500) {
  for (let index = 0; index < rows.length; index += size) {
    await db.insert(table as never).values(rows.slice(index, index + size) as never);
  }
}
async function unknownPasswordHash() {
  const salt = randomBytes(16).toString("hex");
  const password = randomBytes(32).toString("hex");
  const digest = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${digest.toString("hex")}`;
}

function assertLocalOnly() {
  if (env.NODE_ENV === "production") {
    throw new Error("校园规模演示数据只允许写入本地/测试数据库。");
  }
}

async function cleanPreviousCampusDemo() {
  const userSubquery = sql`SELECT id FROM users WHERE email LIKE ${DEMO_EMAIL_PATTERN}`;
  await db.execute(sql`DELETE FROM review_likes WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM resource_favorites WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM browse_records WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM notifications WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM llm_daily_quota WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM registrations WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM resource_reports WHERE reporter_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM expert_applications WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM journal_reviews WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM user_reviews WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM user_publications WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM feedbacks WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM chat_messages WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM llm_call_logs WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM auth_security_events WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM audit_logs WHERE action LIKE 'campus.demo.%'`);
  await db.execute(sql`DELETE FROM user_profiles WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM local_users WHERE user_id IN (${userSubquery})`);
  await db.execute(sql`DELETE FROM users WHERE email LIKE ${DEMO_EMAIL_PATTERN}`);
  await db.execute(sql`DELETE FROM knowledge_chunks WHERE document_id IN (SELECT id FROM knowledge_documents WHERE title LIKE ${`${MARKER}%`})`);
  await db.execute(sql`DELETE FROM knowledge_documents WHERE title LIKE ${`${MARKER}%`}`);
}

async function seedCampusUsers() {
  const usersToInsert: typeof users.$inferInsert[] = [];
  for (let index = 0; index < USER_TOTAL; index += 1) {
    const name = campusName(index);
    usersToInsert.push({
      name,
      email: `campus-demo-${String(index + 1).padStart(5, "0")}@example.edu.cn`,
      role: "user",
      lastSignInAt: index % 5 === 0 ? null : dateWithin(120),
      createdAt: dateWithin(1_460)
    });
  }
  await insertChunked(users, usersToInsert);

  const campusUsers = await db.select({ id: users.id, name: users.name, email: users.email, createdAt: users.createdAt })
    .from(users).where(like(users.email, DEMO_EMAIL_PATTERN)).orderBy(asc(users.id));
  if (campusUsers.length !== USER_TOTAL) throw new Error(`校园演示用户数量异常：${campusUsers.length}/${USER_TOTAL}`);

  const passwordHash = await unknownPasswordHash();
  const accounts: typeof localUsers.$inferInsert[] = [];
  const profiles: typeof userProfiles.$inferInsert[] = [];
  campusUsers.forEach((user, index) => {
    const identity = index < 9_600 ? "student" : index < 11_600 ? "teacher" : "researcher";
    const subject = SUBJECTS[index % SUBJECTS.length];
    const status = index % 100 < 94 ? "active" : index % 100 < 98 ? "pending_verification" : "disabled";
    accounts.push({
      userId: Number(user.id),
      username: `campus_demo_${String(index + 1).padStart(5, "0")}`,
      displayName: user.name,
      email: user.email,
      role: "user",
      passwordHash,
      status,
      emailVerifiedAt: status === "active" ? dateWithin(1_200) : null,
      lastLoginAt: index % 5 === 0 ? null : dateWithin(120),
      createdAt: user.createdAt,
      mustChangePassword: true
    });
    profiles.push({
      userId: Number(user.id),
      school: "示范大学",
      college: COLLEGES[index % COLLEGES.length],
      major: `${subject}相关专业`,
      year: identity === "student" ? `${2022 + (index % 5)}级` : identity === "teacher" ? "教职工" : "科研人员",
      identity,
      phone: `188${String(index + 1).padStart(8, "0")}`,
      researchField: RESEARCH_FIELDS[index % RESEARCH_FIELDS.length],
      advisor: identity === "student" ? `导师${SURNAMES[index % SURNAMES.length]}老师` : null,
      bio: `${MARKER}${identity === "student" ? "在校学生" : identity === "teacher" ? "教学科研人员" : "专职研究人员"}，关注${RESEARCH_FIELDS[index % RESEARCH_FIELDS.length]}与${subject}交叉研究。`
    });
  });
  await insertChunked(localUsers, accounts);
  await insertChunked(userProfiles, profiles);
  return campusUsers;
}

async function seedCampusActivity(campusUsers: Awaited<ReturnType<typeof seedCampusUsers>>) {
  const resourceRows = await db.select({ id: resources.id, title: resources.title, subject: resources.subject }).from(resources).orderBy(asc(resources.id)).limit(5_000);
  const eventRows = await db.select({ id: events.id, title: events.title }).from(events).orderBy(asc(events.id)).limit(2_000);
  const journalRows = await db.select({ id: subjectDatabases.id, name: subjectDatabases.name }).from(subjectDatabases).orderBy(asc(subjectDatabases.id));
  if (!resourceRows.length || !eventRows.length || !journalRows.length) throw new Error("校园活动数据依赖的资源、活动或期刊为空。");

  const favorites: typeof resourceFavorites.$inferInsert[] = [];
  const browsing: typeof browseRecords.$inferInsert[] = [];
  const notices: typeof notifications.$inferInsert[] = [];
  const quotas: typeof llmDailyQuota.$inferInsert[] = [];
  const chats: typeof chatMessages.$inferInsert[] = [];
  const llmCalls: typeof llmCallLogs.$inferInsert[] = [];
  const securityEvents: typeof authSecurityEvents.$inferInsert[] = [];

  campusUsers.forEach((user, index) => {
    const userId = Number(user.id);
    for (let offset = 0; offset < 2; offset += 1) {
      const resource = resourceRows[(index * 7 + offset * 137) % resourceRows.length];
      favorites.push({ userId, resourceId: Number(resource.id), createdAt: dateWithin(365) });
    }
    for (let offset = 0; offset < 5; offset += 1) {
      const resource = resourceRows[(index * 11 + offset * 97) % resourceRows.length];
      browsing.push({ userId, module: "资源", itemId: String(resource.id), title: resource.title, subject: resource.subject, createdAt: dateWithin(120) });
    }
    notices.push({
      userId,
      title: `${MARKER}图书馆学科服务通知`,
      content: `你关注的${SUBJECTS[index % SUBJECTS.length]}学科本周新增资源与活动，请进入平台查看。`,
      notificationType: index % 4 === 0 ? "resource" : "system",
      read: index % 3 !== 0,
      createdAt: dateWithin(60)
    });
    if (index < 6_000) notices.push({ userId, title: `${MARKER}活动提醒`, content: "已预约活动将在本周举行，请留意时间与地点。", notificationType: "event", read: index % 2 === 0, createdAt: dateWithin(30) });
    if (index < 8_000) quotas.push({ userId, day: "2026-08-27", used: index % 20 });
    const requestId = `campus-demo-${String(index + 1).padStart(5, "0")}`;
    chats.push(
      { userId, sessionId: requestId, requestId, role: "user", content: `${MARKER}请推荐${SUBJECTS[index % SUBJECTS.length]}方向的入门资源。`, createdAt: dateWithin(90), updatedAt: dateWithin(90) },
      { userId, sessionId: requestId, requestId, role: "assistant", content: "已根据馆藏与学科分类整理推荐清单。", citations: [{ title: resourceRows[index % resourceRows.length].title }], createdAt: dateWithin(90), updatedAt: dateWithin(90) }
    );
    securityEvents.push({
      userId,
      eventType: "campus_demo_login",
      outcome: index % 25 === 0 ? "failed" : "success",
      riskLevel: index % 25 === 0 ? "medium" : "low",
      reasonCodes: index % 25 === 0 ? ["invalid_password"] : ["normal_login"],
      ipHash: `demo-ip-${String(index).padStart(56, "0")}`.slice(0, 64),
      userAgentSummary: "Campus portal browser",
      requestId,
      metadata: { localDemo: true },
      createdAt: dateWithin(120)
    });
    if (index < 6_000) {
      llmCalls.push({
        userId,
        sessionId: requestId,
        feature: "qa",
        mode: index % 3 === 0 ? "deep" : "quick",
        subject: SUBJECTS[index % SUBJECTS.length],
        question: "[redacted-local-demo]",
        status: index % 20 === 0 ? "failed" : "success",
        failReason: index % 20 === 0 ? "本地演示上游超时" : null,
        latencyMs: 650 + (index % 2_400),
        firstTokenMs: 180 + (index % 600),
        answerChars: 600 + (index % 1_800),
        knowledgeHits: 3 + (index % 8),
        webHits: index % 4,
        toolsUsed: "library_search",
        modelName: index % 2 === 0 ? "deepseek-chat" : "glm-4-flash",
        promptVersion: "campus-demo-v1",
        finishReason: index % 20 === 0 ? "error" : "stop",
        errorCategory: index % 20 === 0 ? "timeout" : null,
        inputTokens: 420 + (index % 300),
        outputTokens: 380 + (index % 500),
        usageSource: "measured",
        estimatedCostMicros: 1_200 + (index % 900),
        pricingSnapshot: { localDemo: true },
        createdAt: dateWithin(120)
      });
    }
  });

  await insertChunked(resourceFavorites, favorites);
  await insertChunked(browseRecords, browsing);
  await insertChunked(notifications, notices);
  await insertChunked(llmDailyQuota, quotas);
  await insertChunked(chatMessages, chats);
  await insertChunked(llmCallLogs, llmCalls);
  await insertChunked(authSecurityEvents, securityEvents);

  const reviews: typeof userReviews.$inferInsert[] = [];
  const publications: typeof userPublications.$inferInsert[] = [];
  const feedbackRows: typeof feedbacks.$inferInsert[] = [];
  const registrationRows: typeof registrations.$inferInsert[] = [];
  const journalReviewRows: typeof journalReviews.$inferInsert[] = [];
  const reportRows: typeof resourceReports.$inferInsert[] = [];
  const applicationRows: typeof expertApplications.$inferInsert[] = [];
  const auditRows: typeof auditLogs.$inferInsert[] = [];

  for (let index = 0; index < 5_000; index += 1) {
    const user = campusUsers[index % campusUsers.length];
    const userId = Number(user.id);
    if (index < 1_000) reviews.push({ userId, userName: user.name, rating: 3 + (index % 3), content: `${MARKER}资源检索和学科导航对课程学习与论文选题很有帮助。`, likes: index % 87, isFeatured: index < 24, status: "published", createdAt: dateWithin(180) });
    if (index < 2_500) publications.push({ userId, title: `${MARKER}${SUBJECTS[index % SUBJECTS.length]}研究成果 ${index + 1}`, publicationType: index % 3 === 0 ? "期刊论文" : index % 3 === 1 ? "会议论文" : "研究报告", subject: SUBJECTS[index % SUBJECTS.length], authors: `${user.name} 等`, journal: `${SUBJECTS[index % SUBJECTS.length]}研究`, publicationYear: 2022 + (index % 5), doi: `10.9999/demo.${index + 1}`, url: `https://demo.local/publication/${index + 1}`, description: `${MARKER}用于成果审核与个人中心展示。`, status: index % 4 === 0 ? "approved" : index % 4 === 1 ? "rejected" : "pending", submittedAt: dateWithin(365) });
    if (index < 1_000) feedbackRows.push({ userId, feedbackType: ["suggestion", "bug", "complaint", "praise"][index % 4] as "suggestion" | "bug" | "complaint" | "praise", title: `${MARKER}平台使用反馈 ${index + 1}`, content: `${MARKER}希望继续丰富学科资源并优化移动端使用体验。`, adminReply: index % 3 === 0 ? "已记录并纳入迭代计划。" : null, status: index % 4 === 0 ? "resolved" : "pending", createdAt: dateWithin(180) });
    if (index < 3_000) {
      const event = eventRows[index % eventRows.length];
      registrationRows.push({ eventId: Number(event.id), userId, userName: user.name, userEmail: user.email, status: index % 5 === 0 ? "approved" : "pending", note: `${MARKER}校内师生报名。`, createdAt: dateWithin(180) });
    }
    if (index < 700) {
      const journal = journalRows[index % journalRows.length];
      journalReviewRows.push({ databaseId: Number(journal.id), journalName: journal.name, userId, userName: user.name, reviewCycle: `${1 + (index % 8)}个月`, acceptanceExperience: `${MARKER}审稿意见专业，流程清晰。`, pitfalls: "投稿前需仔细核对格式与数据可用性说明。", rating: 3 + (index % 3), status: index % 4 === 0 ? "approved" : "pending", adminNotes: `${MARKER}审核夹具`, createdAt: dateWithin(365) });
    }
    if (index < 500) {
      const resource = resourceRows[index % resourceRows.length];
      reportRows.push({ resourceId: Number(resource.id), reporterId: userId, reason: "元数据需要核对", description: `${MARKER}作者或出版年份可能需要更新。`, adminReply: index % 3 === 0 ? "已交由学科馆员核验。" : null, status: index % 3 === 0 ? "processing" : "pending", createdAt: dateWithin(120) });
    }
    if (index < 400) applicationRows.push({ userId, name: user.name, title: index % 2 === 0 ? "副教授" : "讲师", institution: "示范大学", subject: SUBJECTS[index % SUBJECTS.length], bio: `${MARKER}申请成为平台认证专家。`, researchAreas: [RESEARCH_FIELDS[index % RESEARCH_FIELDS.length]], email: user.email, phone: `188${String(index + 1).padStart(8, "0")}`, publications: [{ title: "代表性研究成果", year: 2025 }], degrees: [{ degree: "博士", school: "示范大学" }], adminNotes: `${MARKER}待审核材料`, status: index % 4 === 0 ? "reviewing" : "pending", createdAt: dateWithin(240) });
    auditRows.push({ actorId: userId, actorRole: "user", action: `campus.demo.${index % 2 === 0 ? "resource.view" : "profile.update"}`, targetType: index % 2 === 0 ? "resource" : "profile", targetId: String(index + 1), beforeValue: { localDemo: true }, afterValue: { localDemo: true, completed: true }, ipHash: `demo-audit-${String(index).padStart(53, "0")}`.slice(0, 64), requestId: `campus-audit-${index + 1}`, outcome: "success", reason: MARKER, createdAt: dateWithin(180) });
  }
  await insertChunked(userReviews, reviews);
  await insertChunked(userPublications, publications);
  await insertChunked(feedbacks, feedbackRows);
  await insertChunked(registrations, registrationRows);
  await insertChunked(journalReviews, journalReviewRows);
  await insertChunked(resourceReports, reportRows);
  await insertChunked(expertApplications, applicationRows);
  await insertChunked(auditLogs, auditRows);

  const demoReviews = await db.select({ id: userReviews.id }).from(userReviews).where(like(userReviews.content, `${MARKER}%`)).orderBy(asc(userReviews.id));
  const likes: typeof reviewLikes.$inferInsert[] = [];
  for (let index = 0; index < 5_000; index += 1) {
    likes.push({ reviewId: Number(demoReviews[index % demoReviews.length].id), userId: Number(campusUsers[index].id), createdAt: dateWithin(180) });
  }
  await insertChunked(reviewLikes, likes);

  return {
    favorites: favorites.length,
    browsing: browsing.length,
    notifications: notices.length,
    chats: chats.length,
    llmCalls: llmCalls.length,
    reviews: reviews.length,
    publications: publications.length,
    feedbacks: feedbackRows.length,
    registrations: registrationRows.length,
    journalReviews: journalReviewRows.length,
    resourceReports: reportRows.length,
    expertApplications: applicationRows.length,
    auditLogs: auditRows.length
  };
}

async function seedKnowledgeBase() {
  const documents: typeof knowledgeDocuments.$inferInsert[] = [];
  for (let index = 0; index < 500; index += 1) {
    documents.push({
      title: `${MARKER}${SUBJECTS[index % SUBJECTS.length]}课程与研究指南 ${index + 1}`,
      subject: SUBJECTS[index % SUBJECTS.length],
      sourceType: index % 2 === 0 ? "library" : "manual",
      sourceUrl: `https://demo.local/knowledge/${index + 1}`,
      license: "仅限本地演示",
      ingestStatus: "ready",
      checksum: `demo${String(index + 1).padStart(60, "0")}`.slice(0, 64),
      createdAt: dateWithin(365)
    });
  }
  await insertChunked(knowledgeDocuments, documents);
  const inserted = await db.select({ id: knowledgeDocuments.id, title: knowledgeDocuments.title, subject: knowledgeDocuments.subject })
    .from(knowledgeDocuments).where(like(knowledgeDocuments.title, `${MARKER}%`)).orderBy(asc(knowledgeDocuments.id));
  const chunks: typeof knowledgeChunks.$inferInsert[] = [];
  inserted.forEach((document) => {
    for (let index = 0; index < 10; index += 1) {
      chunks.push({
        documentId: Number(document.id),
        chunkIndex: index,
        content: `${document.title}第 ${index + 1} 节，包含${document.subject}方向的检索词、代表性资源、研究方法和引用规范。`,
        embedding: Array.from({ length: 8 }, (_, dimension) => Number((((Number(document.id) + index + dimension) % 17) / 17).toFixed(6))),
        embeddingModel: "local-demo-embedding",
        tokenCount: 180 + index * 12,
        metadata: { localDemo: true, section: index + 1 },
        createdAt: dateWithin(365)
      });
    }
  });
  await insertChunked(knowledgeChunks, chunks);
  return { documents: documents.length, chunks: chunks.length };
}

async function main() {
  assertLocalOnly();
  await cleanPreviousCampusDemo();
  const campusUsers = await seedCampusUsers();
  const activity = await seedCampusActivity(campusUsers);
  const knowledge = await seedKnowledgeBase();
  console.log(JSON.stringify({ ok: true, campusUsers: campusUsers.length, ...activity, ...knowledge }, null, 2));
  await pool.end();
}

main().catch(async (error) => {
  console.error(error);
  await pool.end();
  process.exit(1);
});
