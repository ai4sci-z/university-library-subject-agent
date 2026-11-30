import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("管理员用户列表按页查询、关键词检索且返回稳定总数", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = `users-page-${randomUUID()}`;
  const insertedUserIds: number[] = [];
  const admin = appRouter.createCaller({
    user: { id: 7_991_001, name: "分页验收管理员", role: "admin" },
    authMethod: "local",
    requestId: marker,
    clientAddressHash: `${marker}-ip`
  });
  const ordinary = appRouter.createCaller({
    user: { id: 7_991_002, name: "分页验收用户", role: "user" },
    authMethod: "local",
    requestId: `${marker}-ordinary`,
    clientAddressHash: `${marker}-ordinary-ip`
  });

  t.after(async () => {
    if (insertedUserIds.length) {
      await db.delete(schema.localUsers).where(drizzle.inArray(schema.localUsers.userId, insertedUserIds));
      await db.delete(schema.users).where(drizzle.inArray(schema.users.id, insertedUserIds));
    }
    await pool.end();
  });

  for (const [index, kind] of ["admin", "local", "oauth", "display", "email"] .entries()) {
    const suffix = `${marker}-${kind}`;
    const [result] = await db.insert(schema.users).values({
      name: kind === "display" ? `${marker}-显示名称` : `分页用户 ${kind}`,
      email: `${suffix}@example.invalid`,
      role: kind === "admin" ? "admin" : "user"
    });
    const userId = Number(result.insertId);
    insertedUserIds.push(userId);
    if (kind !== "oauth") {
      await db.insert(schema.localUsers).values({
        userId,
        username: `${marker}-${kind}-account`,
        displayName: kind === "display" ? `${marker}-显示名称` : `本地用户 ${kind}`,
        email: `${suffix}-local@example.invalid`,
        role: kind === "admin" ? "admin" : "user",
        passwordHash: "pagination-test-not-used",
        status: "active",
        emailVerifiedAt: new Date()
      });
    }
  }

  const firstPage = await admin.localAuth.listUsers({ page: 1, pageSize: 2 });
  assert.equal(firstPage.page, 1);
  assert.equal(firstPage.pageSize, 2);
  assert.equal(firstPage.items.length, 2, "接口不能把全量用户返回给管理端");
  assert.ok(firstPage.total >= insertedUserIds.length);

  const secondPage = await admin.localAuth.listUsers({ page: 2, pageSize: 2 });
  assert.equal(secondPage.items.length, 2);
  assert.equal(new Set([...firstPage.items, ...secondPage.items].map((item) => item.userId)).size, 4,
    "相邻页不得重复用户");

  const keywordMatchesUsername = await admin.localAuth.listUsers({ keyword: `${marker}-local-account`, page: 1, pageSize: 50 });
  assert.equal(keywordMatchesUsername.total, 1);
  assert.equal(keywordMatchesUsername.items[0]?.username, `${marker}-local-account`);

  const keywordMatchesDisplayName = await admin.localAuth.listUsers({ keyword: `${marker}-显示名称`, page: 1, pageSize: 50 });
  assert.equal(keywordMatchesDisplayName.total, 1);
  assert.equal(keywordMatchesDisplayName.items[0]?.displayName, `${marker}-显示名称`);

  const keywordMatchesOauthEmail = await admin.localAuth.listUsers({ keyword: `${marker}-oauth@example.invalid`, page: 1, pageSize: 50 });
  assert.equal(keywordMatchesOauthEmail.total, 1);
  assert.equal(keywordMatchesOauthEmail.items[0]?.source, "oauth");

  await assert.rejects(ordinary.localAuth.listUsers({ page: 1, pageSize: 2 }), { code: "FORBIDDEN" });
  await assert.rejects(admin.localAuth.listUsers({ page: 1, pageSize: 101 }), { code: "BAD_REQUEST" });
});
