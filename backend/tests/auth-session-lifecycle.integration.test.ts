import assert from "node:assert/strict";
import { test } from "node:test";
import { SignJWT } from "jose";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("本地 JWT 篡改/过期/旧版本被拒绝，显式退出立即使当前令牌失效", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "会话生命周期测试只能运行在隔离库");
  const [{ appRouter }, auth, trpc, { db, pool }, schema, drizzle, { env }] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/api/auth.ts"),
    import("../src/trpc.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/env.ts")
  ]);
  const userId = 982_001;
  const marker = `session-lifecycle-${Date.now()}`;
  const initialVersion = 7;

  t.after(async () => {
    try {
      await db.delete(schema.authSecurityEvents).where(drizzle.eq(schema.authSecurityEvents.userId, userId));
      await db.delete(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, userId));
    } finally {
      await removeResearchTestUsers([userId]);
      await pool.end();
    }
  });

  await seedResearchTestUsers([{ id: userId, name: "会话生命周期测试用户" }]);
  await db.insert(schema.localUsers).values({
    userId,
    username: marker,
    displayName: "会话生命周期测试用户",
    email: `${marker}@example.invalid`,
    role: "user",
    passwordHash: "integration-test-not-a-login-secret",
    sessionVersion: initialVersion,
    status: "active",
    emailVerifiedAt: new Date()
  });

  const contextFromToken = (token?: string) => trpc.createContext({
    req: new Request("http://localhost/trpc/auth.me", {
      headers: token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : undefined
    })
  } as Parameters<typeof trpc.createContext>[0]);

  const currentToken = await auth.signToken(userId, "user", "会话生命周期测试用户", initialVersion);
  const validContext = await contextFromToken(currentToken);
  assert.equal(validContext.user?.id, userId);
  assert.equal(validContext.authMethod, "local");

  const localTokenInOAuthCookie = await trpc.createContext({
    req: new Request("http://localhost/trpc/auth.me", {
      headers: { cookie: `subject_agent_oauth_session=${encodeURIComponent(currentToken)}` }
    })
  } as Parameters<typeof trpc.createContext>[0]);
  assert.equal(localTokenInOAuthCookie.user, null, "本地 JWT 搬进 OAuth Cookie 后必须拒绝，不能绕过会话版本");

  const oauthToken = await auth.signToken(userId, "user", "会话生命周期测试用户", 1, "oauth");
  const oauthContext = await trpc.createContext({
    req: new Request("http://localhost/trpc/auth.me", {
      headers: { cookie: `subject_agent_oauth_session=${encodeURIComponent(oauthToken)}` }
    })
  } as Parameters<typeof trpc.createContext>[0]);
  assert.equal(oauthContext.user?.id, userId);
  assert.equal(oauthContext.authMethod, "oauth");
  assert.equal((await contextFromToken(oauthToken)).user, null, "OAuth JWT 搬进本地认证头后也必须拒绝");

  const [header, payload, signature] = currentToken.split(".");
  assert.ok(header && payload && signature);
  const changedPayload = `${payload.slice(0, -1)}${payload.endsWith("a") ? "b" : "a"}`;
  const tamperedContext = await contextFromToken(`${header}.${changedPayload}.${signature}`);
  assert.equal(tamperedContext.user, null, "载荷被修改但签名未更新的 JWT 必须拒绝");
  assert.equal(tamperedContext.kicked, undefined, "无效签名不能伪装成正常互踢");

  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiredToken = await new SignJWT({ role: "user", name: "会话生命周期测试用户", sv: initialVersion, am: "local" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(userId))
    .setIssuedAt(nowSeconds - 120)
    .setExpirationTime(nowSeconds - 60)
    .sign(new TextEncoder().encode(env.JWT_SECRET));
  const expiredContext = await contextFromToken(expiredToken);
  assert.equal(expiredContext.user, null, "过期 JWT 必须拒绝");
  assert.equal(expiredContext.kicked, undefined);

  const legacyToken = await new SignJWT({ role: "user", name: "会话生命周期测试用户", sv: initialVersion })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(userId))
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(new TextEncoder().encode(env.JWT_SECRET));
  assert.equal((await contextFromToken(legacyToken)).user, null, "缺少认证通道声明的旧 JWT 必须重新登录");

  const missingExpiration = await new SignJWT({ role: "user", name: "会话生命周期测试用户", sv: initialVersion, am: "local" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(userId))
    .setIssuedAt()
    .sign(new TextEncoder().encode(env.JWT_SECRET));
  assert.equal((await contextFromToken(missingExpiration)).user, null, "缺少过期时间的 JWT 必须拒绝");

  const wrongAlgorithm = await new SignJWT({ role: "user", name: "会话生命周期测试用户", sv: initialVersion, am: "local" })
    .setProtectedHeader({ alg: "HS384" })
    .setSubject(String(userId))
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(new TextEncoder().encode(env.JWT_SECRET));
  assert.equal((await contextFromToken(wrongAlgorithm)).user, null, "非 HS256 的 JWT 必须拒绝");

  const invalidVersion = await new SignJWT({ role: "user", name: "会话生命周期测试用户", sv: 0, am: "local" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(userId))
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(new TextEncoder().encode(env.JWT_SECRET));
  assert.equal((await contextFromToken(invalidVersion)).user, null, "本地 JWT 的会话版本必须是正整数");

  const staleToken = await auth.signToken(userId, "user", "会话生命周期测试用户", initialVersion - 1);
  const staleContext = await contextFromToken(staleToken);
  assert.equal(staleContext.user, null);
  assert.equal(staleContext.kicked, true, "合法签名但会话版本落后的 JWT 必须进入互踢语义");

  const before = await db.select({ version: schema.localUsers.sessionVersion })
    .from(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, userId)).limit(1);
  const [logoutA, logoutB] = await Promise.all([
    appRouter.createCaller(validContext).auth.logout(),
    appRouter.createCaller(validContext).auth.logout()
  ]);
  assert.deepEqual(logoutA, { ok: true });
  assert.deepEqual(logoutB, { ok: true });
  const after = await db.select({ version: schema.localUsers.sessionVersion })
    .from(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, userId)).limit(1);
  assert.equal(after[0]?.version, (before[0]?.version ?? 0) + 1, "退出必须原子推进服务端会话版本");

  const afterLogout = await contextFromToken(currentToken);
  assert.equal(afterLogout.user, null);
  assert.equal(afterLogout.kicked, true, "复制到别处的旧令牌在退出后也必须立即失效");
  const freshToken = await auth.signToken(userId, "user", "会话生命周期测试用户", after[0]!.version);
  assert.equal((await contextFromToken(freshToken)).user?.id, userId, "新会话版本签发的令牌仍应可用");
  await appRouter.createCaller(validContext).auth.logout();
  const afterLateLogout = await db.select({ version: schema.localUsers.sessionVersion })
    .from(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, userId)).limit(1);
  assert.equal(afterLateLogout[0]?.version, after[0]?.version, "旧批次的慢注销请求不得踢掉随后建立的新会话");

  const events = await db.select().from(schema.authSecurityEvents)
    .where(drizzle.eq(schema.authSecurityEvents.userId, userId));
  const logoutEvents = events.filter((event) => event.eventType === "logout" && event.outcome === "success");
  assert.equal(logoutEvents.length, 1);
  assert.deepEqual(logoutEvents[0]?.reasonCodes, ["session_invalidated"]);
  assert.equal(JSON.stringify(logoutEvents).includes(currentToken), false, "退出审计不得保存 JWT");
});
