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

test("专家注册、审批、三入口隔离和管理员改角形成单一角色闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    mode: process.env.AUTH_TOKEN_DELIVERY_MODE,
    base: process.env.AUTH_PUBLIC_BASE_URL
  };
  process.env.NODE_ENV = "test";
  process.env.AUTH_TOKEN_DELIVERY_MODE = "preview";
  process.env.AUTH_PUBLIC_BASE_URL = "http://localhost:5173";
  const [{ appRouter }, auth, trpc, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/api/auth.ts"),
    import("../src/trpc.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const adminId = 997_001;
  let applicantId = 0;
  t.after(async () => {
    if (applicantId) {
      await db.delete(schema.notifications).where(drizzle.eq(schema.notifications.userId, applicantId));
      await db.delete(schema.auditLogs).where(drizzle.or(
        drizzle.eq(schema.auditLogs.actorId, adminId),
        drizzle.and(drizzle.eq(schema.auditLogs.targetType, "user"), drizzle.eq(schema.auditLogs.targetId, applicantId))
      ));
      await db.delete(schema.authVerificationTokens).where(drizzle.eq(schema.authVerificationTokens.userId, applicantId));
      await db.delete(schema.authSecurityEvents).where(drizzle.eq(schema.authSecurityEvents.userId, applicantId));
      await db.delete(schema.expertApplications).where(drizzle.eq(schema.expertApplications.userId, applicantId));
      await db.delete(schema.experts).where(drizzle.eq(schema.experts.userId, applicantId));
      await db.delete(schema.userProfiles).where(drizzle.eq(schema.userProfiles.userId, applicantId));
      await db.delete(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, applicantId));
      await db.delete(schema.users).where(drizzle.eq(schema.users.id, applicantId));
    }
    await db.delete(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, adminId));
    await db.delete(schema.users).where(drizzle.eq(schema.users.id, adminId));
    await pool.end();
    if (previous.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.nodeEnv;
    if (previous.mode === undefined) delete process.env.AUTH_TOKEN_DELIVERY_MODE; else process.env.AUTH_TOKEN_DELIVERY_MODE = previous.mode;
    if (previous.base === undefined) delete process.env.AUTH_PUBLIC_BASE_URL; else process.env.AUTH_PUBLIC_BASE_URL = previous.base;
  });

  await db.insert(schema.users).values({ id: adminId, name: "角色管理员", email: `${marker}-admin@test.invalid`, role: "admin" });
  await db.insert(schema.localUsers).values({
    userId: adminId,
    username: `${marker}-admin`,
    displayName: "角色管理员",
    email: `${marker}-admin@test.invalid`,
    role: "admin",
    passwordHash: "not-used",
    status: "active",
    emailVerifiedAt: new Date()
  });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, clientAddressHash: "role-lifecycle-public", requestId: marker });
  const adminCaller = appRouter.createCaller({
    user: { id: adminId, name: "角色管理员", role: "admin" },
    authMethod: "local",
    clientAddressHash: "role-lifecycle-admin",
    requestId: marker
  });

  await expectCode(publicCaller.localAuth.register({
    username: `${marker}-forbidden`, displayName: "非法管理员", email: `${marker}-forbidden@test.invalid`, password: "RoleFlow123!",
    registrationRole: "admin"
  } as never), "BAD_REQUEST");

  const registered = await publicCaller.localAuth.register({
    username: `${marker}-expert`,
    displayName: "待审专家",
    email: `${marker}-expert@test.invalid`,
    password: "RoleFlow123!",
    registrationRole: "expert",
    identity: "researcher",
    researchField: "科研智能体",
    expertApplication: {
      title: "副教授",
      institution: "测试大学",
      subject: "交叉学科",
      researchAreas: ["科研智能体"]
    }
  });
  assert.ok(registered.verificationUrl);
  const [account] = await db.select().from(schema.localUsers)
    .where(drizzle.eq(schema.localUsers.username, `${marker}-expert`)).limit(1);
  assert.ok(account);
  applicantId = account.userId;
  assert.equal(account.role, "user");
  const [application] = await db.select().from(schema.expertApplications)
    .where(drizzle.eq(schema.expertApplications.userId, applicantId)).limit(1);
  assert.equal(application?.status, "pending");

  const verifyToken = new URL(registered.verificationUrl).searchParams.get("token");
  assert.ok(verifyToken);
  assert.equal((await publicCaller.localAuth.verifyEmail({ token: verifyToken })).ok, true);
  const pendingLogin = await publicCaller.localAuth.login({ username: account.username, password: "RoleFlow123!", expectedRole: "user" });
  assert.equal(pendingLogin.user.role, "user", "待审核申请人应能以普通用户身份登录查看申请状态");
  const pendingUserCaller = appRouter.createCaller({
    user: { id: applicantId, name: "待审专家", role: "user" },
    authMethod: "local",
    clientAddressHash: "role-lifecycle-applicant",
    requestId: marker
  });
  const pendingApplications = await pendingUserCaller.expertApplications.listMine();
  assert.equal(pendingApplications.items[0]?.status, "pending");
  assert.equal(pendingApplications.items[0]?.adminNotes, null);
  await expectCode(publicCaller.localAuth.login({ username: account.username, password: "RoleFlow123!", expectedRole: "expert" }), "FORBIDDEN");

  assert.equal((await adminCaller.expertApplications.approve({ id: application!.id, adminNotes: "学校审核通过" })).ok, true);
  const [approvedAccount] = await db.select({ role: schema.localUsers.role, version: schema.localUsers.sessionVersion })
    .from(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, applicantId)).limit(1);
  const [approvedUser] = await db.select({ role: schema.users.role }).from(schema.users)
    .where(drizzle.eq(schema.users.id, applicantId)).limit(1);
  const [approvedProfile] = await db.select({ active: schema.experts.isActive, verified: schema.experts.verified }).from(schema.experts)
    .where(drizzle.eq(schema.experts.userId, applicantId)).limit(1);
  assert.equal(approvedAccount?.role, "expert");
  assert.equal(approvedUser?.role, "expert");
  assert.deepEqual(approvedProfile, { active: true, verified: true });
  await expectCode(publicCaller.localAuth.login({ username: account.username, password: "RoleFlow123!", expectedRole: "user" }), "FORBIDDEN");
  assert.equal((await publicCaller.localAuth.login({ username: account.username, password: "RoleFlow123!", expectedRole: "expert" })).user.role, "expert");

  assert.equal((await adminCaller.localAuth.setRole({ userId: applicantId, role: "admin" })).role, "admin");
  const [adminAccount] = await db.select({ role: schema.localUsers.role, version: schema.localUsers.sessionVersion })
    .from(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, applicantId)).limit(1);
  assert.equal(adminAccount?.role, "admin");
  assert.ok((adminAccount?.version ?? 0) > (approvedAccount?.version ?? 0), "角色转换必须推进会话版本");
  const oldRoleToken = await auth.signToken(applicantId, "expert", "待审专家", approvedAccount!.version);
  const oldRoleContext = await trpc.createContext({
    req: new Request("http://localhost/trpc/auth.me", {
      headers: { authorization: `Bearer ${oldRoleToken}` }
    })
  } as Parameters<typeof trpc.createContext>[0]);
  assert.equal(oldRoleContext.user, null, "角色变更后调整前签发的 JWT 必须立即失效");
  assert.equal(oldRoleContext.kicked, true, "角色变更失效应进入统一会话失效语义");
  await expectCode(publicCaller.localAuth.login({ username: account.username, password: "RoleFlow123!", expectedRole: "expert" }), "FORBIDDEN");
  assert.equal((await publicCaller.localAuth.login({ username: account.username, password: "RoleFlow123!", expectedRole: "admin" })).user.role, "admin");
  await expectCode(adminCaller.localAuth.setRole({ userId: adminId, role: "user" }), "BAD_REQUEST");
});
