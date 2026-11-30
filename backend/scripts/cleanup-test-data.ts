import { and, eq, inArray, like, or } from "drizzle-orm";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { db, pool } from "../src/db/client.js";
import {
  auditLogs, authSecurityEvents, authVerificationTokens, browseRecords, chatMessages,
  expertApplications, experts, feedbacks, journalReviews, llmCallLogs, llmDailyQuota,
  localUsers, notifications, registrations, resourceFavorites, resourceReports, resources,
  reviewLikes, userProfiles, userPublications, userResourceAnnotations, userReviews, users
} from "../src/db/schema.js";

// 正式上线前的测试痕迹清理：删掉开发期的演示账号与它们产生的记录。
// 只删账号相关数据，**不会**删除期刊、专家、活动、资源等内容数据。
// 用法：npm run cleanup:test-data          （先看要删什么，不动数据）
//       CONFIRM=yes npm run cleanup:test-data   （确认执行）

const DEMO_USERNAMES = ["admin", "expert", "user"];        // 种子数据里的演示账号
const TEST_PREFIXES = ["121212", "e2e", "wf-"];            // 负责人、E2E 与 workflow-test 账号

type WorkflowCleanupOptions = {
  userIds?: number[];
  browseResourceIds?: number[];
  notificationIds?: number[];
  removeAccounts?: boolean;
};

function uniqueIds(values: Array<number | null | undefined>) {
  return [...new Set(values.filter((value): value is number => Number.isInteger(value)))];
}

