import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("管理员启停本地账号会立即撤销旧会话并留下审计", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "账号状态测试只能运行在隔离库");
  const [{ appRouter }, auth, trpc, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/api/auth.ts"),
    import("../src/trpc.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = `account-status-${randomUUID()}`;
  let adminId = 0;
  let targetId = 0;

  t.after(async () => {
    try {
      const ids = [adminId, targetId].filter((id) => id > 0);
      if (ids.length) {
        await db.delete(schema.notifications).where(drizzle.inArray(schema.notifications.userId, ids));
        await db.delete(schema.authSecurityEvents).where(drizzle.inArray(schema.authSecurityEvents.userId, ids));
        await db.delete(schema.authVerificationTokens).where(drizzle.inArray(schema.authVerificationTokens.userId, ids));
        await db.delete(schema.auditLogs).where(drizzle.or(
          drizzle.inArray(schema.auditLogs.actorId, ids),
          drizzle.and(
            drizzle.eq(schema.auditLogs.targetType, "user"),
            drizzle.inArray(schema.auditLogs.targetId, ids.map(String))
          )
        ));
        await db.delete(schema.localUsers).where(drizzle.inArray(schema.localUsers.userId, ids));
        await db.delete(schema.users).where(drizzle.inArray(schema.users.id, ids));
      }
    } finally {
      await pool.end();
    }
  });

  const [adminInsert] = await db.insert(schema.users).values({
    name: "账号状态管理员",
    email: `${marker}-admin@example.invalid`,
    role: "admin"
  });
  adminId = Number(adminInsert.insertId);
  await db.insert(schema.localUsers).values({
    userId: adminId,
    username: `${marker}-admin`,
    displayName: "账号状态管理员",
    email: `${marker}-admin@example.invalid`,
    role: "admin",
    passwordHash: "integration-test-not-a-login-secret",
    sessionVersion: 3,
    status: "active",
    emailVerifiedAt: new Date()
  });

  const [targetInsert] = await db.insert(schema.users).values({
    name: "待停用本地账号",
    email: `${marker}-target@example.invalid`,
    role: "user"
  });
  targetId = Number(targetInsert.insertId);
  await db.insert(schema.localUsers).values({
    userId: targetId,
    username: `${marker}-target`,
    displayName: "待停用本地账号",
    email: `${marker}-target@example.invalid`,
    role: "user",
    passwordHash: "integration-test-not-a-login-secret",
    sessionVersion: 11,
    status: "active",
    emailVerifiedAt: new Date()
  });

  const adminCaller = appRouter.createCaller({
    user: { id: adminId, name: "账号状态管理员", role: "admin", sessionVersion: 3 },
    authMethod: "local",
    requestId: marker,
    clientAddressHash: `${marker}-ip`
  });
  const contextFromToken = (token: string) => trpc.createContext({
    req: new Request("http://localhost/trpc/auth.me", {
      headers: { authorization: `Bearer ${token}`, "x-local-auth-token": token }
    })
  } as Parameters<typeof trpc.createContext>[0]);

  const oldToken = await auth.signToken(targetId, "user", "待停用本地账号", 11);
  assert.equal((await contextFromToken(oldToken)).user?.id, targetId);

  assert.deepEqual(
    await adminCaller.localAuth.setStatus({ userId: targetId, status: "disabled" }),
    { ok: true, userId: targetId, status: "disabled" }
  );
  const [disabled] = await db.select({ status: schema.localUsers.status, version: schema.localUsers.sessionVersion })
    .from(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, targetId)).limit(1);
  assert.deepEqual(disabled, { status: "disabled", version: 12 });
  const afterDisable = await contextFromToken(oldToken);
  assert.equal(afterDisable.user, null, "停用后复制出的旧 JWT 必须失效");
  assert.equal(afterDisable.kicked, true);

  assert.deepEqual(
    await adminCaller.localAuth.setStatus({ userId: targetId, status: "active" }),
    { ok: true, userId: targetId, status: "active" }
  );
  const [active] = await db.select({ status: schema.localUsers.status, version: schema.localUsers.sessionVersion })
    .from(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, targetId)).limit(1);
  assert.deepEqual(active, { status: "active", version: 13 });
  assert.equal((await contextFromToken(oldToken)).user, null, "重新启用不能复活已经撤销的旧 JWT");
  const freshToken = await auth.signToken(targetId, "user", "待停用本地账号", 13);
  assert.equal((await contextFromToken(freshToken)).user?.id, targetId);

  const audits = await db.select({ action: schema.auditLogs.action, before: schema.auditLogs.beforeValue, after: schema.auditLogs.afterValue })
    .from(schema.auditLogs)
    .where(drizzle.and(
      drizzle.eq(schema.auditLogs.actorId, adminId),
      drizzle.eq(schema.auditLogs.targetId, String(targetId)),
      drizzle.eq(schema.auditLogs.action, "user.status.update")
    ));
  assert.equal(audits.length, 2, "停用和启用各记录一条成功审计");
  assert.equal((audits[0]?.before as { status?: string } | null)?.status, "active");
  assert.equal((audits[0]?.after as { status?: string; sessionsInvalidated?: boolean } | null)?.status, "disabled");
  assert.equal((audits[0]?.after as { sessionsInvalidated?: boolean } | null)?.sessionsInvalidated, true);
});
