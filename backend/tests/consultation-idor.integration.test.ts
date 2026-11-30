import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("咨询会话按双用户双专家隔离，跨专家回复 404 且零副作用", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "咨询 BOLA 测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const identities = [
    { id: 986_001, name: `咨询用户甲-${marker}`, role: "user" as const },
    { id: 986_002, name: `咨询用户乙-${marker}`, role: "user" as const },
    { id: 986_003, name: `咨询专家甲-${marker}`, role: "expert" as const },
    { id: 986_004, name: `咨询专家乙-${marker}`, role: "expert" as const },
    { id: 986_005, name: `咨询管理员-${marker}`, role: "admin" as const }
  ];
  const userIds = identities.map((item) => item.id);
  const expertIds: number[] = [];
  const sessionIds: string[] = [];

  await db.insert(schema.users).values(identities.map((item) => ({
    id: item.id,
    name: item.name,
    email: `${item.id}-${marker}@example.invalid`,
    role: item.role
  })));
  for (const identity of identities.filter((item) => item.role === "expert")) {
    const [result] = await db.insert(schema.experts).values({
      userId: identity.id,
      name: identity.name,
      title: "测试专家",
      institution: "隔离测试机构",
      subject: "哲学",
      verified: true,
      isActive: true
    });
    expertIds.push(Number(result.insertId));
  }

  t.after(async () => {
    if (sessionIds.length) await db.delete(schema.chatMessages).where(drizzle.inArray(schema.chatMessages.sessionId, sessionIds));
    await db.delete(schema.notifications).where(drizzle.inArray(schema.notifications.userId, userIds));
    await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
    if (expertIds.length) await db.delete(schema.experts).where(drizzle.inArray(schema.experts.id, expertIds));
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds));
    await pool.end();
  });

  const caller = (index: number) => appRouter.createCaller({
    user: { id: identities[index]!.id, name: identities[index]!.name, role: identities[index]!.role },
    authMethod: "local" as const,
    requestId: `${marker}-${index}`,
    clientAddressHash: "consultation-idor-test"
  });
  const userA = caller(0);
  const userB = caller(1);
  const expertA = caller(2);
  const expertB = caller(3);
  const admin = caller(4);

  const consultationA = await userA.experts.consult({
    id: expertIds[0]!, topic: "研究方向指导", question: `甲的私密问题-${marker}`,
    attachments: [{ name: "研究计划.pdf", size: 2_048, type: "application/pdf" }]
  });
  const consultationB = await userB.experts.consult({
    id: expertIds[1]!, topic: "论文写作建议", question: `乙的私密问题-${marker}`, attachments: []
  });
  sessionIds.push(consultationA.sessionId, consultationB.sessionId);

  const mineA = await userA.consultations.listMine();
  assert.deepEqual(new Set(mineA.items.map((item) => item.sessionId)), new Set([consultationA.sessionId]));
  assert.equal(mineA.items.some((item) => item.content.includes("乙的私密问题")), false);
  const mineQuestion = mineA.items.find((item) => item.role === "user");
  assert.equal(mineQuestion?.consultationTopic, "研究方向指导");
  assert.deepEqual(mineQuestion?.consultationAttachments, [{ name: "研究计划.pdf", size: 2_048, type: "application/pdf" }]);
  const mineB = await userB.consultations.listMine();
  assert.deepEqual(new Set(mineB.items.map((item) => item.sessionId)), new Set([consultationB.sessionId]));

  const assignedA = await expertA.consultations.listAssigned();
  assert.deepEqual(new Set(assignedA.items.map((item) => item.sessionId)), new Set([consultationA.sessionId]));
  assert.equal(assignedA.items.some((item) => item.content.includes("乙的私密问题")), false);
  const assignedQuestion = assignedA.items.find((item) => item.role === "user");
  assert.equal(assignedQuestion?.consultationTopic, "研究方向指导");
  assert.deepEqual(assignedQuestion?.consultationAttachments, [{ name: "研究计划.pdf", size: 2_048, type: "application/pdf" }]);
  assert.deepEqual(assignedA.sessions.map((session) => ({ sessionId: session.sessionId, status: session.status })), [
    { sessionId: consultationA.sessionId, status: "awaiting_reply" }
  ]);
  const assignedB = await expertB.consultations.listAssigned();
  assert.deepEqual(new Set(assignedB.items.map((item) => item.sessionId)), new Set([consultationB.sessionId]));

  const snapshot = async () => {
    const [messages, audits, notifications] = await Promise.all([
      db.select({ id: schema.chatMessages.id, sessionId: schema.chatMessages.sessionId, role: schema.chatMessages.role, content: schema.chatMessages.content })
        .from(schema.chatMessages).where(drizzle.inArray(schema.chatMessages.sessionId, sessionIds)).orderBy(schema.chatMessages.id),
      db.select({ id: schema.auditLogs.id, action: schema.auditLogs.action, afterValue: schema.auditLogs.afterValue })
        .from(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds)).orderBy(schema.auditLogs.id),
      db.select({ id: schema.notifications.id, userId: schema.notifications.userId, title: schema.notifications.title, content: schema.notifications.content })
        .from(schema.notifications).where(drizzle.inArray(schema.notifications.userId, userIds)).orderBy(schema.notifications.id)
    ]);
    return { messages, audits, notifications };
  };
  const beforeCrossReply = await snapshot();
  await assert.rejects(expertA.consultations.reply({
    sessionId: consultationA.sessionId,
    content: `带伪造收件人字段的回复-${marker}`,
    userId: identities[1]!.id
  } as never), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "BAD_REQUEST");
    return true;
  });
  assert.deepEqual(await snapshot(), beforeCrossReply, "客户端收件人字段被拒绝时必须零副作用");

  const malformedSessionId = `expert-${expertIds[0]}-user-${identities[0]!.id}-legacy`;
  sessionIds.push(malformedSessionId);
  await db.insert(schema.chatMessages).values({
    userId: identities[0]!.id,
    sessionId: malformedSessionId,
    role: "user",
    content: `非规范历史咨询-${marker}`
  });
  const beforeMalformedReply = await snapshot();
  await assert.rejects(admin.consultations.reply({
    sessionId: malformedSessionId,
    content: `不应写入非规范会话-${marker}`
  }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "BAD_REQUEST");
    return true;
  });
  assert.deepEqual(await snapshot(), beforeMalformedReply, "解析失败的咨询回复必须零副作用");

  const beforeCrossExpertReply = await snapshot();
  await assert.rejects(expertA.consultations.reply({
    sessionId: consultationB.sessionId,
    content: `越权回复-${marker}`
  }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "NOT_FOUND");
    return true;
  });
  assert.deepEqual(await snapshot(), beforeCrossExpertReply, "跨专家拒绝后消息、审计和通知必须全部零变化");

  const ownReply = `专家甲合法回复-${marker}`;
  await expertA.consultations.reply({ sessionId: consultationA.sessionId, content: ownReply });
  const assignedAfterReply = await expertA.consultations.listAssigned();
  assert.equal(assignedAfterReply.sessions.find((session) => session.sessionId === consultationA.sessionId)?.status, "answered");
  const updatedMineA = await userA.consultations.listMine();
  assert.equal(updatedMineA.items.some((item) => item.role === "expert" && item.content === ownReply), true);
  assert.equal((await userB.consultations.listMine()).items.some((item) => item.content === ownReply), false);
  const [replyAudit] = await db.select({ afterValue: schema.auditLogs.afterValue }).from(schema.auditLogs)
    .where(drizzle.and(
      drizzle.eq(schema.auditLogs.actorId, identities[2]!.id),
      drizzle.eq(schema.auditLogs.action, "consultation.reply")
    )).limit(1);
  assert.deepEqual(replyAudit?.afterValue, {
    messageId: (replyAudit?.afterValue as { messageId?: number } | null)?.messageId,
    recipientUserId: identities[0]!.id,
    bodyChars: ownReply.length
  });
  assert.equal(JSON.stringify(replyAudit?.afterValue).includes(ownReply), false, "审计日志不得保存咨询正文");
});
