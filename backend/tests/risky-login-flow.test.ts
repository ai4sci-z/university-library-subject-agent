import assert from "node:assert/strict";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("新地址登录触发一次性二次验证，生产无交付能力时安全降级且不泄露令牌", { skip: !enabled }, async (t) => {
  const previous = { nodeEnv: process.env.NODE_ENV, mode: process.env.AUTH_TOKEN_DELIVERY_MODE, base: process.env.AUTH_PUBLIC_BASE_URL, webhook: process.env.AUTH_EMAIL_WEBHOOK_URL };
  process.env.NODE_ENV = "test"; process.env.AUTH_TOKEN_DELIVERY_MODE = "preview"; process.env.AUTH_PUBLIC_BASE_URL = "http://localhost:5173"; delete process.env.AUTH_EMAIL_WEBHOOK_URL;
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")]);
  const { eq } = drizzle;
  const marker = `risk-flow-${Date.now()}`; const password = "RiskFlow123!";
  const baseContext = { user: null, authMethod: null as null, requestId: "risk-flow" };
  const firstCaller = appRouter.createCaller({ ...baseContext, clientAddressHash: "trusted-address-hash" });
  await firstCaller.localAuth.register({ username: marker, email: `${marker}@test.invalid`, password, registrationRole: "user" });
  const [account] = await db.select().from(schema.localUsers).where(eq(schema.localUsers.username, marker)).limit(1);
  assert.ok(account);
  await db.update(schema.localUsers).set({ status: "active", emailVerifiedAt: new Date() }).where(eq(schema.localUsers.id, account.id));
  t.after(async () => {
    await db.delete(schema.authVerificationTokens).where(eq(schema.authVerificationTokens.userId, account.userId));
    await db.delete(schema.authSecurityEvents).where(eq(schema.authSecurityEvents.userId, account.userId));
    await db.delete(schema.userProfiles).where(eq(schema.userProfiles.userId, account.userId));
    await db.delete(schema.localUsers).where(eq(schema.localUsers.userId, account.userId));
    await db.delete(schema.users).where(eq(schema.users.id, account.userId));
    await pool.end();
    for (const [key, value] of [["NODE_ENV", previous.nodeEnv], ["AUTH_TOKEN_DELIVERY_MODE", previous.mode], ["AUTH_PUBLIC_BASE_URL", previous.base], ["AUTH_EMAIL_WEBHOOK_URL", previous.webhook]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  assert.equal((await firstCaller.localAuth.login({ username: marker, password, expectedRole: "user" })).ok, true);
  const secondCaller = appRouter.createCaller({ ...baseContext, clientAddressHash: "new-address-hash" });
  const challenged = await secondCaller.localAuth.login({ username: marker, password, expectedRole: "user" });
  assert.equal("requiresRiskVerification" in challenged && challenged.requiresRiskVerification, true);
  assert.ok("verificationUrl" in challenged && challenged.verificationUrl);
  assert.equal("token" in challenged, false, "挑战响应不得签发登录 JWT");
  const challengeToken = new URL((challenged as { verificationUrl: string }).verificationUrl).searchParams.get("token");
  assert.ok(challengeToken);
  const wrongAddressCaller = appRouter.createCaller({ ...baseContext, clientAddressHash: "attacker-address-hash" });
  await assert.rejects(wrongAddressCaller.localAuth.completeRiskyLogin({ token: challengeToken }), /无效或已过期/);
  const completed = await secondCaller.localAuth.completeRiskyLogin({ token: challengeToken });
  assert.equal(completed.ok, true); assert.ok(completed.token);
  await assert.rejects(secondCaller.localAuth.completeRiskyLogin({ token: challengeToken }), /无效或已过期/);

  process.env.NODE_ENV = "production"; delete process.env.AUTH_EMAIL_WEBHOOK_URL; process.env.AUTH_PUBLIC_BASE_URL = "http://loopback.invalid";
  const thirdCaller = appRouter.createCaller({ ...baseContext, clientAddressHash: "third-address-hash" });
  const degraded = await thirdCaller.localAuth.login({ username: marker, password, expectedRole: "user" });
  assert.equal("token" in degraded, true, "无邮件通道时按明确审计策略降级，不永久锁死合法用户");
  assert.equal(JSON.stringify(degraded).includes("verify-login?token="), false, "生产响应不得泄露挑战链接");
  const events = await db.select().from(schema.authSecurityEvents).where(eq(schema.authSecurityEvents.userId, account.userId));
  assert.ok(events.some((event) => event.eventType === "risky_login" && event.outcome === "degraded"));
});
