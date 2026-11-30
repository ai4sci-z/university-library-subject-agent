import assert from "node:assert/strict";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("专家公开 DTO 不泄露联系方式，未认证或未绑定专家不能被咨询", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "专家公开安全测试只能运行在 subject_agent_test");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = `expert-public-safety-${Date.now()}`;
  let linkedUserId: number | null = null;
  const [inserted] = await db.insert(schema.experts).values({
    name: marker,
    title: "测试职称",
    institution: "测试机构",
    subject: "哲学",
    email: `${marker}@test.invalid`,
    phone: "13800000000",
    office: "不应公开的办公室",
    publications: [],
    projects: null,
    verified: false,
    isActive: true
  });
  const expertId = Number(inserted.insertId);

  t.after(async () => {
    await db.delete(schema.chatMessages).where(drizzle.like(schema.chatMessages.sessionId, `expert-${expertId}-user-%`));
    await db.delete(schema.experts).where(drizzle.eq(schema.experts.id, expertId));
    if (linkedUserId != null) await db.delete(schema.users).where(drizzle.eq(schema.users.id, linkedUserId));
    await pool.end();
  });

  const publicCaller = appRouter.createCaller({ user: null, authMethod: null });
  const page = await publicCaller.experts.list({ keyword: marker, page: 1, pageSize: 10 });
  const listed = page.items.find((item) => item.id === expertId);
  assert.ok(listed);
  for (const privateField of ["userId", "email", "phone", "office", "verified"] as const) {
    assert.equal(Object.hasOwn(listed, privateField), false, `公开列表不得返回 ${privateField}`);
  }
  assert.equal(listed.publicationsCount, 0, "明确的空成果数组应显示真实 0");
  assert.equal(listed.projectsCount, null, "来源未提供项目字段时应保留未知状态");
  assert.equal(listed.consultationCount, 0);
  assert.equal(listed.residencyStatus, "public_unclaimed");
  assert.equal(listed.consultationAvailable, false);

  const detail = await publicCaller.experts.byId({ id: expertId });
  for (const privateField of ["userId", "email", "phone", "office", "verified"] as const) {
    assert.equal(Object.hasOwn(detail, privateField), false, `公开详情不得返回 ${privateField}`);
  }
  assert.equal(detail.publicationsCount, 0);
  assert.equal(detail.projectsCount, null);
  assert.equal(detail.residencyStatus, "public_unclaimed");
  assert.equal(detail.consultationAvailable, false);

  const userCaller = appRouter.createCaller({
    user: { id: 990099, name: "咨询安全测试用户", role: "user" },
    authMethod: "local"
  });
  const consultation = { id: expertId, topic: "研究方向指导" as const, question: "这条消息不应落库", attachments: [] };
  await assert.rejects(userCaller.experts.consult(consultation), /专家不存在或暂未开放咨询/);

  // 即使管理员将公开来源标成 verified，没有绑定真实站内账号仍然不能接收咨询。
  await db.update(schema.experts).set({ verified: true }).where(drizzle.eq(schema.experts.id, expertId));
  await assert.rejects(userCaller.experts.consult(consultation), /专家不存在或暂未开放咨询/);

  // 账号已经关联但资料核验尚未通过时，必须与“完全未入驻”明确区分，同时仍禁止咨询。
  const [linkedUser] = await db.insert(schema.users).values({
    name: `${marker}-关联账号`, email: `${marker}-linked@test.invalid`, role: "expert"
  });
  linkedUserId = Number(linkedUser.insertId);
  await db.update(schema.experts).set({ userId: linkedUserId, verified: false })
    .where(drizzle.eq(schema.experts.id, expertId));
  const pendingReview = await publicCaller.experts.byId({ id: expertId });
  assert.equal(pendingReview.residencyStatus, "claimed_pending_review");
  assert.equal(pendingReview.consultationAvailable, false);
  await assert.rejects(userCaller.experts.consult(consultation), /专家不存在或暂未开放咨询/);
  const [messageCount] = await db.select({ value: drizzle.count() }).from(schema.chatMessages)
    .where(drizzle.like(schema.chatMessages.sessionId, `expert-${expertId}-user-%`));
  assert.equal(Number(messageCount?.value ?? 0), 0);
});
