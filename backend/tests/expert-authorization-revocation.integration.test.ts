import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

async function expectCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });
}

test("专家停用或取消核验会原子撤权，旧会话与并发回复不能越过身份状态", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "专家撤权测试只能运行在隔离库");
  const [{ appRouter }, trpcModule, auth, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/trpc.ts"),
    import("../src/api/auth.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const userIds: number[] = [];
  const expertIds: number[] = [];

  async function account(label: string, role: "user" | "expert" | "admin", sessionVersion: number) {
    const [created] = await db.insert(schema.users).values({
      name: label,
      email: `${marker}-${label}@example.invalid`,
      role
    });
    const id = Number(created.insertId);
    userIds.push(id);
    await db.insert(schema.localUsers).values({
      userId: id,
      username: `${marker}-${label}`,
      displayName: label,
      email: `${marker}-${label}@example.invalid`,
      role,
      passwordHash: "integration-test-not-a-login-secret",
      status: "active",
      emailVerifiedAt: new Date(),
      sessionVersion
    });
    return { id, name: label, role, sessionVersion };
  }

  const reviewer = await account("撤权审核员", "admin", 3);
  const archivedExpert = await account("待停用专家", "expert", 7);
  const unverifiedExpert = await account("待取消核验专家", "expert", 11);
  const administratorExpert = await account("管理员专家档案", "admin", 13);
  const consultingUser = await account("咨询用户", "user", 17);

  for (const identity of [archivedExpert, unverifiedExpert, administratorExpert]) {
    const [created] = await db.insert(schema.experts).values({
      userId: identity.id,
      name: identity.name,
      title: "教授",
      institution: "隔离测试大学",
      subject: "哲学",
      bio: `${marker}-${identity.name}-bio`,
      verified: true,
      isActive: true
    });
    expertIds.push(Number(created.insertId));
  }
  const [archivedExpertId, unverifiedExpertId, administratorExpertId] = expertIds;
  assert.ok(archivedExpertId && unverifiedExpertId && administratorExpertId);

  const archivedSessionId = `expert-${archivedExpertId}-user-${consultingUser.id}`;
  const unverifiedSessionId = `expert-${unverifiedExpertId}-user-${consultingUser.id}`;
  await db.insert(schema.chatMessages).values([
    { userId: consultingUser.id, sessionId: archivedSessionId, role: "user", content: `${marker}-archive-question` },
    { userId: consultingUser.id, sessionId: unverifiedSessionId, role: "user", content: `${marker}-unverify-question` }
  ]);

  t.after(async () => {
    try {
      await db.delete(schema.chatMessages).where(drizzle.or(
        drizzle.eq(schema.chatMessages.sessionId, archivedSessionId),
        drizzle.eq(schema.chatMessages.sessionId, unverifiedSessionId)
      ));
      await db.delete(schema.notifications).where(drizzle.inArray(schema.notifications.userId, userIds));
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
      await db.delete(schema.experts).where(drizzle.inArray(schema.experts.id, expertIds));
      await db.delete(schema.localUsers).where(drizzle.inArray(schema.localUsers.userId, userIds));
      await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds));
    } finally {
      await pool.end();
    }
  });

  const context = (identity: typeof reviewer | typeof archivedExpert | typeof unverifiedExpert | typeof administratorExpert) => ({
    user: { id: identity.id, name: identity.name, role: identity.role, sessionVersion: identity.sessionVersion },
    authMethod: "local" as const,
    requestId: `expert-revoke-${marker}`,
    clientAddressHash: "expert-revoke-test"
  });
  const reviewerCaller = appRouter.createCaller(context(reviewer));
  const archivedCaller = appRouter.createCaller(context(archivedExpert));
  const unverifiedCaller = appRouter.createCaller(context(unverifiedExpert));
  const administratorCaller = appRouter.createCaller(context(administratorExpert));

  const ownProfile = await archivedCaller.experts.myProfile();
  assert.equal(ownProfile.name, archivedExpert.name);
  assert.equal(Object.hasOwn(ownProfile, "id"), false, "专家 self DTO 不返回内部专家主键");
  assert.equal(Object.hasOwn(ownProfile, "userId"), false, "专家 self DTO 不返回账号绑定主键");
  assert.equal((await archivedCaller.consultations.listAssigned()).items.length, 1);
  assert.equal((await archivedCaller.experts.updateMine({ bio: `${marker}-before-revoke` })).ok, true);
  const [selfUpdateAudit] = await db.select({ action: schema.auditLogs.action }).from(schema.auditLogs).where(drizzle.and(
    drizzle.eq(schema.auditLogs.actorId, archivedExpert.id),
    drizzle.eq(schema.auditLogs.action, "expert.profile.update_self")
  )).limit(1);
  assert.equal(selfUpdateAudit?.action, "expert.profile.update_self", "专家本人真实资料更新必须同事务写审计");

  const app = new Hono();
  app.all("/trpc/*", (contextValue) => fetchRequestHandler({
    endpoint: "/trpc",
    req: contextValue.req.raw,
    router: appRouter,
    createContext: trpcModule.createContext
  }));
  const tokens = {
    reviewer: await auth.signToken(reviewer.id, reviewer.role, reviewer.name, reviewer.sessionVersion),
    archived: await auth.signToken(archivedExpert.id, archivedExpert.role, archivedExpert.name, archivedExpert.sessionVersion),
    unverified: await auth.signToken(unverifiedExpert.id, unverifiedExpert.role, unverifiedExpert.name, unverifiedExpert.sessionVersion),
    administrator: await auth.signToken(administratorExpert.id, administratorExpert.role, administratorExpert.name, administratorExpert.sessionVersion)
  };
  const request = (procedure: string, token: string, input?: unknown) => app.request(`http://localhost/trpc/${procedure}`, {
    method: input === undefined ? "GET" : "POST",
    headers: {
      "x-local-auth-token": token,
      ...(input === undefined ? {} : { "content-type": "application/json" })
    },
    body: input === undefined ? undefined : JSON.stringify(input)
  });
  assert.equal((await request("consultations.listAssigned", tokens.archived)).status, 200);

  const raceReply = `${marker}-concurrent-reply`;
  const [archiveResult, replyResult] = await Promise.allSettled([
    reviewerCaller.experts.remove({ id: archivedExpertId }),
    archivedCaller.consultations.reply({ sessionId: archivedSessionId, content: raceReply })
  ]);
  assert.equal(archiveResult.status, "fulfilled");
  if (replyResult.status === "rejected") {
    assert.equal((replyResult.reason as { code?: string }).code, "FORBIDDEN");
  }
  const concurrentReplies = await db.select({ value: drizzle.count() }).from(schema.chatMessages).where(drizzle.and(
    drizzle.eq(schema.chatMessages.sessionId, archivedSessionId),
    drizzle.eq(schema.chatMessages.role, "expert"),
    drizzle.eq(schema.chatMessages.content, raceReply)
  ));
  assert.ok(Number(concurrentReplies[0]?.value ?? 0) <= 1, "撤权与回复必须按同一身份行线性化，不得重复写入");

  const [archivedProfile] = await db.select({ active: schema.experts.isActive, verified: schema.experts.verified, bio: schema.experts.bio })
    .from(schema.experts).where(drizzle.eq(schema.experts.id, archivedExpertId)).limit(1);
  const [archivedUser] = await db.select({ role: schema.users.role }).from(schema.users)
    .where(drizzle.eq(schema.users.id, archivedExpert.id)).limit(1);
  const [archivedLocal] = await db.select({ role: schema.localUsers.role, version: schema.localUsers.sessionVersion })
    .from(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, archivedExpert.id)).limit(1);
  assert.deepEqual({ active: archivedProfile?.active, role: archivedUser?.role, localRole: archivedLocal?.role }, {
    active: false, role: "user", localRole: "user"
  });
  assert.equal(archivedLocal?.version, archivedExpert.sessionVersion + 1);

  const rejectedReply = `${marker}-post-revoke-reply`;
  const beforeRejectedEffects = {
    messages: Number((await db.select({ value: drizzle.count() }).from(schema.chatMessages)
      .where(drizzle.eq(schema.chatMessages.sessionId, archivedSessionId)))[0]?.value ?? 0),
    notifications: Number((await db.select({ value: drizzle.count() }).from(schema.notifications)
      .where(drizzle.eq(schema.notifications.userId, consultingUser.id)))[0]?.value ?? 0),
    audits: Number((await db.select({ value: drizzle.count() }).from(schema.auditLogs)
      .where(drizzle.eq(schema.auditLogs.actorId, archivedExpert.id)))[0]?.value ?? 0)
  };
  await expectCode(archivedCaller.experts.myProfile(), "FORBIDDEN");
  await expectCode(archivedCaller.experts.updateMine({ bio: `${marker}-must-not-write` }), "FORBIDDEN");
  await expectCode(archivedCaller.consultations.listAssigned(), "FORBIDDEN");
  await expectCode(archivedCaller.consultations.reply({ sessionId: archivedSessionId, content: rejectedReply }), "FORBIDDEN");
  assert.deepEqual({
    messages: Number((await db.select({ value: drizzle.count() }).from(schema.chatMessages)
      .where(drizzle.eq(schema.chatMessages.sessionId, archivedSessionId)))[0]?.value ?? 0),
    notifications: Number((await db.select({ value: drizzle.count() }).from(schema.notifications)
      .where(drizzle.eq(schema.notifications.userId, consultingUser.id)))[0]?.value ?? 0),
    audits: Number((await db.select({ value: drizzle.count() }).from(schema.auditLogs)
      .where(drizzle.eq(schema.auditLogs.actorId, archivedExpert.id)))[0]?.value ?? 0)
  }, beforeRejectedEffects, "撤权后的四条拒绝路径必须没有消息、通知或审计副作用");
  assert.equal(archivedProfile?.bio, `${marker}-before-revoke`, "撤权后的资料写入不得生效");
  assert.equal((await request("consultations.listAssigned", tokens.archived)).status, 401, "旧 expert JWT 必须立即失效");

  const unverifyResponse = await request("experts.update", tokens.reviewer, { id: unverifiedExpertId, verified: false });
  assert.equal(unverifyResponse.status, 200);
  const [unverifiedState] = await db.select({
    verified: schema.experts.verified,
    role: schema.users.role,
    localRole: schema.localUsers.role,
    version: schema.localUsers.sessionVersion
  }).from(schema.experts)
    .innerJoin(schema.users, drizzle.eq(schema.users.id, schema.experts.userId))
    .innerJoin(schema.localUsers, drizzle.eq(schema.localUsers.userId, schema.experts.userId))
    .where(drizzle.eq(schema.experts.id, unverifiedExpertId)).limit(1);
  assert.deepEqual(unverifiedState, { verified: false, role: "user", localRole: "user", version: unverifiedExpert.sessionVersion + 1 });
  await expectCode(unverifiedCaller.experts.myProfile(), "FORBIDDEN");
  await expectCode(unverifiedCaller.consultations.listAssigned(), "FORBIDDEN");
  await expectCode(unverifiedCaller.consultations.reply({ sessionId: unverifiedSessionId, content: `${marker}-blocked` }), "FORBIDDEN");
  assert.equal((await request("experts.myProfile", tokens.unverified)).status, 401);

  const adminVersionBefore = administratorExpert.sessionVersion;
  assert.equal((await reviewerCaller.experts.update({ id: administratorExpertId, verified: false })).ok, true);
  const [adminState] = await db.select({
    userRole: schema.users.role,
    localRole: schema.localUsers.role,
    version: schema.localUsers.sessionVersion
  }).from(schema.users).innerJoin(schema.localUsers, drizzle.eq(schema.localUsers.userId, schema.users.id))
    .where(drizzle.eq(schema.users.id, administratorExpert.id)).limit(1);
  assert.deepEqual(adminState, { userRole: "admin", localRole: "admin", version: adminVersionBefore }, "管理员档案取消核验不得误降管理员账号");
  assert.equal((await request("consultations.listAssigned", tokens.administrator)).status, 200, "管理员显式管理视角应继续可用");
  assert.ok((await administratorCaller.consultations.listAssigned()).items.length >= 2);

  const revocationAudits = await db.select().from(schema.auditLogs).where(drizzle.and(
    drizzle.eq(schema.auditLogs.actorId, reviewer.id),
    drizzle.eq(schema.auditLogs.action, "expert.authorization.revoke")
  ));
  assert.equal(revocationAudits.length, 2, "停用和取消核验各留一条脱敏撤权审计，管理员档案不误记撤权");
  assert.doesNotMatch(
    JSON.stringify(revocationAudits),
    /archive-question|unverify-question|before-revoke|concurrent-reply|post-revoke-reply|must-not-write/,
    "撤权审计不得保存咨询正文或资料内容"
  );
});