function opaqueAuditTarget(value: string) {
  return `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
}

type MarkerResidue = {
  chatMessages: number;
  reports: number;
  registrations: number;
  publications: number;
  expertApplications: number;
  journalReviews: number;
  feedbacks: number;
  userReviews: number;
  resources: number;
  experts: number;
  localAccounts: number;
  users: number;
  notifications: number;
  auditLogs: number;
  authSecurityEvents: number;
  authVerificationTokens: number;
  userProfiles: number;
};

/** 清理一次 workflow-test 产生的 marker 数据；不关闭共享数据库连接。 */
export async function cleanupWorkflowData(marker: string, options: WorkflowCleanupOptions = {}) {
  const markerPattern = `%${marker}%`;
  const workflowAccounts = await db.select({ localId: localUsers.id, userId: localUsers.userId })
    .from(localUsers).where(like(localUsers.username, `${marker}%`));
  const accountLocalIds = uniqueIds(workflowAccounts.map((row) => row.localId));
  const workflowUserIds = uniqueIds(workflowAccounts.map((row) => row.userId));

  const [consultationRows, publicationRows, titledResources, reviewRows, feedbackRows, reportRows, journalRows, registrationRows, applicationRows] = await Promise.all([
    db.select({ id: chatMessages.id, sessionId: chatMessages.sessionId }).from(chatMessages)
      .where(like(chatMessages.content, markerPattern)),
    db.select({ id: userPublications.id, userId: userPublications.userId, publishedResourceId: userPublications.publishedResourceId })
      .from(userPublications).where(or(
        like(userPublications.title, markerPattern), like(userPublications.authors, markerPattern),
        like(userPublications.journal, markerPattern), like(userPublications.doi, markerPattern),
        like(userPublications.url, markerPattern), like(userPublications.description, markerPattern),
        like(userPublications.adminNotes, markerPattern)
      )),
    db.select({ id: resources.id }).from(resources).where(or(
      like(resources.title, markerPattern), like(resources.description, markerPattern),
      like(resources.url, markerPattern), like(resources.doi, markerPattern), like(resources.sourceName, markerPattern)
    )),
    db.select({ id: userReviews.id }).from(userReviews).where(like(userReviews.content, markerPattern)),
    db.select({ id: feedbacks.id }).from(feedbacks).where(or(
      like(feedbacks.title, markerPattern), like(feedbacks.content, markerPattern), like(feedbacks.adminReply, markerPattern)
    )),
    db.select({ id: resourceReports.id }).from(resourceReports).where(or(
      like(resourceReports.reason, markerPattern), like(resourceReports.description, markerPattern), like(resourceReports.adminReply, markerPattern)
    )),
    db.select({ id: journalReviews.id }).from(journalReviews).where(or(
      like(journalReviews.journalName, markerPattern), like(journalReviews.userName, markerPattern),
      like(journalReviews.reviewCycle, markerPattern), like(journalReviews.acceptanceExperience, markerPattern),
      like(journalReviews.pitfalls, markerPattern), like(journalReviews.adminNotes, markerPattern)
    )),
    db.select({ id: registrations.id }).from(registrations).where(or(
      like(registrations.userName, markerPattern), like(registrations.userEmail, markerPattern),
      like(registrations.note, markerPattern), like(registrations.reviewNote, markerPattern)
    )),
    db.select({ id: expertApplications.id }).from(expertApplications).where(or(
      like(expertApplications.name, markerPattern), like(expertApplications.title, markerPattern),
      like(expertApplications.institution, markerPattern), like(expertApplications.subject, markerPattern),
      like(expertApplications.bio, markerPattern), like(expertApplications.email, markerPattern),
      like(expertApplications.phone, markerPattern), like(expertApplications.adminNotes, markerPattern)
    ))
  ]);

  const accountUserIds = workflowUserIds;
  const consultationIds = uniqueIds(consultationRows.map((row) => row.id));
  const consultationAuditTargets = [...new Set(consultationRows.map((row) => opaqueAuditTarget(row.sessionId)))];
  const publicationIds = uniqueIds(publicationRows.map((row) => row.id));
  const reviewIds = uniqueIds(reviewRows.map((row) => row.id));
  const feedbackIds = uniqueIds(feedbackRows.map((row) => row.id));
  const reportIds = uniqueIds(reportRows.map((row) => row.id));
  const journalIds = uniqueIds(journalRows.map((row) => row.id));
  const registrationIds = uniqueIds(registrationRows.map((row) => row.id));
  const applicationIds = uniqueIds(applicationRows.map((row) => row.id));
  const resourceIds = uniqueIds([
    ...titledResources.map((row) => row.id),
    ...publicationRows.map((row) => row.publishedResourceId)
  ]);
  if (reviewIds.length || accountUserIds.length) {
    await db.delete(reviewLikes).where(or(
      ...(reviewIds.length ? [inArray(reviewLikes.reviewId, reviewIds)] : []),
      ...(accountUserIds.length ? [inArray(reviewLikes.userId, accountUserIds)] : [])
    ));
  }
  if (resourceIds.length || accountUserIds.length) {
    await db.delete(userResourceAnnotations).where(or(
      ...(resourceIds.length ? [inArray(userResourceAnnotations.resourceId, resourceIds)] : []),
      ...(accountUserIds.length ? [inArray(userResourceAnnotations.userId, accountUserIds)] : [])
    ));
    await db.delete(resourceFavorites).where(or(
      ...(resourceIds.length ? [inArray(resourceFavorites.resourceId, resourceIds)] : []),
      ...(accountUserIds.length ? [inArray(resourceFavorites.userId, accountUserIds)] : [])
    ));
  }
  if (reportIds.length || accountUserIds.length || resourceIds.length) {
    await db.delete(resourceReports).where(or(
      ...(reportIds.length ? [inArray(resourceReports.id, reportIds)] : []),
      ...(accountUserIds.length ? [inArray(resourceReports.reporterId, accountUserIds)] : []),
      ...(resourceIds.length ? [inArray(resourceReports.resourceId, resourceIds)] : [])
    ));
  }
  const browseOwnerIds = uniqueIds([...workflowUserIds, ...(options.userIds ?? [])]);
  const browseConditions = [
    ...(options.browseResourceIds ?? []).flatMap((id) => browseOwnerIds.map((userId) => and(
      eq(browseRecords.itemId, `db-resource-${id}`), eq(browseRecords.userId, userId)
    ))),
    ...(accountUserIds.length ? [inArray(browseRecords.userId, accountUserIds)] : [])
  ];
  if (browseConditions.length) await db.delete(browseRecords).where(or(...browseConditions));
  if (registrationIds.length || accountUserIds.length) {
    await db.delete(registrations).where(or(
      ...(registrationIds.length ? [inArray(registrations.id, registrationIds)] : []),
      ...(accountUserIds.length ? [inArray(registrations.userId, accountUserIds)] : [])
    ));
  }
  if (applicationIds.length || accountUserIds.length) {
    await db.delete(expertApplications).where(or(
      ...(applicationIds.length ? [inArray(expertApplications.id, applicationIds)] : []),
      ...(accountUserIds.length ? [inArray(expertApplications.userId, accountUserIds)] : [])
    ));
  }
  if (feedbackIds.length || accountUserIds.length) {
    await db.delete(feedbacks).where(or(
      ...(feedbackIds.length ? [inArray(feedbacks.id, feedbackIds)] : []),
      ...(accountUserIds.length ? [inArray(feedbacks.userId, accountUserIds)] : [])
    ));
  }
  if (journalIds.length || accountUserIds.length) {
    await db.delete(journalReviews).where(or(
      ...(journalIds.length ? [inArray(journalReviews.id, journalIds)] : []),
      ...(accountUserIds.length ? [inArray(journalReviews.userId, accountUserIds)] : [])
    ));
  }
  if (reviewIds.length || accountUserIds.length) {
    await db.delete(userReviews).where(or(
      ...(reviewIds.length ? [inArray(userReviews.id, reviewIds)] : []),
      ...(accountUserIds.length ? [inArray(userReviews.userId, accountUserIds)] : [])
    ));
  }
  if (publicationIds.length || accountUserIds.length) {
    await db.delete(userPublications).where(or(
      ...(publicationIds.length ? [inArray(userPublications.id, publicationIds)] : []),
      ...(accountUserIds.length ? [inArray(userPublications.userId, accountUserIds)] : [])
    ));
  }
  if (resourceIds.length) await db.delete(resources).where(inArray(resources.id, resourceIds));

  if (accountUserIds.length) {
    await db.delete(chatMessages).where(or(like(chatMessages.content, markerPattern), inArray(chatMessages.userId, accountUserIds)));
    await db.delete(llmCallLogs).where(inArray(llmCallLogs.userId, accountUserIds));
    await db.delete(notifications).where(or(
      inArray(notifications.userId, accountUserIds),
      ...(options.notificationIds?.length ? [inArray(notifications.id, options.notificationIds)] : []),
      like(notifications.title, markerPattern), like(notifications.content, markerPattern)
    ));
    await db.delete(userProfiles).where(inArray(userProfiles.userId, accountUserIds));
    await db.delete(authVerificationTokens).where(inArray(authVerificationTokens.userId, accountUserIds));
    await db.delete(authSecurityEvents).where(inArray(authSecurityEvents.userId, accountUserIds));
    await db.delete(llmDailyQuota).where(inArray(llmDailyQuota.userId, accountUserIds));
    await db.delete(experts).where(inArray(experts.userId, accountUserIds));
  } else {
    await db.delete(chatMessages).where(like(chatMessages.content, markerPattern));
    await db.delete(notifications).where(or(
      ...(options.notificationIds?.length ? [inArray(notifications.id, options.notificationIds)] : []),
      like(notifications.title, markerPattern), like(notifications.content, markerPattern)
    ));
  }

  const auditConditions = [
    ...(publicationIds.length ? [and(eq(auditLogs.targetType, "user_publication"), inArray(auditLogs.targetId, publicationIds.map(String)))] : []),
    ...(reviewIds.length ? [and(eq(auditLogs.targetType, "user_review"), inArray(auditLogs.targetId, reviewIds.map(String)))] : []),
    ...(feedbackIds.length ? [and(eq(auditLogs.targetType, "feedback"), inArray(auditLogs.targetId, feedbackIds.map(String)))] : []),
    ...(reportIds.length ? [and(eq(auditLogs.targetType, "resource_report"), inArray(auditLogs.targetId, reportIds.map(String)))] : []),
    ...(journalIds.length ? [and(eq(auditLogs.targetType, "journal_review"), inArray(auditLogs.targetId, journalIds.map(String)))] : []),
    ...(registrationIds.length ? [and(eq(auditLogs.targetType, "registration"), inArray(auditLogs.targetId, registrationIds.map(String)))] : []),
    ...(applicationIds.length ? [and(eq(auditLogs.targetType, "expert_application"), inArray(auditLogs.targetId, applicationIds.map(String)))] : []),
    ...(resourceIds.length ? [and(eq(auditLogs.targetType, "resource"), inArray(auditLogs.targetId, resourceIds.map(String)))] : []),
    ...(consultationAuditTargets.length ? [and(
      eq(auditLogs.targetType, "consultation"), inArray(auditLogs.targetId, consultationAuditTargets)
    )] : []),
    ...(accountUserIds.length ? [inArray(auditLogs.actorId, accountUserIds)] : []),
    like(auditLogs.requestId, markerPattern)
  ];
  if (auditConditions.length) await db.delete(auditLogs).where(or(...auditConditions));

  if (options.removeAccounts && accountLocalIds.length) {
    await db.delete(localUsers).where(inArray(localUsers.id, accountLocalIds));
    await db.delete(users).where(inArray(users.id, accountUserIds));
  }

  return {
    accounts: accountUserIds.length,
    publications: publicationIds.length,
    resources: resourceIds.length,
    expertApplications: applicationIds.length,
    consultations: consultationIds.length,
    marker,
    cleanedUserIds: accountUserIds,
    cleanedLocalAccountIds: accountLocalIds
  };
}

async function markerResidue(marker: string, cleanedUserIds: number[], cleanedLocalAccountIds: number[]): Promise<MarkerResidue> {
  const markerPattern = `%${marker}%`;
  const [
    chatRows, reportRows, registrationRows, publicationRows, applicationRows, journalRows,
    feedbackRows, reviewRows, resourceRows, expertRows, localAccountRows, userRows,
    notificationRows, auditRows, securityRows, tokenRows, profileRows
  ] = await Promise.all([
    db.select({ id: chatMessages.id }).from(chatMessages).where(like(chatMessages.content, markerPattern)),
    db.select({ id: resourceReports.id }).from(resourceReports).where(or(
      like(resourceReports.reason, markerPattern), like(resourceReports.description, markerPattern), like(resourceReports.adminReply, markerPattern)
    )),
    db.select({ id: registrations.id }).from(registrations).where(or(
      like(registrations.userName, markerPattern), like(registrations.userEmail, markerPattern),
      like(registrations.note, markerPattern), like(registrations.reviewNote, markerPattern)
    )),
    db.select({ id: userPublications.id }).from(userPublications).where(or(
      like(userPublications.title, markerPattern), like(userPublications.authors, markerPattern),
      like(userPublications.journal, markerPattern), like(userPublications.doi, markerPattern),
      like(userPublications.url, markerPattern), like(userPublications.description, markerPattern), like(userPublications.adminNotes, markerPattern)
    )),
    db.select({ id: expertApplications.id }).from(expertApplications).where(or(
      like(expertApplications.name, markerPattern), like(expertApplications.title, markerPattern),
      like(expertApplications.institution, markerPattern), like(expertApplications.subject, markerPattern),
      like(expertApplications.bio, markerPattern), like(expertApplications.email, markerPattern),
      like(expertApplications.phone, markerPattern), like(expertApplications.adminNotes, markerPattern)
    )),
    db.select({ id: journalReviews.id }).from(journalReviews).where(or(
      like(journalReviews.journalName, markerPattern), like(journalReviews.userName, markerPattern),
      like(journalReviews.reviewCycle, markerPattern), like(journalReviews.acceptanceExperience, markerPattern),
      like(journalReviews.pitfalls, markerPattern), like(journalReviews.adminNotes, markerPattern)
    )),
    db.select({ id: feedbacks.id }).from(feedbacks).where(or(
      like(feedbacks.title, markerPattern), like(feedbacks.content, markerPattern), like(feedbacks.adminReply, markerPattern)
    )),
    db.select({ id: userReviews.id }).from(userReviews).where(like(userReviews.content, markerPattern)),
    db.select({ id: resources.id }).from(resources).where(or(
      like(resources.title, markerPattern), like(resources.description, markerPattern), like(resources.url, markerPattern),
      like(resources.doi, markerPattern), like(resources.sourceName, markerPattern)
    )),
    db.select({ id: experts.id }).from(experts).where(or(
      like(experts.name, markerPattern), like(experts.title, markerPattern), like(experts.institution, markerPattern),
      like(experts.subject, markerPattern), like(experts.bio, markerPattern), like(experts.email, markerPattern),
      like(experts.phone, markerPattern), like(experts.office, markerPattern)
    )),
    db.select({ id: localUsers.id }).from(localUsers).where(or(
      like(localUsers.username, `${marker}%`), like(localUsers.displayName, markerPattern), like(localUsers.email, markerPattern),
      ...(cleanedLocalAccountIds.length ? [inArray(localUsers.id, cleanedLocalAccountIds)] : [])
    )),
    db.select({ id: users.id }).from(users).where(or(
      like(users.name, markerPattern), like(users.email, markerPattern),
      ...(cleanedUserIds.length ? [inArray(users.id, cleanedUserIds)] : [])
    )),
    db.select({ id: notifications.id }).from(notifications).where(or(
      like(notifications.title, markerPattern), like(notifications.content, markerPattern),
      ...(cleanedUserIds.length ? [inArray(notifications.userId, cleanedUserIds)] : [])
    )),
    db.select({ id: auditLogs.id }).from(auditLogs).where(or(
      like(auditLogs.requestId, markerPattern),
      ...(cleanedUserIds.length ? [inArray(auditLogs.actorId, cleanedUserIds)] : [])
    )),
    ...(cleanedUserIds.length ? [
      db.select({ id: authSecurityEvents.id }).from(authSecurityEvents).where(inArray(authSecurityEvents.userId, cleanedUserIds)),
      db.select({ id: authVerificationTokens.id }).from(authVerificationTokens).where(inArray(authVerificationTokens.userId, cleanedUserIds)),
      db.select({ id: userProfiles.id }).from(userProfiles).where(inArray(userProfiles.userId, cleanedUserIds))
    ] : [Promise.resolve([]), Promise.resolve([]), Promise.resolve([])])
  ]);
  return {
    chatMessages: chatRows.length,
    reports: reportRows.length,
    registrations: registrationRows.length,
    publications: publicationRows.length,
    expertApplications: applicationRows.length,
    journalReviews: journalRows.length,
    feedbacks: feedbackRows.length,
    userReviews: reviewRows.length,
    resources: resourceRows.length,
    experts: expertRows.length,
    localAccounts: localAccountRows.length,
    users: userRows.length,
    notifications: notificationRows.length,
    auditLogs: auditRows.length,
    authSecurityEvents: securityRows.length,
    authVerificationTokens: tokenRows.length,
    userProfiles: profileRows.length
  };
}

export async function cleanupE2EData(marker: string) {
  const cleanupResult = await cleanupWorkflowData(marker, { removeAccounts: true });
  const { cleanedUserIds, cleanedLocalAccountIds, ...result } = cleanupResult;
  const residue = await markerResidue(marker, cleanedUserIds, cleanedLocalAccountIds);
  const remaining = Object.values(residue).reduce((total, value) => total + value, 0);
  if (remaining > 0) {
    throw new Error(`E2E 清理后仍有 ${remaining} 条带 ${marker} 标记的数据：${JSON.stringify(residue)}`);
  }
  return { ...result, residue, remaining };
}

function e2eMarkerArgument() {
  const index = process.argv.indexOf("--e2e-marker");
  const marker = index >= 0 ? process.argv[index + 1] : undefined;
  if (!marker || !/^e2e-[a-z0-9-]{12,80}$/u.test(marker)) {
    throw new Error("E2E 清理要求 --e2e-marker e2e-<唯一运行标记>");
  }
  return marker;
}

function assertIsolatedE2EDatabase() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("E2E 清理拒绝运行：必须显式提供本机测试数据库 DATABASE_URL");
  const database = new URL(raw);
  const loopback = new Set(["127.0.0.1", "localhost", "::1"]).has(database.hostname);
  const databaseName = database.pathname.replace(/^\//u, "");
  if (!loopback || !/_test$/u.test(databaseName)) {
    throw new Error("E2E 清理拒绝运行：DATABASE_URL 必须指向本机 *_test 数据库");
  }
}

async function main() {
  if (process.argv.includes("--e2e-marker")) {
    assertIsolatedE2EDatabase();
    const marker = e2eMarkerArgument();
    const result = await cleanupE2EData(marker);
    console.log(JSON.stringify({ ok: true, ...result }));
    await pool.end();
    return;
  }

  const confirmed = process.env.CONFIRM === "yes";

  const targets = await db
    .select({ id: localUsers.id, username: localUsers.username, userId: localUsers.userId, role: localUsers.role })
    .from(localUsers)
    .where(or(
      inArray(localUsers.username, DEMO_USERNAMES),
      ...TEST_PREFIXES.map((prefix) => like(localUsers.username, `${prefix}%`))
    ));

  if (!targets.length && !confirmed) {
    console.log("没有发现测试账号，无需清理。");
    await pool.end();
    return;
  }

  console.log(`发现 ${targets.length} 个测试账号：`);
  targets.forEach((row) => console.log(`  - ${row.username}（${row.role}）`));

  if (!confirmed) {
    console.log("\n以上账号及其浏览、收藏、报名、提问等记录将被删除。");
    console.log("内容数据（期刊、专家、活动、资源、前沿动态）不受影响。");
    console.log("\n确认无误后执行：CONFIRM=yes npm run cleanup:test-data");
    await pool.end();
    return;
  }

  const localIds = targets.map((row) => row.id);
  const userIds = targets.map((row) => row.userId).filter((id): id is number => typeof id === "number");

  if (userIds.length) {
    // 先清依赖账号的记录，再删账号本身，避免留下孤儿数据
    for (const [label, statement] of [
      ["浏览记录", db.delete(browseRecords).where(inArray(browseRecords.userId, userIds))],
      ["收藏记录", db.delete(resourceFavorites).where(inArray(resourceFavorites.userId, userIds))],
      ["活动报名", db.delete(registrations).where(inArray(registrations.userId, userIds))],
      ["学术成果", db.delete(userPublications).where(inArray(userPublications.userId, userIds))],
      ["资源纠错", db.delete(resourceReports).where(inArray(resourceReports.reporterId, userIds))],
      ["个人标注", db.delete(userResourceAnnotations).where(inArray(userResourceAnnotations.userId, userIds))],
      ["站内通知", db.delete(notifications).where(inArray(notifications.userId, userIds))],
      ["问答与咨询记录", db.delete(chatMessages).where(inArray(chatMessages.userId, userIds))],
      ["问答台账", db.delete(llmCallLogs).where(inArray(llmCallLogs.userId, userIds))],
      ["每日配额", db.delete(llmDailyQuota).where(inArray(llmDailyQuota.userId, userIds))],
      ["评价点赞", db.delete(reviewLikes).where(inArray(reviewLikes.userId, userIds))],
      ["用户评价", db.delete(userReviews).where(inArray(userReviews.userId, userIds))],
      ["期刊评价", db.delete(journalReviews).where(inArray(journalReviews.userId, userIds))],
      ["意见反馈", db.delete(feedbacks).where(inArray(feedbacks.userId, userIds))],
      ["个人资料", db.delete(userProfiles).where(inArray(userProfiles.userId, userIds))],
      ["专家申请", db.delete(expertApplications).where(inArray(expertApplications.userId, userIds))],
      ["专家档案", db.delete(experts).where(inArray(experts.userId, userIds))],
      ["认证令牌", db.delete(authVerificationTokens).where(inArray(authVerificationTokens.userId, userIds))],
      ["认证安全事件", db.delete(authSecurityEvents).where(inArray(authSecurityEvents.userId, userIds))],
      ["操作审计", db.delete(auditLogs).where(inArray(auditLogs.actorId, userIds))]
    ] as const) {
      try {
        await statement;
      } catch (error) {
        console.warn(`  ${label} 清理时跳过：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (localIds.length) await db.delete(localUsers).where(inArray(localUsers.id, localIds));
  if (userIds.length) await db.delete(users).where(inArray(users.id, userIds));

  // workflow-test 可能在进程中断时来不及执行 finally；确认清理时，
  // 再按 wf- marker 回收静态 user 账号留下的业务行。
  await cleanupWorkflowData("wf-", { removeAccounts: true });

  console.log(`\n✓ 已清理 ${targets.length} 个测试账号及其记录。`);
  console.log("  请确认已用 npm run admin:create 建好正式管理员，否则将无人能进入后台。");
  await pool.end();
}

const isDirectExecution = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch(async (error) => {
    console.error(error);
    await pool.end();
    process.exit(1);
  });
}
