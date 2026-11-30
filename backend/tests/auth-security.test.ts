import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeJwt } from "jose";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("登录失败达到阈值后持久锁定账号、记录事件，成功登录后清零", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "认证安全集成测试只能运行在 subject_agent_test");
  const previousEnv = {
    nodeEnv: process.env.NODE_ENV,
    maxFailures: process.env.LOGIN_MAX_FAILURES,
    lockMs: process.env.LOGIN_LOCK_MS,
    accountRate: process.env.LOGIN_RATE_ACCOUNT_MAX
  };
  process.env.NODE_ENV = "test";
  process.env.LOGIN_MAX_FAILURES = "3";
  process.env.LOGIN_LOCK_MS = "60000";
  process.env.LOGIN_RATE_ACCOUNT_MAX = "1000";

  const [{ appRouter }, auth, trpc, { db, pool }, schema, drizzle, tokens] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/api/auth.ts"),
    import("../src/trpc.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/verification-token.ts")
  ]);
  const { authSecurityEvents, localUsers } = schema;
  const { and, eq } = drizzle;
  const caller = appRouter.createCaller({ user: null, authMethod: null });
  const marker = `auth-test-${Date.now()}`;
  await caller.localAuth.register({
    username: marker,
    displayName: "认证安全测试",
    password: "AuthTest123!",
    email: `${marker}@test.invalid`,
    registrationRole: "user"
  });

  const [account] = await db.select().from(localUsers).where(eq(localUsers.username, marker)).limit(1);
  assert.ok(account, "测试账号应已创建");
  const adminRequestId = `session-version-admin-${Date.now()}`;
  t.after(async () => {
    await db.delete(schema.auditLogs).where(eq(schema.auditLogs.requestId, adminRequestId));
    await db.delete(schema.notifications).where(eq(schema.notifications.userId, account.userId));
    await db.delete(schema.authVerificationTokens).where(eq(schema.authVerificationTokens.userId, account.userId));
    await db.delete(schema.authSecurityEvents).where(eq(schema.authSecurityEvents.userId, account.userId));
    await db.delete(schema.userProfiles).where(eq(schema.userProfiles.userId, account.userId));
    await db.delete(schema.localUsers).where(eq(schema.localUsers.userId, account.userId));
    await db.delete(schema.users).where(eq(schema.users.id, account.userId));
    await pool.end();
    if (previousEnv.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnv.nodeEnv;
    if (previousEnv.maxFailures === undefined) delete process.env.LOGIN_MAX_FAILURES; else process.env.LOGIN_MAX_FAILURES = previousEnv.maxFailures;
    if (previousEnv.lockMs === undefined) delete process.env.LOGIN_LOCK_MS; else process.env.LOGIN_LOCK_MS = previousEnv.lockMs;
    if (previousEnv.accountRate === undefined) delete process.env.LOGIN_RATE_ACCOUNT_MAX; else process.env.LOGIN_RATE_ACCOUNT_MAX = previousEnv.accountRate;
  });
  await db.update(localUsers).set({ status: "active", emailVerifiedAt: new Date() }).where(eq(localUsers.id, account.id));
  const tokenBeforeLock = await auth.signToken(account.userId, "user", account.displayName, account.sessionVersion);
  const contextFromToken = () => trpc.createContext({
    req: new Request("http://localhost/trpc/auth.me", {
      headers: { authorization: `Bearer ${tokenBeforeLock}`, "x-local-auth-token": tokenBeforeLock }
    })
  } as Parameters<typeof trpc.createContext>[0]);
  assert.equal((await contextFromToken()).user?.id, account.userId);

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await assert.rejects(
      caller.localAuth.login({ username: marker, password: "WrongPassword!", expectedRole: "user" }),
      /用户名或密码错误/,
      `第 ${attempt} 次失败应使用统一防枚举话术`
    );
  }

  await t.test("锁定状态已写入数据库，不依赖当前 Node 进程", async () => {
    const [locked] = await db.select().from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
    assert.equal(locked?.status, "temporarily_locked");
    assert.equal(locked?.failedLoginCount, 3);
    assert.ok(locked?.lockedUntil && locked.lockedUntil.getTime() > Date.now());
  });

  await t.test("每次失败和账号锁定都有可审计安全事件", async () => {
    const events = await db.select().from(authSecurityEvents).where(and(
      eq(authSecurityEvents.userId, account.userId),
      eq(authSecurityEvents.eventType, "login")
    ));
    assert.ok(events.filter((event) => event.outcome === "failure").length >= 3);
    assert.ok(events.some((event) => event.outcome === "locked"));
  });

  await t.test("锁定期内即使密码正确也拒绝登录", async () => {
    await assert.rejects(
      caller.localAuth.login({ username: marker, password: "AuthTest123!", expectedRole: "user" }),
      /请.+分钟后再试/
    );
    const lockedContext = await contextFromToken();
    assert.equal(lockedContext.user, null, "账号进入临时锁定后，锁定前签发的 JWT 也必须失效");
    assert.equal(lockedContext.kicked, true);
  });

  await db.update(localUsers).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(localUsers.id, account.id));
  const result = await caller.localAuth.login({ username: marker, password: "AuthTest123!", expectedRole: "user" });
  assert.equal(result.ok, true);

  const [recovered] = await db.select().from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
  assert.equal(recovered?.status, "active");
  assert.equal(recovered?.failedLoginCount, 0);
  assert.equal(recovered?.lockedUntil, null);

  await t.test("并发成功登录各自获得唯一会话版本且数据库不丢增量", async () => {
    const beforeVersion = recovered?.sessionVersion ?? 1;
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      caller.localAuth.login({ username: marker, password: "AuthTest123!", expectedRole: "user" })
    ));
    const versions = results.map((item) => Number(decodeJwt(item.token).sv));
    assert.equal(new Set(versions).size, versions.length, `并发登录签发了重复会话版本：${versions.join(",")}`);
    const [after] = await db.select({ version: localUsers.sessionVersion }).from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
    assert.equal(after?.version, beforeVersion + results.length);
    assert.equal(Math.max(...versions), after?.version);
  });

  await t.test("一次性令牌只存哈希、旧令牌失效且只能消费一次", async () => {
    const first = await tokens.issueVerificationToken({ userId: account.userId, purpose: "reset_password", ttlMs: 60_000 });
    const second = await tokens.issueVerificationToken({ userId: account.userId, purpose: "reset_password", ttlMs: 60_000 });
    const stored = await db.select().from(schema.authVerificationTokens).where(
      eq(schema.authVerificationTokens.userId, account.userId)
    );
    assert.ok(stored.every((row) => row.tokenHash !== first.token && row.tokenHash !== second.token));
    assert.equal(await tokens.consumeVerificationToken({ token: first.token, purpose: "reset_password" }), null);
    assert.ok(await tokens.consumeVerificationToken({ token: second.token, purpose: "reset_password" }));
    assert.equal(await tokens.consumeVerificationToken({ token: second.token, purpose: "reset_password" }), null);
  });

  await t.test("过期令牌不可消费", async () => {
    const expired = await tokens.issueVerificationToken({ userId: account.userId, purpose: "verify_email", ttlMs: 60_000 });
    await db.update(schema.authVerificationTokens).set({ expiresAt: new Date(Date.now() - 5_000) }).where(
      eq(schema.authVerificationTokens.tokenHash, tokens.hashVerificationToken(expired.token))
    );
    assert.equal(await tokens.consumeVerificationToken({ token: expired.token, purpose: "verify_email" }), null);
  });

  await t.test("并发管理员重置密码和角色更新均原子推进版本并写脱敏审计", async () => {
    const adminCaller = appRouter.createCaller({
      user: { id: 900010, name: "并发测试管理员", role: "admin" },
      authMethod: "local", requestId: adminRequestId, clientAddressHash: "admin-ip-hash"
    });
    const [beforeReset] = await db.select({ version: localUsers.sessionVersion }).from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
    const resetCount = 4;
    await Promise.all(Array.from({ length: resetCount }, () => adminCaller.localAuth.adminResetPassword({ userId: account.userId })));
    const [afterReset] = await db.select({ version: localUsers.sessionVersion }).from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
    assert.equal(afterReset?.version, (beforeReset?.version ?? 0) + resetCount, "管理员并发重置不得丢失会话版本增量");

    const roleCount = 4;
    await Promise.all(Array.from({ length: roleCount }, () => adminCaller.localAuth.setRole({ userId: account.userId, role: "admin" })));
    const [afterRole] = await db.select({ version: localUsers.sessionVersion, role: localUsers.role }).from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
    assert.equal(afterRole?.version, (afterReset?.version ?? 0) + roleCount, "管理员并发改角色不得丢失会话版本增量");
    assert.equal(afterRole?.role, "admin");

    const rows = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.requestId, adminRequestId));
    assert.equal(rows.filter((row) => row.action === "user.password.admin_reset").length, resetCount);
    assert.equal(rows.filter((row) => row.action === "user.role.update").length, roleCount);
    const serialized = JSON.stringify(rows);
    assert.equal(serialized.includes("Tmp"), false, "临时密码不得进入审计台账");
    assert.ok(rows.every((row) => row.ipHash === "admin-ip-hash"));
  });

});
