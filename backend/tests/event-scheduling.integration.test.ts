import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { MySqlDialect } from "drizzle-orm/mysql-core";

const enabled = process.env.DATABASE_URL === "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";

test("event calendar and schedule notifications share the committed public event lifecycle", { skip: !enabled }, async t => {
  const [{ appRouter }, { db, pool }, s, { and, eq, inArray }] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = `e2e-event-${randomUUID()}`;
  const userIds = [987401, 987402, 987403, 987404];
  const admin = appRouter.createCaller({ user: { id: 987400, name: "Calendar admin", role: "admin" }, authMethod: "local", requestId: marker });
  const anonymous = appRouter.createCaller({ user: null, authMethod: null, requestId: marker });
  let id: number | undefined;
  t.after(async () => {
    try {
      await db.delete(s.notifications).where(inArray(s.notifications.userId, userIds));
      if (id) { await db.delete(s.registrations).where(eq(s.registrations.eventId, id)); await db.delete(s.events).where(eq(s.events.id, id)); }
      await db.delete(s.auditLogs).where(eq(s.auditLogs.requestId, marker));
    } finally { await pool.end(); }
  });
  id = (await admin.events.create({
    title: marker, eventType: "conference", subject: "工学", location: "测试会场", organizer: "测试主办方",
    startsAt: new Date("2031-05-20T01:30:05Z"), endsAt: new Date("2031-05-20T04:00:10Z"),
    registrationDeadline: new Date("2031-05-19T15:59:59Z"), capacity: 10,
    officialUrl: "https://example.edu/events", noticeUrl: "https://example.edu/notice", registrationUrl: "https://example.edu/register",
    agenda: ["学术交流"], guests: ["测试嘉宾"], participationNotes: "测试报名", feeInfo: "免费", contactInfo: "测试服务台",
    description: "Synthetic event fixture"
  })).id;
  await db.insert(s.registrations).values(userIds.map((userId, index) => ({
    eventId: id!, userId, userName: "Fixture", userEmail: "fixture@example.invalid",
    status: (["pending", "approved", "rejected", "cancelled"] as const)[index]
  })));
  const notices = () => db.select().from(s.notifications).where(inArray(s.notifications.userId, userIds));
  const auditCount = async () => (await db.select().from(s.auditLogs).where(eq(s.auditLogs.requestId, marker))).length;
  let original = "";
  await t.test("public export is an exact calendar snapshot without registration fields", async () => {
    const result = await anonymous.events.calendar({ id: id! }); original = result.content;
    assert.match(result.content, /DTSTART:20310520T013005Z\r\nDTEND:20310520T040010Z/);
    assert.doesNotMatch(result.content, /fixture@example|userId|Fixture/);
    assert.equal((await notices()).length, 0);
    assert.equal(await auditCount(), 1);
  });
  await t.test("invalid change has zero audit and notification side effects", async () => {
    await assert.rejects(admin.events.update({ id: id!, endsAt: new Date("2030-01-01") }));
    assert.equal((await notices()).length, 0); assert.equal(await auditCount(), 1);
  });
  await t.test("failed notification rolls back an otherwise valid schedule change and its audit", async st => {
    const transaction = db.transaction.bind(db);
    let failures = 0;
    st.mock.method(db, "transaction", callback => transaction(async tx => {
      const execute = tx.execute.bind(tx);
      st.mock.method(tx, "execute", query => {
        const text = typeof query === "string" ? query : new MySqlDialect().sqlToQuery(query.getSQL()).sql;
        if (text.startsWith("insert into notifications")) { failures++; throw new Error("Synthetic event notification failure"); }
        return execute(query);
      });
      return callback(tx);
    }));
    await assert.rejects(admin.events.update({ id: id!, location: "Not committed" }));
    assert.equal(failures, 1);
    assert.equal((await notices()).length, 0);
    assert.equal(await auditCount(), 1);
    assert.equal((await anonymous.events.calendar({ id: id! })).content, original);
  });
  await t.test("reschedule notifies only active registrants once with committed Beijing time", async () => {
    const change = { id: id!, startsAt: new Date("2031-05-21T02:45:06Z"), endsAt: new Date("2031-05-21T04:00:10Z"), location: "新会场", changeNotice: "改期一天" };
    await admin.events.update(change);
    const rows = await notices();
    assert.deepEqual(rows.map(row => row.userId).sort(), userIds.slice(0, 2));
    assert.ok(rows.every(row => row.content.includes("10:45") && row.content.includes("新会场") && row.content.includes("改期一天")));
    const updated = await anonymous.events.calendar({ id: id! });
    assert.equal(updated.content.match(/UID:[^\r]+/)?.[0], original.match(/UID:[^\r]+/)?.[0]);
    assert.match(updated.content, /DTSTART:20310521T024506Z/);
    assert.ok(Number(updated.content.match(/SEQUENCE:(\d+)/)?.[1]) > Number(original.match(/SEQUENCE:(\d+)/)?.[1]));
    await admin.events.update(change);
    assert.equal((await notices()).length, 2, "unchanged replay must not duplicate notifications");
  });
  await t.test("archive hides calendar and emits no private draft content; restoration notifies active users", async () => {
    await admin.events.update({ id: id!, title: "PRIVATE DRAFT TITLE", location: "PRIVATE LOCATION", status: "draft" });
    await assert.rejects(anonymous.events.calendar({ id: id! }), (error: unknown) => (error as { code: string }).code === "NOT_FOUND");
    const rows = await notices(); assert.equal(rows.length, 4);
    assert.ok(rows.every(row => !row.content.includes("PRIVATE")));
    await admin.events.update({ id: id!, changeNotice: "PRIVATE DRAFT NOTICE" });
    assert.equal((await notices()).length, 4);
    await admin.events.update({ id: id!, title: marker, location: "新会场", changeNotice: "活动恢复", status: "published" });
    assert.equal((await notices()).length, 6);
    await admin.events.remove({ id: id! });
    assert.equal((await notices()).length, 8);
    await assert.rejects(admin.events.remove({ id: id! }));
    assert.equal((await notices()).length, 8);
    await assert.rejects(anonymous.events.calendar({ id: id! }));
    assert.equal((await db.select().from(s.registrations).where(and(eq(s.registrations.eventId, id!), inArray(s.registrations.status, ["pending", "approved"])))).length, 2);
  });
});
