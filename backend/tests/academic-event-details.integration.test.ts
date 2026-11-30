import assert from "node:assert/strict";
import { test } from "node:test";

const URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === URL;

test("学术会议基础详情以真实官网、日程、嘉宾和报名截止形成公开闭环", { skip: !enabled }, async (t) => {
  const [{ appRouter }, { db, pool }, schema, orm] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `e2e-学术活动-${Date.now()}`;
  const admin = appRouter.createCaller({ user: { id: 985001, name: "活动管理员", role: "admin" }, authMethod: "local", requestId: marker, clientAddressHash: "event-admin" });
  const publicCaller = appRouter.createCaller({ user: null, authMethod: null, requestId: marker, clientAddressHash: "event-public" });
  t.after(async () => {
    const rows = await db.select({ id: schema.events.id }).from(schema.events).where(orm.eq(schema.events.title, marker));
    if (rows.length) await db.delete(schema.registrations).where(orm.inArray(schema.registrations.eventId, rows.map((row) => Number(row.id))));
    await db.delete(schema.events).where(orm.eq(schema.events.title, marker));
    await db.delete(schema.auditLogs).where(orm.eq(schema.auditLogs.requestId, marker));
    await pool.end();
  });
  const startsAt = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
  const input = {
    title: marker, subject: "哲学", eventType: "conference" as const, location: "高校学术报告厅",
    startsAt, endsAt: new Date(startsAt.getTime() + 8 * 60 * 60 * 1000), organizer: "高校图书馆",
    coOrganizer: "哲学系", officialUrl: "https://events.example.edu/home", noticeUrl: "https://events.example.edu/notice",
    registrationUrl: "https://events.example.edu/register", materialsUrl: "https://events.example.edu/materials",
    registrationDeadline: new Date(startsAt.getTime() - 24 * 60 * 60 * 1000),
    agenda: ["09:00 开幕与主题报告", "14:00 学术研讨"], guests: ["测试主讲人 · 高校哲学系"],
    participationNotes: "面向高校师生，审核通过后凭通知参会。", feeInfo: "免费", contactInfo: "events@example.edu",
    description: "自制学术会议基础详情验收内容，不包含第三方材料。", capacity: 120
  };
  await assert.rejects(admin.events.create({ ...input, officialUrl: "http://events.example.edu" }), /HTTPS/);
  await assert.rejects(admin.events.create({ ...input, agenda: [] }), /too_small|至少/);
  await assert.rejects(admin.events.create({ ...input, registrationDeadline: new Date(startsAt.getTime() + 1_000) }), /报名截止时间/);
  const created = await admin.events.create(input);
  const detail = await publicCaller.events.byId({ id: created.id });
  assert.equal(detail.eventType, "conference");
  assert.equal(detail.officialUrl, input.officialUrl);
  assert.equal(detail.noticeUrl, input.noticeUrl);
  assert.equal(detail.registrationUrl, input.registrationUrl);
  assert.deepEqual(detail.agenda, input.agenda);
  assert.deepEqual(detail.guests, input.guests);
  assert.equal(detail.participationNotes, input.participationNotes);
  assert.ok(detail.metadataVerifiedAt instanceof Date);
});
