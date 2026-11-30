import assert from "node:assert/strict";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function tokenFrom(url: string, expectedPath: string) {
  const parsed = new URL(url);
  assert.equal(parsed.pathname, expectedPath);
  const token = parsed.searchParams.get("token");
  assert.ok(token);
  return token;
}

test("注册验证与找回密码使用一次性令牌完成闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const previousEnv = { nodeEnv: process.env.NODE_ENV, mode: process.env.AUTH_TOKEN_DELIVERY_MODE, base: process.env.AUTH_PUBLIC_BASE_URL };
  process.env.NODE_ENV = "test";
  process.env.AUTH_TOKEN_DELIVERY_MODE = "preview";
  process.env.AUTH_PUBLIC_BASE_URL = "http://localhost:5173";
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const { eq } = drizzle;
  const caller = appRouter.createCaller({ user: null, authMethod: null, clientAddressHash: "integration-ip", requestId: "auth-flow-test" });
  const marker = `verify-flow-${Date.now()}`;
  const email = `${marker}@test.invalid`;
  const registered = await caller.localAuth.register({ username: marker, displayName: "验证流程测试", password: "Before123!", email, registrationRole: "user" });
  assert.equal(registered.requiresVerification, true);
  assert.ok(registered.verificationUrl);
  assert.equal("token" in registered, false, "注册不得签发登录 JWT");

  const [pending] = await db.select().from(schema.localUsers).where(eq(schema.localUsers.username, marker)).limit(1);
  assert.ok(pending);
  t.after(async () => {
    await db.delete(schema.authVerificationTokens).where(eq(schema.authVerificationTokens.userId, pending.userId));
    await db.delete(schema.authSecurityEvents).where(eq(schema.authSecurityEvents.userId, pending.userId));
    await db.delete(schema.userProfiles).where(eq(schema.userProfiles.userId, pending.userId));
    await db.delete(schema.localUsers).where(eq(schema.localUsers.userId, pending.userId));
    await db.delete(schema.users).where(eq(schema.users.id, pending.userId));
    await pool.end();
    if (previousEnv.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnv.nodeEnv;
    if (previousEnv.mode === undefined) delete process.env.AUTH_TOKEN_DELIVERY_MODE; else process.env.AUTH_TOKEN_DELIVERY_MODE = previousEnv.mode;
    if (previousEnv.base === undefined) delete process.env.AUTH_PUBLIC_BASE_URL; else process.env.AUTH_PUBLIC_BASE_URL = previousEnv.base;
  });
  assert.equal(pending?.status, "pending_verification");
  await assert.rejects(caller.localAuth.login({ username: marker, password: "Before123!", expectedRole: "user" }), /邮箱尚未验证/);

  const verifyToken = tokenFrom(registered.verificationUrl, "/verify-email");
  assert.equal((await caller.localAuth.verifyEmail({ token: verifyToken })).ok, true);
  await assert.rejects(caller.localAuth.verifyEmail({ token: verifyToken }), /无效或已过期/);
  assert.equal((await caller.localAuth.login({ username: marker, password: "Before123!", expectedRole: "user" })).ok, true);

  const reset = await caller.localAuth.resetPassword({ username: marker, email });
  assert.ok(reset.resetUrl);
  const resetToken = tokenFrom(reset.resetUrl, "/reset-password");
  assert.equal((await caller.localAuth.confirmPasswordReset({ token: resetToken, newPassword: "After456!" })).ok, true);
  await assert.rejects(caller.localAuth.confirmPasswordReset({ token: resetToken, newPassword: "Again789!" }), /无效或已过期/);
  await assert.rejects(caller.localAuth.login({ username: marker, password: "Before123!", expectedRole: "user" }), /用户名或密码错误/);
  assert.equal((await caller.localAuth.login({ username: marker, password: "After456!", expectedRole: "user" })).ok, true);

  process.env.NODE_ENV = "production";
  const productionResult = await caller.localAuth.resetPassword({ username: marker, email });
  assert.equal("resetUrl" in productionResult, false, "生产响应不得泄露一次性令牌或链接");
});
