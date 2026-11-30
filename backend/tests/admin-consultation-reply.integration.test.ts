import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("管理员代回复保存真实正文、记录真实 actor，并向本人完整可见", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "管理员咨询回复测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const requestId = `admin-consultation-${marker}`;
  let userId = 0;
  let otherUserId = 0;
  let adminId = 0;
  let sessionId = "";

  t.after(async () => {
    if (sessionId) await db.delete(schema.chatMessages).where(drizzle.eq(schema.chatMessages.sessionId, sessionId));
    const userIds = [userId, otherUserId, adminId].filter((id): id is number => id > 0);
    if (userIds.length) {
      await db.delete(schema.notifications).where(drizzle.inArray(schema.notifications.userId, userIds));
    }
    if (adminId) await db.delete(schema.auditLogs).where(drizzle.and(
      drizzle.eq(schema.auditLogs.actorId, adminId),
      drizzle.eq(schema.auditLogs.requestId, requestId)
    ));
    if (userIds.length) await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds));
    await pool.end();
  });

  const [userInsert] = await db.insert(schema.users).values({
    name: `咨询用户-${marker}`,
    email: `consultation-user-${marker}@example.invalid`,
    role: "user"
  });
  userId = Number(userInsert.insertId);
  const [otherUserInsert] = await db.insert(schema.users).values({
    name: `另一位用户-${marker}`,
    email: `consultation-other-${marker}@example.invalid`,
    role: "user"
  });
  otherUserId = Number(otherUserInsert.insertId);
  const [adminInsert] = await db.insert(schema.users).values({
    name: `真实管理员-${marker}`,
    email: `consultation-admin-${marker}@example.invalid`,
    role: "admin"
  });
  adminId = Number(adminInsert.insertId);

  sessionId = `expert-987654-user-${userId}`;
  const question = `需要管理员转交专家处理的问题-${marker}`;
  await db.insert(schema.chatMessages).values({
    userId,
    sessionId,
    role: "user",
    content: question
  });

  const caller = (id: number, name: string, role: "admin" | "user") => appRouter.createCaller({
    user: { id, name, role },
    authMethod: "local",
    requestId,
    clientAddressHash: "admin-consultation-test"
  });
  const admin = caller(adminId, `真实管理员-${marker}`, "admin");
  const user = caller(userId, `咨询用户-${marker}`, "user");
  const otherUser = caller(otherUserId, `另一位用户-${marker}`, "user");
  const content = `管理员实际答复-${marker}-${"请结合本校数据库与研究方向准备下一步材料。".repeat(8)}`;

  const result = await admin.consultations.reply({ sessionId, content });
  assert.equal(result.ok, true);

  const adminList = await admin.consultations.list();
  const storedReply = adminList.items.find((item) => item.sessionId === sessionId && item.role === "expert");
  assert.equal(storedReply?.content, content, "管理员输入必须原文落入咨询消息");

  const mine = await user.consultations.listMine();
  assert.equal(mine.items.find((item) => item.role === "expert")?.content, content,
    "提问用户的个人中心 API 必须返回完整回复，不得截断");
  assert.equal((await otherUser.consultations.listMine()).items.some((item) => item.sessionId === sessionId), false,
    "其他用户不得读取该咨询");

  const [audit] = await db.select({
    actorId: schema.auditLogs.actorId,
    actorRole: schema.auditLogs.actorRole,
    afterValue: schema.auditLogs.afterValue
  }).from(schema.auditLogs).where(drizzle.and(
    drizzle.eq(schema.auditLogs.action, "consultation.reply"),
    drizzle.eq(schema.auditLogs.requestId, requestId)
  )).limit(1);
  assert.equal(audit?.actorId, adminId, "审计 actor 必须是实际管理员账号");
  assert.equal(audit?.actorRole, "admin", "审计 actorRole 必须保留 admin 角色");
  assert.deepEqual(audit?.afterValue, {
    messageId: result.id,
    recipientUserId: userId,
    bodyChars: content.length
  });
  assert.equal(JSON.stringify(audit?.afterValue).includes(content), false, "审计不得保存咨询正文");

  const [notification] = await db.select({ userId: schema.notifications.userId, title: schema.notifications.title })
    .from(schema.notifications).where(drizzle.and(
      drizzle.eq(schema.notifications.userId, userId),
      drizzle.eq(schema.notifications.notificationType, "consultation")
    )).limit(1);
  assert.equal(notification?.userId, userId);
  assert.equal(notification?.title, "专家已回复你的咨询");
});
