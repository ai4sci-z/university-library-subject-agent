import { and, count, eq, inArray, like } from "drizzle-orm";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { db, pool } from "../src/db/client.js";
import { localUsers as localUsersTable, notifications, registrations as registrationsTable, resources as resourcesTable } from "../src/db/schema.js";
import { createTRPCClient, httpBatchLink, TRPCClientError } from "@trpc/client";
import type { AppRouter } from "../src/api/root.js";
import { cleanupWorkflowData } from "./cleanup-test-data.js";

const endpoint = process.env.API_URL ?? "http://127.0.0.1:8787/trpc";
const LOCAL_TEST_ACCOUNT_PASSWORD = "121212";

function createClient(token?: string) {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: endpoint,
        headers: token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : undefined
      })
    ]
  });
}

function isConflict(error: unknown) {
  return error instanceof TRPCClientError && error.data?.code === "CONFLICT";
}

const passed: string[] = [];
function step(label: string) {
  passed.push(label);
  console.log(`✓ ${label}`);
}

async function main() {
  const marker = `wf-${Date.now()}`;
  const publicClient = createClient();
  let memberId: number | undefined;
  let adminId: number | undefined;
  let browseResourceId: number | undefined;
  let notificationBaselineIds: number[] = [];

  try {
    const adminLogin = await publicClient.localAuth.login.mutate({ username: "admin", password: LOCAL_TEST_ACCOUNT_PASSWORD, expectedRole: "admin" });
    const admin = createClient(adminLogin.token);
    adminId = adminLogin.user.id;
    const memberLogin = await publicClient.localAuth.login.mutate({ username: "user", password: LOCAL_TEST_ACCOUNT_PASSWORD, expectedRole: "user" });
    const member = createClient(memberLogin.token);
    memberId = memberLogin.user.id;
    notificationBaselineIds = (await db.select({ id: notifications.id }).from(notifications)
      .where(inArray(notifications.userId, [adminId, memberId]))).map((row) => Number(row.id));
    step("管理员与普通用户真实登录");

  // 1. 注册 → 专家入驻申请 → 管理员审批 → 角色同步
  const applicantName = `工作流验证专家 ${marker}`;
  const workflowApplicantPassword = `${LOCAL_TEST_ACCOUNT_PASSWORD}-${marker.slice(-8)}`;
  const registration = await publicClient.localAuth.register.mutate({
    username: `${marker}-applicant`,
    displayName: applicantName,
    password: workflowApplicantPassword,
    email: `${marker}@workflow.test`,
    identity: "teacher",
    phone: "13800001234",
    registrationRole: "expert",
    expertApplication: {
      title: "副教授",
      institution: "工作流验证大学",
      subject: "交叉学科",
      researchAreas: ["流程验证"]
    }
  });
  if (registration.registrationRole !== "expert") throw new Error("专家注册没有冻结申请类型");
  const createdAccount = (await admin.localAuth.listUsers.query({ keyword: `${marker}-applicant`, page: 1, pageSize: 10 })).items.find((item) => item.username === `${marker}-applicant`);
  if (!createdAccount) throw new Error("专家注册账号没有进入用户管理");
  await admin.localAuth.adminVerifyEmail.mutate({ userId: Number(createdAccount.userId) });
  step("专家账号注册并完成邮箱核验");
  const application = (await admin.expertApplications.list.query()).items.find((item) => item.userId === Number(createdAccount.userId));
  if (!application) throw new Error("专家注册没有生成待审申请");
  const applications = await admin.expertApplications.list.query();
  if (!applications.items.some((item) => item.id === application.id && item.status === "pending")) {
    throw new Error("管理员待审列表没有出现新的入驻申请");
  }
  await admin.expertApplications.approve.mutate({ id: application.id, adminNotes: "自动化链路验证通过" });
  const applicantRelogin = await publicClient.localAuth.login.mutate({ username: `${marker}-applicant`, password: workflowApplicantPassword, expectedRole: "expert" });
  if (applicantRelogin.user.role !== "expert") throw new Error("审批通过后账号角色没有同步为 expert");
  const applicant = createClient(applicantRelogin.token);
  step("专家入驻申请提交、管理员审批与角色同步");

  const expertsPage = await publicClient.experts.list.query({ subject: "交叉学科", keyword: applicantName, page: 1, pageSize: 10 });
  const expertProfile = expertsPage.items.find((item) => item.name === applicantName);
  if (!expertProfile) throw new Error("审批通过后公开专家列表没有出现新专家档案");
  step("公开专家列表出现新专家档案");

  // 2. 用户咨询 → 专家工作台 → 专家回复 → 用户可见
  const question = `请问如何验证跨表流程？${marker}`;
  await member.experts.consult.mutate({ id: expertProfile.id, topic: "研究方向指导", question });
  const assigned = await applicant.consultations.listAssigned.query();
  const incoming = assigned.items.find((item) => item.content === question);
  if (!incoming) throw new Error("专家工作台没有收到分配给本人的咨询");
  if (incoming.sessionId !== `expert-${expertProfile.id}-user-${memberId}`) {
    throw new Error("咨询会话 ID 不符合 expert-专家-user-用户 约定");
  }
  const replyContent = `建议按结构化用例逐项核验。${marker}`;
  // 专家端页面回复时不传 userId，这里保持一致，验证后端能从会话 ID 关联到咨询用户
  await applicant.consultations.reply.mutate({ sessionId: incoming.sessionId, content: replyContent });
  const memberThreads = await member.consultations.listMine.query();
  if (!memberThreads.items.some((item) => item.content === replyContent)) {
    throw new Error("用户在我的咨询里看不到专家回复");
  }
  step("专家咨询提交、归属校验、回复与用户可见");

  // 3. 活动报名 → 重复报名拦截 → 管理员审核（先清理本测试历史遗留的报名，保持测试米可重复）
  await db.delete(registrationsTable).where(and(eq(registrationsTable.userId, Number(memberId)), like(registrationsTable.note, "链路验证报名%")));
  const eventsPage = await publicClient.events.list.query({ page: 1, pageSize: 50 });
  let enrolledEventId: number | undefined;
  let registrationId: number | undefined;
  for (const event of eventsPage.items) {
    if (!event.isUpcoming || (event.capacity > 0 && event.registrationCount >= event.capacity)) continue;
    try {
      const enrollment = await member.registrations.enroll.mutate({ id: event.id, note: `链路验证报名 ${marker}` });
      enrolledEventId = event.id;
      registrationId = enrollment.id;
      break;
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
  }
  if (!enrolledEventId || !registrationId) throw new Error("没有找到可报名的活动来验证报名链路");
  try {
    await member.registrations.enroll.mutate({ id: enrolledEventId });
    throw new Error("重复报名没有被拦截");
  } catch (error) {
    if (!isConflict(error)) throw error;
  }
  const pendingRegistration = (await admin.registrations.list.query()).items.find((item) => item.id === registrationId);
  if (!pendingRegistration) throw new Error("报名审核记录不存在");
  await admin.registrations.approve.mutate({ id: registrationId, submissionVersion: pendingRegistration.submissionVersion });
  const mine = await member.registrations.listMine.query();
  if (!mine.items.some((item) => item.id === registrationId && item.status === "approved")) {
    throw new Error("管理员审核通过后用户报名状态没有更新");
  }
  step("活动报名、重复拦截与管理员审核");

  // 4. 反馈 → 管理员回复
  const feedback = await member.feedback.submit.mutate({ feedbackType: "suggestion", title: `链路验证反馈 ${marker}`, content: "请确认反馈处理闭环。" });
  await admin.feedback.reply.mutate({ id: feedback.id, adminReply: `已确认。${marker}` });
  const myFeedback = await member.feedback.listMine.query();
  if (!myFeedback.items.some((item) => item.id === feedback.id && item.status === "resolved" && item.adminReply?.includes(marker))) {
    throw new Error("反馈回复后用户侧状态或回复内容缺失");
  }
  step("在线反馈提交与管理员回复闭环");

  // 5. 资源举报 → 管理员处理
  const resources = await publicClient.resources.list.query({ page: 1, pageSize: 1 });
  const reportTarget = resources.items[0];
  if (!reportTarget) throw new Error("公开资源列表为空，无法验证举报链路");
  const report = await member.reports.submit.mutate({ resourceId: reportTarget.id, reason: "链接失效", description: `链路验证举报 ${marker}` });
  await admin.reports.resolve.mutate({ id: report.id, adminReply: "已核查并处理" });
  const reportList = await admin.reports.list.query({ page: 1, pageSize: 100 });
  if (!reportList.items.some((item) => item.id === report.id && item.status === "resolved")) {
    throw new Error("资源举报处理后状态没有更新");
  }
  step("资源举报提交与管理员处理闭环");

  // 6. 期刊评价 → 审核 → 公开可见
  const journalName = `工作流验证期刊 ${marker}`;
  const review = await member.journalReviews.submit.mutate({
    journalName,
    reviewCycle: "约3个月",
    acceptanceExperience: "结构化实验与真实数据是录用关键，审稿意见回复要逐条对应。",
    pitfalls: "避免选题与期刊范围不符。",
    rating: 5
  });
  await admin.journalReviews.approve.mutate({ id: review.id, adminNotes: "验证通过" });
  const published = await publicClient.journalReviews.published.query({ journalName });
  if (!published.items.some((item) => item.id === review.id)) {
    throw new Error("期刊评价审核通过后公开接口不可见");
  }
  step("期刊评价提交、审核与公开可见");

  // 学术成果 → 管理员审核 → 公开学科资源，纳入后端专项工作流覆盖。
  const publicationTitle = `工作流验证学术成果 ${marker}`;
  const publication = await member.publications.submit.mutate({
    title: publicationTitle,
    publicationType: "论文",
    subject: "哲学",
    authors: `工作流验证用户、共同作者 ${marker}`,
    journal: `工作流验证辑刊 ${marker}`,
    publicationYear: 2026,
    doi: `10.5555/${marker}`,
    url: `https://repository.example.edu/works/${marker}`,
    description: `这是 workflow-test 使用的学术成果夹具，用于验证用户提交、管理员审核与公开资源落点。${marker}`
  });
  const publicationApproval = await admin.publications.approve.mutate({ id: publication.id, expectedStatus: "pending" });
  if (!publicationApproval.resourceId) throw new Error("学术成果审核没有返回公开资源落点");
  const publicationResources = await publicClient.resources.list.query({ keyword: publicationTitle, type: "paper", page: 1, pageSize: 10 });
  if (!publicationResources.items.some((item) => item.id === publicationApproval.resourceId && item.status === "published")) {
    throw new Error("学术成果审核通过后公开资源不可见");
  }
  step("学术成果提交、审核与公开资源可见");

  // 8. 平台使用评价 → 审核 → 精选 → 首页公开可见
  const platformReview = await member.reviews.submit.mutate({ rating: 5, content: `平台使用评价 ${marker}` });
  await admin.reviews.approve.mutate({ id: platformReview.id });
  await admin.reviews.feature.mutate({ id: platformReview.id, featured: true });
  const featuredReviews = await publicClient.reviews.featured.query();
  if (!featuredReviews.items.some((item) => item.id === platformReview.id)) {
    throw new Error("平台评价精选后首页公开接口不可见");
  }
  step("平台使用评价提交、审核、精选与公开可见");

  const likeResult = await member.reviews.like.mutate({ id: platformReview.id });
  if (likeResult.likes < 1) throw new Error("点赞后计数没有增加");
  try {
    await member.reviews.like.mutate({ id: platformReview.id });
    throw new Error("重复点赞没有被拦截");
  } catch (error) {
    if (!isConflict(error)) throw error;
  }
  await admin.reviews.remove.mutate({ id: platformReview.id });
  const featuredAfterCleanup = await publicClient.reviews.featured.query();
  if (featuredAfterCleanup.items.some((item) => item.id === platformReview.id)) {
    throw new Error("测试评价没有被清理，首页会展示无意义内容");
  }
  step("评价点赞、重复拦截与测试数据自动清理");

  // 9. 站内通知：业务事件生成通知，未读可标记已读
  const memberNotifications = await member.notifications.listMine.query();
  for (const title of ["专家已回复你的咨询", "活动报名已通过", "反馈已回复"]) {
    if (!memberNotifications.items.some((item) => item.title === title)) {
      throw new Error(`用户没有收到「${title}」站内通知`);
    }
  }
  const expertNotifications = await applicant.notifications.listMine.query();
  for (const title of ["专家入驻申请已通过", "收到新的咨询"]) {
    if (!expertNotifications.items.some((item) => item.title === title)) {
      throw new Error(`专家没有收到「${title}」站内通知`);
    }
  }
  const firstUnread = memberNotifications.items.find((item) => !item.read);
  if (!firstUnread) throw new Error("用户通知中没有未读项，无法验证标记已读");
  await member.notifications.markRead.mutate({ id: firstUnread.id });
  const afterRead = await member.notifications.listMine.query();
  if (!afterRead.items.find((item) => item.id === firstUnread.id)?.read) {
    throw new Error("标记已读没有生效");
  }
  step("业务事件生成站内通知并可标记已读");

  // 10. 个人中心数据链路：收藏写库可查可取消，浏览记录写库可查
  const [firstResource] = (await publicClient.resources.list.query({ page: 1, pageSize: 1 })).items;
  if (!firstResource) throw new Error("公开资源列表为空，无法验证个人中心链路");
  browseResourceId = firstResource.id;
  await member.favorites.add.mutate({ id: firstResource.id });
  const favoritesAfterAdd = await member.favorites.listMine.query();
  if (!favoritesAfterAdd.items.some((item) => item.resourceId === firstResource.id)) {
    throw new Error("收藏后个人中心查询不到收藏记录");
  }
  await member.favorites.remove.mutate({ id: firstResource.id });
  const favoritesAfterRemove = await member.favorites.listMine.query();
  if (favoritesAfterRemove.items.some((item) => item.resourceId === firstResource.id)) {
    throw new Error("取消收藏没有生效");
  }
  step("资源收藏入库、个人中心可见、可取消");

  await member.browse.record.mutate({ module: "学科资源", itemId: `db-resource-${firstResource.id}`, title: firstResource.title, subject: firstResource.subject });
  await member.browse.record.mutate({ module: "学科资源", itemId: `db-resource-${firstResource.id}`, title: firstResource.title, subject: firstResource.subject });
  const browseMine = await member.browse.listMine.query();
  const browseHits = browseMine.items.filter((item) => item.itemId === `db-resource-${firstResource.id}`);
  if (browseHits.length !== 1) {
    throw new Error(`浏览记录应去重保留一条，实际 ${browseHits.length} 条`);
  }
  step("浏览记录入库、去重刷新、个人中心可见");

  // 11. 管理端数据概览计数 = 数据库真值（仪表盘不许显示假数字）
  const summary = await admin.analytics.summary.query();
  const [truthUsers, truthResources, truthPending] = await Promise.all([
    db.select({ value: count() }).from(localUsersTable),
    db.select({ value: count() }).from(resourcesTable),
    db.select({ value: count() }).from(resourcesTable).where(eq(resourcesTable.status, "pending"))
  ]);
  if (summary.users !== Number(truthUsers[0].value)) throw new Error(`概览用户数 ${summary.users} ≠ 库内 ${truthUsers[0].value}`);
  if (summary.resources !== Number(truthResources[0].value)) throw new Error(`概览资源数 ${summary.resources} ≠ 库内 ${truthResources[0].value}`);
  if (summary.pendingResources !== Number(truthPending[0].value)) throw new Error(`概览待审资源 ${summary.pendingResources} ≠ 库内 ${truthPending[0].value}`);
  step("数据概览计数与数据库真值一致");

    return { ok: true, marker, checks: passed.length };
  } finally {
    const notificationUserIds = [adminId, memberId].filter((id): id is number => typeof id === "number");
    const notificationIds = notificationUserIds.length
      ? (await db.select({ id: notifications.id }).from(notifications)
        .where(inArray(notifications.userId, notificationUserIds)))
        .map((row) => Number(row.id)).filter((id) => !notificationBaselineIds.includes(id))
      : [];
    await cleanupWorkflowData(marker, {
      userIds: memberId ? [memberId] : [],
      browseResourceIds: browseResourceId ? [browseResourceId] : [],
      notificationIds,
      removeAccounts: true
    });
  }
}

const isDirectExecution = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().then((result) => {
    console.log(JSON.stringify(result, null, 2));
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  }).finally(async () => {
    await pool.end();
  });
}
