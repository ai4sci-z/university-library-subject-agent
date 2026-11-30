import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

async function responseData<T>(response: Response): Promise<T> {
  const payload: unknown = JSON.parse(await response.text());
  const result = payload && typeof payload === "object"
    ? (payload as { result?: { data?: T } }).result
    : undefined;
  assert.ok(result && "data" in result, "tRPC 成功响应必须包含 result.data");
  return result.data as T;
}

test("管理员转换 OAuth 账号角色后旧 Cookie 立即按新角色鉴权", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "OAuth 角色撤权测试只能运行在隔离库");
  const [{ appRouter }, trpcModule, auth, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/trpc.ts"),
    import("../src/api/auth.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const [adminInsert] = await db.insert(schema.users).values({
    name: "OAuth 角色撤权审核员",
    email: `${marker}-admin@example.invalid`,
    role: "admin"
  });
  const [targetInsert] = await db.insert(schema.users).values({
    name: "OAuth 待降权管理员",
    email: `${marker}-oauth@example.invalid`,
    role: "admin"
  });
  const adminId = Number(adminInsert.insertId);
  const targetId = Number(targetInsert.insertId);
  const adminVersion = 3;
  await db.insert(schema.localUsers).values({
    userId: adminId,
    username: `${marker}-admin`,
    displayName: "OAuth 角色撤权审核员",
    email: `${marker}-admin@example.invalid`,
    role: "admin",
    passwordHash: "integration-test-not-a-login-secret",
    sessionVersion: adminVersion,
    status: "active",
    emailVerifiedAt: new Date()
  });

  t.after(async () => {
    try {
      await db.delete(schema.notifications).where(drizzle.inArray(schema.notifications.userId, [adminId, targetId]));
      await db.delete(schema.auditLogs).where(drizzle.or(
        drizzle.eq(schema.auditLogs.actorId, adminId),
        drizzle.and(
          drizzle.eq(schema.auditLogs.targetType, "user"),
          drizzle.eq(schema.auditLogs.targetId, String(targetId))
        )
      ));
      await db.delete(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, adminId));
      await db.delete(schema.users).where(drizzle.inArray(schema.users.id, [adminId, targetId]));
    } finally {
      await pool.end();
    }
  });

  const app = new Hono();
  app.all("/trpc/*", (context) => fetchRequestHandler({
    endpoint: "/trpc",
    req: context.req.raw,
    router: appRouter,
    createContext: trpcModule.createContext
  }));
  const adminToken = await auth.signToken(adminId, "admin", "OAuth 角色撤权审核员", adminVersion);
  const staleOAuthToken = await auth.signToken(targetId, "admin", "OAuth 待降权管理员", 1, "oauth");
  const request = (procedure: string, token: string, method: "local" | "oauth", input?: unknown) => app.request(
    `http://localhost/trpc/${procedure}`,
    {
      method: input === undefined ? "GET" : "POST",
      headers: {
        ...(method === "local"
          ? { "x-local-auth-token": token }
          : { cookie: `subject_agent_oauth_session=${encodeURIComponent(token)}` }),
        ...(input === undefined ? {} : { "content-type": "application/json" }),
        "x-request-id": `${marker}-${procedure}`
      },
      body: input === undefined ? undefined : JSON.stringify(input)
    }
  );

  const beforeMe = await request("auth.me", staleOAuthToken, "oauth");
  assert.equal(beforeMe.status, 200);
  assert.equal((await responseData<{ role: string }>(beforeMe)).role, "admin", "先预热旧角色缓存以复现撤权窗口");
  assert.equal((await request("localAuth.listUsers", staleOAuthToken, "oauth")).status, 200);

  const conversion = await request("localAuth.setRole", adminToken, "local", { userId: targetId, role: "user" });
  assert.equal(conversion.status, 200);
  assert.deepEqual(await responseData(conversion), { ok: true, userId: targetId, role: "user" });

  const oldPrivilege = await request("localAuth.listUsers", staleOAuthToken, "oauth");
  assert.equal(oldPrivilege.status, 403, "角色转换提交后，旧 OAuth Cookie 不得再命中缓存中的管理员权限");
  const afterMe = await request("auth.me", staleOAuthToken, "oauth");
  assert.equal(afterMe.status, 200);
  assert.equal((await responseData<{ role: string }>(afterMe)).role, "user", "旧 Cookie 只能按数据库当前角色继续使用");

  const [target] = await db.select({ role: schema.users.role }).from(schema.users)
    .where(drizzle.eq(schema.users.id, targetId)).limit(1);
  assert.equal(target?.role, "user");
  const auditRows = await db.select().from(schema.auditLogs).where(drizzle.and(
    drizzle.eq(schema.auditLogs.actorId, adminId),
    drizzle.eq(schema.auditLogs.action, "user.role.update"),
    drizzle.eq(schema.auditLogs.targetId, String(targetId))
  ));
  assert.equal(auditRows.length, 1, "角色转换必须只记录一次成功审计");
  assert.equal((auditRows[0]?.beforeValue as { role?: string } | null)?.role, "admin");
  assert.equal((auditRows[0]?.afterValue as { role?: string; sessionInvalidated?: boolean } | null)?.role, "user");
  assert.equal((auditRows[0]?.afterValue as { sessionInvalidated?: boolean } | null)?.sessionInvalidated, false,
    "OAuth 无本地 sessionVersion，但实时角色校准必须完成撤权");
});
