import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { PoolConnection, QueryOptions } from "mysql2/promise";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("Registration workflow tests require the exact isolated MySQL database on 127.0.0.1:3307");
}

test("registration ownership, lifecycle, concurrency and atomic side effects in isolated MySQL", {
  skip: !enabled,
  timeout: 90_000
}, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const external = t.mock.method(globalThis, "fetch", async () => { throw new Error("External requests forbidden"); });
  const { db, pool } = await import("../src/db/client.js");
  const schema = await import("../src/db/schema.js");
  const { registrationsRouter } = await import("../src/api/registrations.js");
  const marker = `registrations-${randomUUID()}`;
  const userIds: number[] = [];
  const eventIds: number[] = [];
  const now = Math.floor(Date.now() / 1_000) * 1_000;
  const future = new Date(now + 86_400_000);
  let failTable: "audit_logs" | "notifications" | undefined;
  let injected = 0;
  let eventLockObserver: { eventId: number; entered: () => void } | undefined;
  const inspected = new WeakSet<PoolConnection>();
  const getConnection = pool.getConnection.bind(pool);

  // Fail the actual transactional write, leaving every other statement on real MySQL.
  t.mock.method(pool, "getConnection", async () => {
    const connection = await getConnection();
    if (!inspected.has(connection)) {
      inspected.add(connection);
      const query = connection.query.bind(connection);
      t.mock.method(connection, "query", (options: string | QueryOptions, values?: Parameters<PoolConnection["query"]>[1]) => {
        const sql = typeof options === "string" ? options : options.sql;
        if (failTable && sql.toLowerCase().startsWith(`insert into \`${failTable}\``)) {
          injected++;
          throw new Error("Synthetic registration write failure");
        }
        const pending = typeof options === "string" ? query(options, values) : query(options, values);
        if (/\bfrom `events`(?:\s|$)/i.test(sql) && /\bfor update\b/i.test(sql)
          && Array.isArray(values) && values.includes(eventLockObserver?.eventId)) {
          eventLockObserver?.entered();
        }
        return pending;
      });
    }
    return connection;
  });
  t.after(async () => {
    failTable = undefined;
    try {
      if (eventIds.length) await db.delete(schema.registrations).where(inArray(schema.registrations.eventId, eventIds));
      if (eventIds.length) await db.delete(schema.events).where(inArray(schema.events.id, eventIds));
      if (userIds.length) await db.delete(schema.notifications).where(inArray(schema.notifications.userId, userIds));
      await db.delete(schema.auditLogs).where(eq(schema.auditLogs.requestId, marker));
      if (userIds.length) await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    } finally {
      await pool.end();
      assert.equal(external.mock.callCount(), 0);
      t.mock.restoreAll();
    }
  });

  async function actor(role: "user" | "expert" | "admin", name: string) {
    const [result] = await db.insert(schema.users).values({ name, email: `${marker}-${name}@example.invalid`, role });
    const id = Number(result.insertId);
    userIds.push(id);
    return { id, caller: registrationsRouter.createCaller({
      user: { id, name, role }, authMethod: "local", requestId: marker
    }) };
  }
  const a = await actor("user", "owner-a");
  const b = await actor("user", "owner-b");
  const expert = await actor("expert", "expert");
  const admin = await actor("admin", "admin");
  const anonymous = registrationsRouter.createCaller({ user: null, authMethod: null, requestId: marker });

  async function event(overrides: Partial<typeof schema.events.$inferInsert> = {}) {
    const [result] = await db.insert(schema.events).values({
      title: marker, eventType: "seminar", subject: "test", location: "Public location",
      startsAt: future, endsAt: new Date(future.getTime() + 3_600_000),
      registrationDeadline: new Date(now + 43_200_000), changeNotice: "Public schedule notice",
      status: "published", isUpcoming: true, capacity: 0, ...overrides
    });
    const id = Number(result.insertId);
    eventIds.push(id);
    return id;
  }
  async function registration(id: number) {
    const [row] = await db.select().from(schema.registrations).where(eq(schema.registrations.id, id));
    assert.ok(row);
    return row;
  }
  async function audits(id: number) {
    return db.select().from(schema.auditLogs).where(and(
      eq(schema.auditLogs.requestId, marker), eq(schema.auditLogs.targetType, "registration"),
      eq(schema.auditLogs.targetId, String(id))
    )).orderBy(asc(schema.auditLogs.id));
  }
  async function snapshot() {
    return {
      registrations: eventIds.length ? await db.select().from(schema.registrations)
        .where(inArray(schema.registrations.eventId, eventIds)).orderBy(asc(schema.registrations.id)) : [],
      audits: await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.requestId, marker)).orderBy(asc(schema.auditLogs.id)),
      notifications: await db.select().from(schema.notifications).where(inArray(schema.notifications.userId, userIds))
        .orderBy(asc(schema.notifications.id))
    };
  }
  async function unchanged(operation: () => Promise<unknown>, code: string, message?: string) {
    const before = await snapshot();
    await assert.rejects(operation(), { code, ...(message ? { message } : {}) });
    assert.deepEqual(await snapshot(), before, "Rejected requests must not change registrations, audits or notifications");
  }
  async function replay(operation: () => Promise<unknown>, expected: unknown) {
    const before = await snapshot();
    assert.deepEqual(await operation(), expected);
    assert.deepEqual(await snapshot(), before, "Idempotent retries must perform no writes");
  }
  async function queuedAtEvent(
    eventId: number,
    operations: Array<() => Promise<unknown>>,
    whileBlocked?: (holder: PoolConnection) => Promise<void>
  ) {
    const holder = await getConnection();
    const pending: Array<Promise<PromiseSettledResult<unknown>[]>> = [];
    let failure: unknown;
    try {
      await holder.beginTransaction();
      await holder.query("SELECT id FROM events WHERE id = ? FOR UPDATE", [eventId]);
      for (const operation of operations) {
        let entered!: () => void;
        const started = new Promise<void>((resolve) => { entered = resolve; });
        eventLockObserver = { eventId, entered };
        const result = Promise.allSettled([operation()]);
        pending.push(result);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            started,
            result.then(() => { throw new Error("Mutation finished before waiting for the event lock"); }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("Mutation did not reach the event lock")), 5_000);
            })
          ]);
        } finally { clearTimeout(timer); }
      }
      eventLockObserver = undefined;
      await whileBlocked?.(holder);
      await holder.commit();
    } catch (error) {
      failure = error;
      await holder.rollback();
    } finally {
      eventLockObserver = undefined;
      holder.release();
    }
    const results = (await Promise.all(pending)).flat();
    if (failure) throw failure;
    return results;
  }

  await t.test("published lookup is owner-only; anonymous, wrong-role and swapped IDs have no side effects", async () => {
    const id = await event();
    assert.deepEqual(await a.caller.byEvent({ id }), { registration: null });
    const own = await a.caller.enroll({ id, note: "Private owner note" });
    assert.deepEqual(own, { ok: true, id: own.id, status: "pending", submissionVersion: (await audits(own.id))[0]!.id });
    assert.deepEqual(await a.caller.byEvent({ id }), {
      registration: {
        id: own.id, status: "pending", reviewNote: null, reviewedAt: null,
        submissionVersion: own.submissionVersion
      }
    });
    assert.deepEqual(await b.caller.byEvent({ id }), { registration: null });
    assert.deepEqual(await b.caller.listMine(), { items: [] });
    await unchanged(() => b.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion }), "NOT_FOUND");
    await unchanged(() => admin.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion }), "NOT_FOUND");
    for (const caller of [a.caller, b.caller, expert.caller]) {
      await unchanged(() => caller.approve({ id: own.id, submissionVersion: own.submissionVersion }), "FORBIDDEN");
      await unchanged(() => caller.reject({ id: own.id, submissionVersion: own.submissionVersion, reason: "权限测试" }), "FORBIDDEN");
      await unchanged(() => caller.list(), "FORBIDDEN");
    }
    for (const operation of [
      () => anonymous.byEvent({ id }), () => anonymous.listMine(), () => anonymous.enroll({ id }),
      () => anonymous.cancel({ id: own.id, submissionVersion: own.submissionVersion }), () => anonymous.approve({ id: own.id, submissionVersion: own.submissionVersion }),
      () => anonymous.reject({ id: own.id, submissionVersion: own.submissionVersion, reason: "匿名测试" }), () => anonymous.list()
    ]) await unchanged(operation, "UNAUTHORIZED");
    await unchanged(() => a.caller.byEvent({ id: 0 }), "BAD_REQUEST");
    await unchanged(() => a.caller.cancel({ id: -1, submissionVersion: 0 }), "BAD_REQUEST");
    const missing = 2_147_483_647;
    await unchanged(() => a.caller.byEvent({ id: missing }), "NOT_FOUND");
    await unchanged(() => a.caller.cancel({ id: missing, submissionVersion: 0 }), "NOT_FOUND");
    await unchanged(() => admin.caller.approve({ id: missing, submissionVersion: 0 }), "NOT_FOUND");
    await unchanged(() => admin.caller.reject({ id: missing, submissionVersion: 0, reason: "不存在记录测试" }), "NOT_FOUND");
    const other = await b.caller.enroll({ id, userId: a.id, status: "approved" } as never);
    assert.equal((await registration(other.id)).userId, b.id);
    assert.equal((await registration(other.id)).status, "pending");
  });

  await t.test("listMine enriches published events and redacts downlisted details without hiding owned registrations", async () => {
    const id = await event();
    const own = await a.caller.enroll({ id });
    const mine = async () => (await a.caller.listMine()).items.find((item) => item.id === own.id)!;
    const published = await mine();
    assert.equal(published.submissionVersion, own.submissionVersion);
    assert.equal((await admin.caller.list()).items.find((item) => item.id === own.id)!.submissionVersion, own.submissionVersion);
    assert.equal(published.eventTitle, marker);
    assert.equal(published.eventStatus, "published");
    assert.equal(published.eventStartsAt?.getTime(), future.getTime());
    assert.equal(published.eventEndsAt?.getTime(), future.getTime() + 3_600_000);
    assert.equal(published.eventLocation, "Public location");
    assert.equal(published.eventRegistrationDeadline?.getTime(), now + 43_200_000);
    assert.equal(published.eventChangeNotice, "Public schedule notice");
    assert.equal(published.canCancel, true);
    for (const status of ["draft", "pending", "rejected", "archived"] as const) {
      await db.update(schema.events).set({ status, title: "Private revised title", location: "Private venue", changeNotice: "Private notice" })
        .where(eq(schema.events.id, id));
      await unchanged(() => a.caller.byEvent({ id }), "NOT_FOUND");
      await unchanged(() => admin.caller.byEvent({ id }), "NOT_FOUND");
      await unchanged(() => b.caller.enroll({ id }), "NOT_FOUND");
      const hidden = await mine();
      assert.equal(hidden.submissionVersion, own.submissionVersion);
      assert.equal(hidden.eventStatus, status);
      assert.notEqual(hidden.eventTitle, "Private revised title");
      for (const field of ["eventStartsAt", "eventEndsAt", "eventLocation", "eventRegistrationDeadline", "eventChangeNotice"] as const) {
        assert.equal(hidden[field], null, `${field} must not expose unpublished revisions`);
      }
      assert.equal(hidden.status, "pending", "Downlisting is not event cancellation");
      assert.equal(hidden.canCancel, true);
    }
    await a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion });
    assert.equal((await mine()).canCancel, false);
    assert.equal((await registration(own.id)).status, "cancelled");
  });

  await t.test("cancel is idempotent, frees capacity, and re-enrollment reuses the row with refreshed input", async () => {
    const id = await event({ capacity: 1 });
    const own = await a.caller.enroll({ id, note: "Original note" });
    await unchanged(() => a.caller.enroll({ id }), "CONFLICT");
    const cancelled = await a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion });
    assert.equal(cancelled.ok, true);
    await replay(() => a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion }), cancelled);
    const other = await b.caller.enroll({ id });
    await unchanged(() => a.caller.enroll({ id }), "CONFLICT");
    await b.caller.cancel({ id: other.id, submissionVersion: other.submissionVersion });
    const resubmitted = await a.caller.enroll({ id, note: "Updated note", userEmail: "updated@example.invalid" });
    assert.deepEqual(resubmitted, { ...own, submissionVersion: resubmitted.submissionVersion });
    assert.ok(resubmitted.submissionVersion > own.submissionVersion);
    assert.equal(resubmitted.submissionVersion, (await audits(own.id)).at(-1)!.id);
    const row = await registration(own.id);
    assert.equal(row.note, "Updated note");
    assert.equal(row.userEmail, "updated@example.invalid");
    assert.equal(row.status, "pending");
    assert.equal((await db.select().from(schema.registrations).where(and(
      eq(schema.registrations.eventId, id), eq(schema.registrations.userId, a.id)
    ))).length, 1);
    assert.deepEqual((await audits(own.id)).map((item) => [item.beforeValue, item.afterValue]), [
      [null, { eventId: id, status: "pending" }],
      [{ eventId: id, status: "pending" }, { eventId: id, status: "cancelled" }],
      [{ eventId: id, status: "cancelled" }, { eventId: id, status: "pending" }]
    ]);
  });

  await t.test("same decisions are idempotent; opposing decisions and rejected re-enrollment are side-effect-free conflicts", async () => {
    for (const decision of ["approve", "reject"] as const) {
      const id = await event();
      const own = await a.caller.enroll({ id });
      const before = await snapshot();
      const reviewInput = decision === "reject"
        ? { id: own.id, submissionVersion: own.submissionVersion, reason: "材料不完整" }
        : { id: own.id, submissionVersion: own.submissionVersion };
      const results = await Promise.allSettled([admin.caller[decision](reviewInput), admin.caller[decision](reviewInput)]);
      assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
      const after = await snapshot();
      assert.equal(after.notifications.length, before.notifications.length + 1);
      assert.equal(after.audits.length, before.audits.length + 1);
      const notice = after.notifications.at(-1)!;
      assert.equal(notice.userId, a.id);
      assert.equal(notice.notificationType, "event");
      const expected = { ok: true, id: own.id };
      await replay(() => admin.caller[decision](reviewInput), expected);
      const opposite = decision === "approve" ? "reject" : "approve";
      await unchanged(() => opposite === "reject"
        ? admin.caller.reject({ id: own.id, submissionVersion: own.submissionVersion, reason: "相反决定测试" })
        : admin.caller.approve({ id: own.id, submissionVersion: own.submissionVersion }), "CONFLICT");
      if (decision === "reject") {
        await unchanged(() => a.caller.enroll({ id }), "CONFLICT");
        await unchanged(() => a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion }), "CONFLICT");
        assert.equal((await a.caller.listMine()).items.find((item) => item.id === own.id)!.canCancel, false);
      } else {
        await a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion });
        assert.equal((await registration(own.id)).status, "cancelled");
        await unchanged(() => admin.caller.approve({ id: own.id, submissionVersion: own.submissionVersion }), "CONFLICT");
      }
    }
  });

  await t.test("rejection requires and persists a user-visible reason with its handling time", async () => {
    const id = await event({ title: "Reasoned registration review" });
    const own = await a.caller.enroll({ id, note: "Please review this application" });
    await unchanged(
      () => admin.caller.reject({ id: own.id, submissionVersion: own.submissionVersion }),
      "BAD_REQUEST"
    );
    await unchanged(
      () => admin.caller.reject({ id: own.id, submissionVersion: own.submissionVersion, reason: "   " } as never),
      "BAD_REQUEST"
    );
    await unchanged(
      () => admin.caller.reject({ id: own.id, submissionVersion: own.submissionVersion, reason: "x".repeat(501) }),
      "BAD_REQUEST"
    );

    const reason = "申请说明不足，请补充院系与研究方向后联系主办方。";
    await admin.caller.reject({
      id: own.id,
      submissionVersion: own.submissionVersion,
      reason
    } as never);

    const mine = (await a.caller.listMine()).items.find((item) => item.id === own.id)!;
    assert.equal(mine.status, "rejected");
    assert.equal(mine.reviewNote, reason);
    assert.ok(mine.reviewedAt instanceof Date);
    assert.equal(mine.handledAt?.getTime(), mine.reviewedAt.getTime());

    const adminRow = (await admin.caller.list()).items.find((item) => item.id === own.id)!;
    assert.equal(adminRow.reviewNote, reason);
    assert.ok(adminRow.reviewedAt instanceof Date);
    assert.equal(adminRow.handledAt?.getTime(), adminRow.reviewedAt.getTime());

    const history = await audits(own.id);
    assert.equal(history.at(-1)?.action, "registration.reject");
    assert.equal(history.at(-1)?.reason, reason);
    const notices = (await snapshot()).notifications.filter((item) => item.userId === a.id);
    assert.match(notices.at(-1)?.content ?? "", /Reasoned registration review/);
    assert.match(notices.at(-1)?.content ?? "", new RegExp(reason));

    await replay(
      () => admin.caller.reject({ id: own.id, submissionVersion: own.submissionVersion, reason: "重复处理测试" }),
      { ok: true, id: own.id }
    );
  });

  await t.test("deadline and start boundaries reject new and reactivated enrollments; cancelled retries remain idempotent", async (st) => {
    st.mock.method(Date, "now", () => now);
    for (const patch of [
      { registrationDeadline: new Date(now) }, { startsAt: new Date(now) },
      { startsAt: new Date(now - 1_000) }, { isUpcoming: false }, { endsAt: new Date(now) }
    ]) {
      const id = await event();
      const own = await a.caller.enroll({ id });
      await a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion });
      await db.update(schema.events).set(patch).where(eq(schema.events.id, id));
      await unchanged(() => b.caller.enroll({ id }), "BAD_REQUEST");
      await unchanged(() => a.caller.enroll({ id }), "BAD_REQUEST");
    }
    const id = await event();
    const own = await a.caller.enroll({ id });
    await db.update(schema.events).set({ startsAt: new Date(now) }).where(eq(schema.events.id, id));
    await unchanged(() => a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion }), "BAD_REQUEST");
    assert.equal((await a.caller.listMine()).items.find((item) => item.id === own.id)!.canCancel, false);
    await db.update(schema.events).set({ startsAt: future }).where(eq(schema.events.id, id));
    const result = await a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion });
    await db.update(schema.events).set({ startsAt: new Date(now) }).where(eq(schema.events.id, id));
    await replay(() => a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion }), result);
  });

  await t.test("approval requires an available unstarted event, but closing enrollment does not block review", async (st) => {
    st.mock.method(Date, "now", () => now);
    for (const patch of [
      { status: "archived" as const }, { status: "draft" as const }, { isUpcoming: false },
      { startsAt: new Date(now) }, { endsAt: new Date(now) }
    ]) {
      const id = await event();
      const own = await a.caller.enroll({ id });
      await db.update(schema.events).set(patch).where(eq(schema.events.id, id));
      await unchanged(() => admin.caller.approve({ id: own.id, submissionVersion: own.submissionVersion }), "CONFLICT");
      await admin.caller.reject({ id: own.id, submissionVersion: own.submissionVersion, reason: "活动已关闭" });
      assert.equal((await registration(own.id)).status, "rejected");
    }
    const id = await event();
    const own = await a.caller.enroll({ id });
    await db.update(schema.events).set({ registrationDeadline: new Date(now) }).where(eq(schema.events.id, id));
    const approved = await admin.caller.approve({ id: own.id, submissionVersion: own.submissionVersion });
    await db.update(schema.events).set({ status: "archived", startsAt: new Date(now) }).where(eq(schema.events.id, id));
    await replay(() => admin.caller.approve({ id: own.id, submissionVersion: own.submissionVersion }), approved);
  });

  await t.test("zero capacity is unlimited; simultaneous fresh and reactivated enrollments cannot oversell the last seat", async () => {
    const unlimited = await event({ capacity: 0 });
    const all = await Promise.allSettled([a, b, expert, admin].map(({ caller }) => caller.enroll({ id: unlimited })));
    assert.equal(all.filter((result) => result.status === "fulfilled").length, 4);
    for (const reactivate of [false, true]) {
      const id = await event({ capacity: 1 });
      if (reactivate) {
        const prior = await a.caller.enroll({ id });
        await a.caller.cancel({ id: prior.id, submissionVersion: prior.submissionVersion });
      }
      const before = await snapshot();
      const results = await Promise.allSettled([a.caller.enroll({ id }), b.caller.enroll({ id })]);
      assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
      const failed = results.find((result) => result.status === "rejected");
      assert.ok(failed?.status === "rejected");
      assert.equal(failed.reason.code, "CONFLICT");
      const active = await db.select().from(schema.registrations).where(and(
        eq(schema.registrations.eventId, id), inArray(schema.registrations.status, ["pending", "approved"])
      ));
      assert.equal(active.length, 1);
      const after = await snapshot();
      assert.equal(after.audits.length, before.audits.length + 1);
      assert.deepEqual(after.notifications, before.notifications);
    }
    const id = await event();
    const sameOwner = await Promise.allSettled([a.caller.enroll({ id }), a.caller.enroll({ id })]);
    assert.equal(sameOwner.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = sameOwner.find((result) => result.status === "rejected");
    assert.ok(rejected?.status === "rejected");
    assert.equal(rejected.reason.code, "CONFLICT");
  });

  await t.test("cancel and approve races serialize into a cancelled record with matching audit and notification history", async () => {
    for (const approvalFirst of [false, true]) {
      const id = await event({ capacity: 1 });
      const own = await a.caller.enroll({ id });
      const before = await snapshot();
      const operations = [() => a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion }), () => admin.caller.approve({ id: own.id, submissionVersion: own.submissionVersion })];
      if (approvalFirst) operations.reverse();
      const results = await queuedAtEvent(id, operations);
      const cancelled = results[approvalFirst ? 1 : 0]!;
      const approved = results[approvalFirst ? 0 : 1]!;
      assert.equal(cancelled.status, "fulfilled");
      assert.equal(approved.status, approvalFirst ? "fulfilled" : "rejected");
      if (approved.status === "rejected") assert.equal(approved.reason.code, "CONFLICT");
      assert.equal((await registration(own.id)).status, "cancelled");
      const history = (await audits(own.id)).slice(1);
      assert.deepEqual(history.map((item) => (item.afterValue as { status: string }).status),
        approved.status === "fulfilled" ? ["approved", "cancelled"] : ["cancelled"]);
      const after = await snapshot();
      assert.equal(after.notifications.length - before.notifications.length, approved.status === "fulfilled" ? 1 : 0);
      await b.caller.enroll({ id });
      await unchanged(() => admin.caller.approve({ id: own.id, submissionVersion: own.submissionVersion }), "CONFLICT");
    }
  });

  await t.test("concurrent duplicate cancellation and opposing admin decisions have one transition's side effects", async () => {
    const id = await event();
    const own = await a.caller.enroll({ id });
    const before = await snapshot();
    const cancellations = await queuedAtEvent(id, [
      () => a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion }), () => a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion })
    ]);
    assert.ok(cancellations.every((result) => result.status === "fulfilled"));
    const after = await snapshot();
    assert.equal(after.audits.length, before.audits.length + 1);
    assert.deepEqual(after.notifications, before.notifications);
    for (const first of ["approve", "reject"] as const) {
      const eventId = await event();
      const pending = await a.caller.enroll({ id: eventId });
      const second = first === "approve" ? "reject" : "approve";
      const beforeDecision = await snapshot();
      const [winner, loser] = await queuedAtEvent(eventId, [
        () => first === "reject"
          ? admin.caller.reject({ id: pending.id, submissionVersion: pending.submissionVersion, reason: "审核材料不完整" })
          : admin.caller.approve({ id: pending.id, submissionVersion: pending.submissionVersion }),
        () => second === "reject"
          ? admin.caller.reject({ id: pending.id, submissionVersion: pending.submissionVersion, reason: "审核材料不完整" })
          : admin.caller.approve({ id: pending.id, submissionVersion: pending.submissionVersion })
      ]);
      assert.equal(winner!.status, "fulfilled");
      assert.ok(loser?.status === "rejected");
      assert.equal(loser.reason.code, "CONFLICT");
      assert.equal((await registration(pending.id)).status, first === "approve" ? "approved" : "rejected");
      const afterDecision = await snapshot();
      assert.equal(afterDecision.audits.length, beforeDecision.audits.length + 1);
      assert.equal(afterDecision.notifications.length, beforeDecision.notifications.length + 1);
    }
  });

  await t.test("owner and event availability are revalidated after waiting for the event lock", async () => {
    const id = await event();
    const own = await a.caller.enroll({ id });
    const before = await snapshot();
    const [swapped] = await queuedAtEvent(id, [() => a.caller.cancel({ id: own.id, submissionVersion: own.submissionVersion })], async (holder) => {
      await holder.query("UPDATE registrations SET user_id = ? WHERE id = ?", [b.id, own.id]);
    });
    assert.ok(swapped?.status === "rejected");
    assert.equal(swapped.reason.code, "NOT_FOUND");
    assert.equal((await registration(own.id)).status, "pending");
    const after = await snapshot();
    assert.deepEqual(after.audits, before.audits);
    assert.deepEqual(after.notifications, before.notifications);
    assert.deepEqual(await a.caller.byEvent({ id }), { registration: null });
    assert.deepEqual(await b.caller.byEvent({ id }), {
      registration: {
        id: own.id, status: "pending", reviewNote: null, reviewedAt: null,
        submissionVersion: own.submissionVersion
      }
    });

    for (const operation of ["enroll", "approve", "cancel"] as const) {
      const eventId = await event();
      const existing = await a.caller.enroll({ id: eventId });
      const beforeChange = await snapshot();
      const [result] = await queuedAtEvent(eventId, [() => operation === "enroll" ? b.caller.enroll({ id: eventId })
        : operation === "approve" ? admin.caller.approve({ id: existing.id, submissionVersion: existing.submissionVersion }) : a.caller.cancel({ id: existing.id, submissionVersion: existing.submissionVersion })], async (holder) => {
        if (operation === "cancel") {
          await holder.query("UPDATE events SET starts_at = ? WHERE id = ?", [new Date(now - 1_000), eventId]);
        } else {
          await holder.query("UPDATE events SET status = 'archived' WHERE id = ?", [eventId]);
        }
      });
      assert.ok(result?.status === "rejected");
      assert.equal(result.reason.code, operation === "enroll" ? "NOT_FOUND" : operation === "approve" ? "CONFLICT" : "BAD_REQUEST");
      assert.deepEqual(await snapshot(), beforeChange);
    }
  });

  await t.test("notification failure rolls back each decision and its audit; retry writes once", async () => {
    for (const decision of ["approve", "reject"] as const) {
      const id = await event();
      const own = await a.caller.enroll({ id });
      const before = await snapshot();
      const priorInjected = injected;
      const reviewInput = decision === "reject"
        ? { id: own.id, submissionVersion: own.submissionVersion, reason: "报名材料不完整" }
        : { id: own.id, submissionVersion: own.submissionVersion };
      failTable = "notifications";
      try { await assert.rejects(admin.caller[decision](reviewInput)); }
      finally { failTable = undefined; }
      assert.equal(injected, priorInjected + 1, "Failure must reach the transactional notification write");
      assert.deepEqual(await snapshot(), before);
      const result = await admin.caller[decision](reviewInput);
      assert.equal((await registration(own.id)).status, decision === "approve" ? "approved" : "rejected");
      await replay(() => admin.caller[decision](reviewInput), result);
    }
  });

  await t.test("audit failure rolls back enroll, reactivate, cancel, approve and reject", async () => {
    for (const action of ["enroll", "reactivate", "cancel", "approve", "reject"] as const) {
      const id = await event();
      const own = action === "enroll" ? null : await a.caller.enroll({ id });
      if (action === "reactivate") await a.caller.cancel({ id: own!.id, submissionVersion: own!.submissionVersion });
      const operation = () => action === "enroll" || action === "reactivate" ? a.caller.enroll({ id })
        : action === "cancel" ? a.caller.cancel({ id: own!.id, submissionVersion: own!.submissionVersion })
          : action === "reject"
            ? admin.caller.reject({ id: own!.id, submissionVersion: own!.submissionVersion, reason: "报名材料不完整" })
            : admin.caller.approve({ id: own!.id, submissionVersion: own!.submissionVersion });
      const before = await snapshot();
      const priorInjected = injected;
      failTable = "audit_logs";
      try { await assert.rejects(operation()); }
      finally { failTable = undefined; }
      assert.equal(injected, priorInjected + 1);
      assert.deepEqual(await snapshot(), before);
      await operation();
    }
  });

  const staleMessage = "报名记录已更新，请刷新后重试";
  const submission = (row: { id: number; submissionVersion: number }) => ({
    id: row.id, submissionVersion: row.submissionVersion
  });
  const adminDecision = (decision: "approve" | "reject", input: { id: number; submissionVersion: number }) =>
    decision === "reject"
      ? admin.caller.reject({ ...input, reason: "报名材料不完整" })
      : admin.caller.approve(input);
  async function assertVersion(eventId: number, expected: { id: number; submissionVersion: number }) {
    const byEvent = await a.caller.byEvent({ id: eventId });
    assert.equal(byEvent.registration?.submissionVersion, expected.submissionVersion);
    assert.equal((await a.caller.listMine()).items.find((item) => item.id === expected.id)!.submissionVersion, expected.submissionVersion);
    assert.equal((await admin.caller.list()).items.find((item) => item.id === expected.id)!.submissionVersion, expected.submissionVersion);
  }

  await t.test("legacy seeded rows expose version zero until reactivation, ignoring decision and unrelated audits", async () => {
    const eventId = await event();
    const [inserted] = await db.insert(schema.registrations).values({
      eventId, userId: a.id, userName: "Legacy owner", userEmail: "legacy@example.invalid", note: "Legacy note"
    });
    const legacy = { id: Number(inserted.insertId), submissionVersion: 0 };
    await db.insert(schema.auditLogs).values([
      { action: "registration.enroll", targetType: "event", targetId: String(legacy.id), requestId: marker },
      { action: "event.update", targetType: "registration", targetId: String(legacy.id), requestId: marker }
    ]);
    await assertVersion(eventId, legacy);
    const approved = await admin.caller.approve(legacy);
    await assertVersion(eventId, legacy);
    await replay(() => admin.caller.approve(legacy), approved);
    const cancelled = await a.caller.cancel(legacy);
    await assertVersion(eventId, legacy);
    await replay(() => a.caller.cancel(legacy), cancelled);
    const current = await a.caller.enroll({ id: eventId });
    assert.equal(current.id, legacy.id);
    assert.ok(current.submissionVersion > 0);
    assert.equal(current.submissionVersion, (await audits(legacy.id)).at(-1)!.id);
    assert.equal((await registration(current.id)).note, null, "Omitted re-enrollment notes must clear the old note");
    await assertVersion(eventId, current);
    await unchanged(() => a.caller.cancel(legacy), "CONFLICT", staleMessage);
    await unchanged(() => admin.caller.approve(legacy), "CONFLICT", staleMessage);
    await unchanged(() => admin.caller.reject({ ...legacy, reason: "旧版本审核测试" }), "CONFLICT", staleMessage);
  });

  await t.test("stale cancellation cannot cancel a later submission or pass its idempotent cancelled-state check", async () => {
    const eventId = await event({ capacity: 1 });
    const initial = await a.caller.enroll({ id: eventId });
    const oldRequest = submission(initial);
    await a.caller.cancel(oldRequest);
    const current = await a.caller.enroll({ id: eventId });
    assert.equal(current.id, initial.id);
    assert.ok(current.submissionVersion > initial.submissionVersion);
    await unchanged(() => a.caller.cancel(oldRequest), "CONFLICT", staleMessage);
    await unchanged(() => b.caller.enroll({ id: eventId }), "CONFLICT");
    const result = await a.caller.cancel(submission(current));
    await unchanged(() => a.caller.cancel(oldRequest), "CONFLICT", staleMessage);
    await replay(() => a.caller.cancel(submission(current)), result);
    await assertVersion(eventId, current);
  });

  for (const decision of ["approve", "reject"] as const) {
    await t.test(`stale admin ${decision} cannot decide a new submission, including an already matching decision`, async () => {
      const eventId = await event();
      const initial = await a.caller.enroll({ id: eventId, note: "Prior submission" });
      const oldRequest = submission(initial);
      if (decision === "approve") await admin.caller.approve(oldRequest);
      await a.caller.cancel(oldRequest);
      const current = await a.caller.enroll({ id: eventId, note: "New submission" });
      await unchanged(() => adminDecision(decision, oldRequest), "CONFLICT", staleMessage);
      assert.equal((await registration(current.id)).status, "pending");
      const result = await adminDecision(decision, submission(current));
      await unchanged(() => adminDecision(decision, oldRequest), "CONFLICT", staleMessage);
      await replay(() => adminDecision(decision, submission(current)), result);
      await assertVersion(eventId, current);
    });
  }

  await t.test("a stale mutation queued behind re-enrollment checks the new version after acquiring the event lock", async () => {
    for (const action of ["cancel", "approve", "reject"] as const) {
      const eventId = await event();
      const initial = await a.caller.enroll({ id: eventId });
      const stale = submission(initial);
      await a.caller.cancel(stale);
      const before = await snapshot();
      const [reenrolled, rejected] = await queuedAtEvent(eventId, [
        () => a.caller.enroll({ id: eventId }),
        () => action === "cancel" ? a.caller.cancel(stale) : adminDecision(action, stale)
      ]);
      assert.equal(reenrolled?.status, "fulfilled");
      assert.ok(rejected?.status === "rejected");
      assert.equal(rejected.reason.code, "CONFLICT");
      assert.equal(rejected.reason.message, staleMessage);
      assert.equal((await registration(initial.id)).status, "pending");
      const after = await snapshot();
      assert.equal(after.audits.length, before.audits.length + 1, "Only the reactivation writes an audit");
      assert.deepEqual(after.notifications, before.notifications);
      assert.equal(after.registrations.length, before.registrations.length);
      const current = (await a.caller.byEvent({ id: eventId })).registration!;
      assert.ok(current.submissionVersion > stale.submissionVersion);
      await assertVersion(eventId, current);
    }
  });

  await t.test("rapid same-second resubmissions use distinct audit IDs and reject every older duplicate request", async (st) => {
    st.mock.method(Date, "now", () => now);
    const eventId = await event();
    let current = await a.caller.enroll({ id: eventId });
    const oldRequests: Array<ReturnType<typeof submission>> = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      const oldRequest = submission(current);
      await admin.caller.approve(oldRequest);
      await a.caller.cancel(oldRequest);
      oldRequests.push(oldRequest);
      current = await a.caller.enroll({ id: eventId });
      assert.ok(current.submissionVersion > oldRequest.submissionVersion);
      // Force timestamp collisions even if the test runner crosses a MySQL second boundary.
      await db.update(schema.auditLogs).set({ createdAt: new Date(now) }).where(and(
        eq(schema.auditLogs.requestId, marker), eq(schema.auditLogs.targetType, "registration"),
        eq(schema.auditLogs.targetId, String(current.id))
      ));
      const history = await audits(current.id);
      assert.ok(history.every((item) => item.createdAt.getTime() === now));
      assert.equal(current.submissionVersion, history.at(-1)!.id);
      for (const stale of oldRequests) {
        await unchanged(() => a.caller.cancel(stale), "CONFLICT", staleMessage);
        await unchanged(() => admin.caller.approve(stale), "CONFLICT", staleMessage);
        await unchanged(() => admin.caller.reject({ ...stale, reason: "旧版本审核测试" }), "CONFLICT", staleMessage);
      }
      await assertVersion(eventId, current);
    }
  });

  await t.test("decision and cancellation inputs require an exact nonnegative submission version and reject privileged fields", async () => {
    const eventId = await event();
    const current = await a.caller.enroll({ id: eventId });
    const valid = submission(current);
    const operations = [
      { run: (input: typeof valid) => a.caller.cancel(input) },
      { run: (input: typeof valid) => admin.caller.approve(input) },
      { run: (input: typeof valid) => admin.caller.reject({ ...input, reason: "输入校验" }) }
    ] as const;
    for (const operation of operations) {
      for (const invalid of [
        { id: current.id }, { ...valid, submissionVersion: -1 }, { ...valid, submissionVersion: 0.5 },
        { ...valid, submissionVersion: String(valid.submissionVersion) }, { ...valid, submissionVersion: null },
        { ...valid, userId: b.id }, { ...valid, ownerId: b.id }, { ...valid, role: "admin" },
        { ...valid, status: "approved" }, { ...valid, eventId }, { ...valid, verified: true }
      ]) await unchanged(() => operation.run(invalid as never), "BAD_REQUEST");
      await unchanged(() => operation.run({ ...valid, submissionVersion: 0 }), "CONFLICT", staleMessage);
      await unchanged(() => operation.run({ ...valid, submissionVersion: valid.submissionVersion + 1 }), "CONFLICT", staleMessage);
    }
    const oversizedEmail = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(40)}.invalid`;
    await unchanged(() => b.caller.enroll({ id: eventId, userEmail: oversizedEmail }), "BAD_REQUEST");
  });
});
