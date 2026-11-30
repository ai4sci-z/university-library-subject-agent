import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { and, asc, count, desc, eq, inArray, lte, notInArray, sql } from "drizzle-orm";
import type { Context, SessionUser } from "../src/trpc.ts";
import type { GraphBuildResult } from "../src/lib/graph-build.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("graph update integration requires the fixed 127.0.0.1:3307 test DATABASE_URL");
}

// Explicit blanks prevent backend/.env from supplying live model credentials.
for (const key of ["LLM_API_KEY", "LLM_BASE_URL", "LLM_MODEL", "OPENAI_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_API_KEY",
  "SILICONFLOW_API_KEY", "DEEPSEEK_API_KEY", "CUSTOM_LLM_API_KEY", "CUSTOM_LLM_BASE_URL", "CUSTOM_LLM_MODEL"]) process.env[key] = "";
process.env.OAUTH_ENABLED = "false";

test("SW05/12 graph update API and queue contracts use real MySQL without building graphs", { skip: !enabled, timeout: 90_000 }, async (t) => {
  const { db, pool } = await import("../src/db/client.ts");
  const { graphUpdateTasks: tasks, graphUpdateRuns: runs, graphBuilds: builds, auditLogs: audits, users } = await import("../src/db/schema.ts");
  const store = await import("../src/lib/graph-update-store.ts");
  const { graphUpdatesRouter } = await import("../src/api/graph-updates.ts");
  const { parseCsv } = await import("../src/lib/csv-parser.ts");
  t.after(() => pool.end());
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Network/model calls are forbidden in graph queue integration tests"); });

  type Run = typeof runs.$inferSelect;
  const errorCode = (code: string) => (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  };
  const taskRow = async (id: number) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
  const runRow = async (id: number) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
  const taskRuns = (id: number) => db.select().from(runs).where(eq(runs.taskId, id)).orderBy(asc(runs.id));
  const auditCount = async (action: string, id: number) => (await db.select({ value: count() }).from(audits).where(and(
    eq(audits.targetType, "graph_update"), eq(audits.targetId, String(id)), eq(audits.action, `graph_update.${action}`)
  )))[0]!.value;
  const noPrivateFields = (value: unknown) => {
    const inspect = (item: unknown) => {
      if (!item || typeof item !== "object") return;
      for (const [key, nested] of Object.entries(item)) {
        assert.ok(!["leaseOwner", "leaseExpiresAt", "requestKey", "retryRequestKey", "requestHash", "createdBy", "requestedBy"].includes(key), `DTO leaked ${key}`);
        inspect(nested);
      }
    };
    inspect(value);
  };

  async function fixture(st: TestContext) {
    const marker = `gu-${randomUUID()}`;
    const actors: SessionUser[] = [];
    const actorIds: number[] = [];
    st.after(async () => {
      if (!actorIds.length) return;
      // Children precede retry parents; every deletion is scoped to these fresh users.
      const owned = await db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.createdBy, actorIds));
      const ids = owned.map((row) => row.id);
      if (ids.length) {
        const children = await db.select({ id: runs.id }).from(runs).where(inArray(runs.taskId, ids)).orderBy(desc(runs.id));
        for (const row of children) await db.delete(runs).where(eq(runs.id, row.id));
        await db.delete(tasks).where(inArray(tasks.id, ids));
      }
      await db.delete(builds).where(inArray(builds.triggeredBy, actorIds));
      await db.delete(audits).where(inArray(audits.actorId, actorIds));
      await db.delete(users).where(inArray(users.id, actorIds));
      assert.equal((await db.select({ value: count() }).from(tasks).where(inArray(tasks.createdBy, actorIds)))[0]!.value, 0);
      assert.equal((await db.select({ value: count() }).from(runs).where(inArray(runs.requestedBy, actorIds)))[0]!.value, 0);
      assert.equal((await db.select({ value: count() }).from(audits).where(inArray(audits.actorId, actorIds)))[0]!.value, 0);
    });
    for (const [index, role] of (["admin", "admin", "user", "expert"] as const).entries()) {
      const name = `${marker}-${index}`;
      const [inserted] = await db.insert(users).values({ name, email: `${name}@example.test`, role });
      const id = Number(inserted.insertId);
      actorIds.push(id);
      actors.push({ id, name, role });
    }
    const context = (user: SessionUser | null): Context => ({ user, authMethod: user ? "local" : null, requestId: marker });
    const adminContext = { ...context(actors[0]!), user: actors[0]! };
    const api = graphUpdatesRouter.createCaller(adminContext);
    const otherApi = graphUpdatesRouter.createCaller(context(actors[1]!));
    const manual = (extra: Partial<Parameters<typeof api.create>[0]> = {}) => api.create({
      requestKey: randomUUID(), name: marker, mode: "full", trigger: "manual", ...extra
    });
    const scheduled = (extra: Partial<Parameters<typeof api.create>[0]> = {}) => manual({
      trigger: "scheduled", runAt: new Date(Date.now() + 60_000).toISOString(), ...extra
    });
    const guardQueue = async (now = new Date()) => {
      const foreignRuns = await db.select({ id: runs.id }).from(runs).where(and(
        notInArray(runs.requestedBy, actorIds), inArray(runs.status, ["queued", "running"])
      ));
      const foreignDue = await db.select({ id: tasks.id }).from(tasks).where(and(
        notInArray(tasks.createdBy, actorIds), eq(tasks.enabled, true), lte(tasks.nextRunAt, now)
      ));
      assert.deepEqual(foreignRuns, [], "Stop: another test owns pending work; never claim, cancel or clear it");
      assert.deepEqual(foreignDue, [], "Stop: another test owns due schedules; never dispatch or clear them");
    };
    const dispatch = async (now: Date) => { await guardQueue(now); return store.enqueueDueGraphUpdates(now); };
    const claim = async (owner: string = randomUUID()) => { await guardQueue(); return store.claimGraphUpdateRun(owner); };
    const fail = (id: number, code = "build_failed") => db.update(runs).set({
      status: "failed", errorCode: code, leaseOwner: null, leaseExpiresAt: null, finishedAt: new Date()
    }).where(and(eq(runs.id, id), inArray(runs.requestedBy, actorIds)));
    return { marker, actors, actorIds, context, adminContext, api, otherApi, manual, scheduled, dispatch, claim, guardQueue, fail };
  }

  await t.test("all eight procedures enforce anonymous/user/expert/admin roles without writes", async (st) => {
    const f = await fixture(st);
    const task = await f.manual();
    const [run] = await taskRuns(task.id);
    const before = await taskRow(task.id);
    const beforeRun = await runRow(run!.id);
    for (const actor of [null, f.actors[2]!, f.actors[3]!]) {
      const caller = graphUpdatesRouter.createCaller(f.context(actor));
      for (const operation of [
        () => caller.contract(), () => caller.list({}), () => caller.get({ id: task.id }),
        () => caller.create({ requestKey: randomUUID(), name: f.marker, mode: "full", trigger: "manual" }),
        () => caller.setEnabled({ id: task.id, enabled: false }), () => caller.cancel({ runId: run!.id }),
        () => caller.retry({ runId: run!.id, requestKey: randomUUID() }), () => caller.exportRun({ runId: run!.id, format: "json" })
      ]) await assert.rejects(operation, errorCode(actor ? "FORBIDDEN" : "UNAUTHORIZED"));
    }
    assert.deepEqual(await taskRow(task.id), before);
    assert.deepEqual(await runRow(run!.id), beforeRun);
    assert.equal((await db.select().from(tasks).where(inArray(tasks.createdBy, f.actorIds))).length, 1);
    assert.equal(await auditCount("create", task.id), 1);
    assert.deepEqual(await f.api.contract(), { minRepeatMinutes: 15, maxRepeatMinutes: 10_080,
      maxActiveTasks: 100, maxPendingRuns: 100, retryLimit: 3, maxAttempts: 3, timezone: "Asia/Shanghai" });
    assert.equal((await f.otherApi.get({ id: task.id })).task.id, task.id, "administrators manage the shared task queue");
  });

  await t.test("strict API inputs reject mass assignment, malformed IDs/pages and invalid execution times", async (st) => {
    const f = await fixture(st);
    const input = { requestKey: randomUUID(), name: f.marker, mode: "full" as const, trigger: "manual" as const };
    for (const value of [
      { ...input, createdBy: f.actors[1]!.id }, { ...input, enabled: true }, { ...input, leaseOwner: randomUUID() },
      { ...input, name: "bad\nname" }, { ...input, requestKey: "x" }, { ...input, name: "x".repeat(121) },
      { ...input, mode: "noop" }, { ...input, runAt: new Date().toISOString() }, { ...input, repeatMinutes: 15 },
      { ...input, trigger: "scheduled" }, { ...input, trigger: "scheduled", runAt: new Date(Date.now() - 60_000).toISOString() },
      { ...input, trigger: "scheduled", runAt: new Date(Date.now() + 368 * 86_400_000).toISOString() },
      { ...input, trigger: "scheduled", runAt: new Date(Date.now() + 60_000).toISOString(), repeatMinutes: "15" }
    ]) await assert.rejects(() => f.api.create(value as Parameters<typeof f.api.create>[0]), errorCode("BAD_REQUEST"));
    for (const value of [{ page: 0 }, { page: 1.5 }, { page: 1_000_001 }, { pageSize: 0 }, { pageSize: 21 }, { page: "1" }, { extra: true }]) {
      await assert.rejects(() => f.api.list(value as Parameters<typeof f.api.list>[0]), errorCode("BAD_REQUEST"));
    }
    for (const id of [0, -1, 1.5, 2_147_483_648, "1"]) {
      await assert.rejects(() => f.api.get({ id: id as number }), errorCode("BAD_REQUEST"));
      await assert.rejects(() => f.api.cancel({ runId: id as number }), errorCode("BAD_REQUEST"));
    }
    await assert.rejects(() => f.api.get({ id: 1, extra: true } as Parameters<typeof f.api.get>[0]), errorCode("BAD_REQUEST"));
    await assert.rejects(() => f.api.setEnabled({ id: 1, enabled: "false" as unknown as boolean }), errorCode("BAD_REQUEST"));
    await assert.rejects(() => f.api.retry({ runId: 1, requestKey: "bad" }), errorCode("BAD_REQUEST"));
    await assert.rejects(() => f.api.exportRun({ runId: 1, format: "xml" as "json" }), errorCode("BAD_REQUEST"));
    for (const operation of [() => f.api.get({ id: 2_147_483_647 }), () => f.api.cancel({ runId: 2_147_483_647 }),
      () => f.api.retry({ runId: 2_147_483_647, requestKey: randomUUID() }),
      () => f.api.exportRun({ runId: 2_147_483_647, format: "json" })]) await assert.rejects(operation, errorCode("NOT_FOUND"));
    assert.deepEqual(await db.select().from(tasks).where(inArray(tasks.createdBy, f.actorIds)), []);
    assert.deepEqual(await db.select().from(audits).where(inArray(audits.actorId, f.actorIds)), []);
  });

  await t.test("concurrent identical creates commit one task/run/audit and changed payloads conflict", async (st) => {
    const f = await fixture(st);
    const input = { requestKey: randomUUID(), name: f.marker, mode: "full" as const, trigger: "manual" as const };
    const responses = await Promise.all(Array.from({ length: 6 }, () => f.api.create(input)));
    assert.equal(new Set(responses.map((row) => row.id)).size, 1);
    const id = responses[0]!.id;
    assert.equal((await taskRuns(id)).length, 1);
    assert.equal(await auditCount("create", id), 1);
    assert.equal((await taskRow(id)).enabled, false);
    assert.equal((await taskRow(id)).nextRunAt, null);
    for (const patch of [{ name: `${f.marker}-changed` }, { mode: "incremental" as const },
      { trigger: "scheduled" as const, runAt: new Date(Date.now() + 60_000).toISOString() }]) {
      await assert.rejects(() => f.api.create({ ...input, ...patch }), errorCode("CONFLICT"));
    }
    const other = await f.otherApi.create(input);
    assert.notEqual(other.id, id, "request keys are scoped to the creating administrator");
    const delayed = { ...input, requestKey: randomUUID(), trigger: "scheduled" as const, runAt: new Date(Date.now() + 60_000).toISOString() };
    const scheduledTask = await f.api.create(delayed);
    await f.dispatch(new Date(Date.now() + 60_001));
    assert.equal((await f.api.create(delayed)).id, scheduledTask.id, "a replay is idempotent after its schedule has advanced");
    assert.equal((await taskRuns(scheduledTask.id)).length, 1);
  });

  await t.test("future and one-shot schedules honor the exact millisecond and dispatch only once", async (st) => {
    const f = await fixture(st);
    const at = new Date(Date.now() + 60_000);
    const task = await f.scheduled({ runAt: at.toISOString() });
    assert.equal((await f.dispatch(new Date(at.getTime() - 1))).queued, 0);
    assert.deepEqual(await taskRuns(task.id), []);
    assert.equal((await f.dispatch(at)).queued, 1);
    const [run] = await taskRuns(task.id);
    assert.equal(run!.scheduledFor.toISOString(), at.toISOString());
    assert.equal(run!.trigger, "scheduled");
    assert.equal(run!.status, "queued");
    assert.equal((await taskRow(task.id)).nextRunAt, null);
    assert.equal((await taskRow(task.id)).enabled, false);
    assert.equal((await f.dispatch(new Date(at.getTime() + 86_400_000))).queued, 0);
    await assert.rejects(() => f.api.setEnabled({ id: task.id, enabled: true }), errorCode("CONFLICT"));
    assert.equal(await auditCount("dispatch", run!.id), 1);
  });

  await t.test("overdue periodic work coalesces, pauses/resumes and cannot reenter while pending", async (st) => {
    const f = await fixture(st);
    const anchor = new Date(Date.now() + 60_000);
    const late = new Date(anchor.getTime() + 227 * 60_000);
    const task = await f.scheduled({ runAt: anchor.toISOString(), repeatMinutes: 15 });
    await f.api.setEnabled({ id: task.id, enabled: false });
    await f.api.setEnabled({ id: task.id, enabled: false });
    assert.equal((await f.dispatch(late)).queued, 0);
    assert.equal(await auditCount("pause", task.id), 1);
    await f.api.setEnabled({ id: task.id, enabled: true });
    await f.api.setEnabled({ id: task.id, enabled: true });
    assert.equal(await auditCount("resume", task.id), 1);
    assert.equal((await f.dispatch(late)).queued, 1);
    const [run] = await taskRuns(task.id);
    assert.equal(run!.scheduledFor.getTime(), anchor.getTime());
    assert.equal((await taskRow(task.id)).nextRunAt!.getTime(), anchor.getTime() + 240 * 60_000);
    const later = new Date(anchor.getTime() + 300 * 60_000);
    for (let index = 0; index < 3; index++) assert.equal((await f.dispatch(later)).queued, 0);
    assert.equal((await taskRuns(task.id)).length, 1);
    await f.api.cancel({ runId: run!.id });
    assert.equal((await f.dispatch(later)).queued, 1);
    assert.equal((await taskRuns(task.id)).length, 2, "elapsed intervals must not produce a catch-up storm");
    assert.equal((await taskRuns(task.id))[1]!.scheduledFor.getTime(), anchor.getTime() + 240 * 60_000);
    assert.equal((await taskRow(task.id)).nextRunAt!.getTime(), anchor.getTime() + 315 * 60_000);
  });

  await t.test("two dispatchers persist one slot and the database rejects duplicate slots", async (st) => {
    const f = await fixture(st);
    const task = await f.scheduled({ repeatMinutes: 15 });
    const at = task.runAt;
    await f.guardQueue(at);
    const dispatched = await Promise.all([store.enqueueDueGraphUpdates(at), store.enqueueDueGraphUpdates(at)]);
    assert.deepEqual(dispatched.map((row) => row.queued).sort(), [0, 1]);
    const [run] = await taskRuns(task.id);
    assert.equal(await auditCount("dispatch", run!.id), 1);
    await assert.rejects(db.insert(runs).values({ taskId: task.id, requestedBy: f.actors[0]!.id, trigger: "scheduled", scheduledFor: at }));
    assert.equal((await taskRuns(task.id)).length, 1);
  });

  await t.test("two claimers, recovery attempts and stale owners are fenced on real rows", async (st) => {
    const f = await fixture(st);
    const task = await f.manual();
    await f.guardQueue();
    const owners = [randomUUID(), randomUUID()];
    const claims = await Promise.all(owners.map((owner) => store.claimGraphUpdateRun(owner)));
    assert.equal(claims.filter(Boolean).length, 1);
    const first = claims.find((claim) => claim !== null)!;
    assert.equal(first.run.taskId, task.id);
    assert.equal(first.run.attempts, 1);
    assert.equal(first.run.leaseExpiresAt.getTime() - first.run.startedAt.getTime(), 90_000);
    assert.equal(await f.claim(), null);
    await db.transaction((tx) => store.assertGraphUpdateLease(tx, first));
    let previous = first;
    for (const attempt of [2, 3]) {
      await db.update(runs).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(eq(runs.id, first.run.id));
      await assert.rejects(db.transaction((tx) => store.assertGraphUpdateLease(tx, previous)), errorCode("CONFLICT"));
      const recovered = await f.claim(first.run.leaseOwner!);
      assert.ok(recovered);
      assert.equal(recovered.run.id, first.run.id);
      assert.equal(recovered.run.attempts, attempt);
      await assert.rejects(db.transaction((tx) => store.assertGraphUpdateLease(tx, previous)), errorCode("CONFLICT"));
      await db.transaction((tx) => store.assertGraphUpdateLease(tx, recovered));
      previous = recovered;
    }
    await db.update(runs).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(eq(runs.id, first.run.id));
    assert.equal(await f.claim(), null);
    const exhausted = await runRow(first.run.id);
    assert.equal(exhausted.status, "failed");
    assert.equal(exhausted.errorCode, "recovery_exhausted");
    assert.equal(exhausted.attempts, 3);
    assert.equal(exhausted.leaseOwner, null);
    assert.equal(exhausted.leaseExpiresAt, null);
    assert.ok(exhausted.finishedAt);
    assert.equal(await auditCount("started", first.run.id), 3);
    assert.equal(await auditCount("failed", first.run.id), 1);
  });

  await t.test("cancelled queued/running work is idempotent and its lease cannot commit", async (st) => {
    const f = await fixture(st);
    for (const state of ["queued", "running"]) {
      const task = await f.manual();
      const [run] = await taskRuns(task.id);
      const claim = state === "running" ? await f.claim() : null;
      if (claim) assert.equal(claim.run.id, run!.id);
      assert.equal((await f.api.cancel({ runId: run!.id })).status, "cancelled");
      const cancelled = await runRow(run!.id);
      await f.api.cancel({ runId: run!.id });
      assert.deepEqual(await runRow(run!.id), cancelled);
      assert.equal(cancelled.leaseOwner, null);
      assert.equal(cancelled.leaseExpiresAt, null);
      assert.equal(await auditCount("cancel", run!.id), 1);
      if (claim) {
        await assert.rejects(db.transaction(async (tx) => {
          await tx.update(tasks).set({ name: "must-roll-back" }).where(eq(tasks.id, task.id));
          await store.assertGraphUpdateLease(tx, claim);
        }), errorCode("CONFLICT"));
        assert.equal((await taskRow(task.id)).name, f.marker);
      }
      await assert.rejects(() => f.api.retry({ runId: run!.id, requestKey: randomUUID() }), errorCode("CONFLICT"));
    }
    assert.equal(await f.claim(), null);
  });

  await t.test("revoking an administrator prevents create, dispatch, claim and commit", async (st) => {
    const f = await fixture(st);
    const running = await f.manual();
    const claim = await f.claim();
    assert.ok(claim);
    const queued = await f.manual();
    const future = await f.scheduled({ repeatMinutes: 15 });
    await db.update(users).set({ role: "user" }).where(eq(users.id, f.actors[0]!.id));
    await assert.rejects(() => f.manual(), errorCode("FORBIDDEN"));
    await assert.rejects(db.transaction(async (tx) => {
      await tx.update(tasks).set({ name: "must-roll-back" }).where(eq(tasks.id, running.id));
      await store.assertGraphUpdateLease(tx, claim);
    }), errorCode("FORBIDDEN"));
    assert.equal((await taskRow(running.id)).name, f.marker);
    assert.equal(await f.claim(), null);
    const [rejected] = await taskRuns(queued.id);
    assert.equal(rejected!.status, "failed");
    assert.equal(rejected!.attempts, 0);
    assert.equal(rejected!.errorCode, "actor_unavailable");
    assert.equal((await f.dispatch(future.runAt)).queued, 0, "revoked actors create failure records, not queued work");
    const [scheduledFailure] = await taskRuns(future.id);
    assert.equal(scheduledFailure!.status, "failed");
    assert.equal(scheduledFailure!.errorCode, "actor_unavailable");
    assert.equal((await taskRow(future.id)).enabled, false);
    assert.equal((await taskRow(future.id)).nextRunAt, null);
    const audit = (await db.select().from(audits).where(and(eq(audits.action, "graph_update.dispatch"), eq(audits.targetId, String(scheduledFailure!.id)))))[0]!;
    assert.equal(audit.outcome, "failure");
    assert.equal(audit.reason, "actor_unavailable");
  });

  await t.test("retry keeps immutable parents, serializes duplicate requests and stops at three children", async (st) => {
    const f = await fixture(st);
    const task = await f.manual();
    let parent = (await taskRuns(task.id))[0]!;
    await assert.rejects(() => f.api.retry({ runId: parent.id, requestKey: randomUUID() }), errorCode("CONFLICT"));
    const originals: Run[] = [];
    for (const retryNumber of [1, 2, 3]) {
      await f.fail(parent.id);
      parent = await runRow(parent.id);
      originals.push(parent);
      const requestKey = randomUUID();
      const children = await Promise.all(Array.from({ length: 3 }, () => f.api.retry({ runId: parent.id, requestKey })));
      assert.equal(new Set(children.map((row) => row.id)).size, 1);
      const child = children[0]!;
      assert.equal(child.retryOfId, parent.id);
      assert.equal(child.retryNumber, retryNumber);
      assert.equal(child.status, "queued");
      assert.equal(child.attempts, 0);
      assert.equal(child.taskId, task.id);
      assert.equal(child.scheduledFor.getTime(), parent.scheduledFor.getTime());
      noPrivateFields(child);
      await assert.rejects(() => f.api.retry({ runId: parent.id, requestKey: randomUUID() }), errorCode("CONFLICT"));
      assert.equal(await auditCount("retry", child.id), 1);
      parent = await runRow(child.id);
    }
    await f.fail(parent.id);
    await assert.rejects(() => f.api.retry({ runId: parent.id, requestKey: randomUUID() }), errorCode("CONFLICT"));
    for (const original of originals) assert.deepEqual(await runRow(original.id), original);
    assert.equal((await taskRuns(task.id)).length, 4);
    await assert.rejects(() => f.api.cancel({ runId: parent.id }), errorCode("CONFLICT"));
  });

  await t.test("a failed periodic slot cannot retry alongside another pending occurrence", async (st) => {
    const f = await fixture(st);
    const task = await f.scheduled({ repeatMinutes: 15 });
    await f.dispatch(task.runAt);
    const [first] = await taskRuns(task.id);
    await f.fail(first!.id);
    await f.dispatch(new Date(task.runAt.getTime() + 15 * 60_000));
    const [, pending] = await taskRuns(task.id);
    await assert.rejects(() => f.api.retry({ runId: first!.id, requestKey: randomUUID() }), errorCode("CONFLICT"));
    await f.api.cancel({ runId: pending!.id });
    assert.equal((await f.api.retry({ runId: first!.id, requestKey: randomUUID() })).retryOfId, first!.id);
  });

  await t.test("global queue capacity is atomic across creators, retries and dispatchers", async (st) => {
    const f = await fixture(st);
    await f.guardQueue();
    const failedTask = await f.manual();
    const [failed] = await taskRuns(failedTask.id);
    await f.fail(failed!.id);
    const due = await f.scheduled();
    // Admission fixtures are real tasks/runs; no other user's rows are removed or changed.
    await db.insert(tasks).values(Array.from({ length: 99 }, (_, index) => ({
      name: `${f.marker}-${index}`, mode: "full" as const, trigger: "manual" as const, runAt: new Date(), enabled: false,
      createdBy: f.actors[index % 2]!.id, requestKey: randomUUID(), requestHash: "a".repeat(64)
    })));
    const fillers = await db.select().from(tasks).where(and(inArray(tasks.createdBy, f.actorIds), notInArray(tasks.id, [failedTask.id, due.id])));
    await db.insert(runs).values(fillers.map((task) => ({ taskId: task.id, requestedBy: task.createdBy, trigger: "manual" as const, scheduledFor: task.runAt })));
    const admitted = await Promise.allSettled([f.manual(), f.otherApi.create({ requestKey: randomUUID(), name: f.marker, mode: "incremental", trigger: "manual" })]);
    assert.equal(admitted.filter((result) => result.status === "fulfilled").length, 1);
    for (const result of admitted) if (result.status === "rejected") errorCode("TOO_MANY_REQUESTS")(result.reason);
    assert.equal((await db.select({ value: count() }).from(runs).where(inArray(runs.status, ["queued", "running"])))[0]!.value, 100);
    await assert.rejects(() => f.api.retry({ runId: failed!.id, requestKey: randomUUID() }), errorCode("TOO_MANY_REQUESTS"));
    assert.equal((await f.dispatch(due.runAt)).queued, 0);
    assert.equal((await taskRow(due.id)).nextRunAt!.getTime(), due.runAt.getTime(), "backpressure must not silently discard a due slot");
    const [fillerRun] = await taskRuns(fillers[0]!.id);
    await f.api.cancel({ runId: fillerRun!.id });
    const dispatches = await Promise.all([f.dispatch(due.runAt), f.dispatch(due.runAt)]);
    assert.equal(dispatches.reduce((sum, row) => sum + row.queued, 0), 1);
    assert.equal((await db.select({ value: count() }).from(runs).where(inArray(runs.status, ["queued", "running"])))[0]!.value, 100);
  });

  await t.test("enabled schedule cap includes resume and frees capacity when paused", async (st) => {
    const f = await fixture(st);
    const [baseline] = await db.select({ value: count() }).from(tasks).where(eq(tasks.enabled, true));
    assert.equal(baseline!.value, 0, "schedule capacity test needs no foreign enabled tasks");
    const paused = await f.scheduled();
    await f.api.setEnabled({ id: paused.id, enabled: false });
    const at = new Date(Date.now() + 86_400_000);
    await db.insert(tasks).values(Array.from({ length: 99 }, (_, index) => ({
      name: `${f.marker}-${index}`, mode: "full" as const, trigger: "scheduled" as const, runAt: at, nextRunAt: at,
      createdBy: f.actors[0]!.id, requestKey: randomUUID(), requestHash: "b".repeat(64)
    })));
    const race = await Promise.allSettled([f.scheduled(), f.api.setEnabled({ id: paused.id, enabled: true })]);
    assert.equal(race.filter((row) => row.status === "fulfilled").length, 1);
    for (const result of race) if (result.status === "rejected") errorCode("TOO_MANY_REQUESTS")(result.reason);
    await assert.rejects(() => f.scheduled(), errorCode("TOO_MANY_REQUESTS"));
    const [active] = await db.select().from(tasks).where(and(eq(tasks.createdBy, f.actors[0]!.id), eq(tasks.enabled, true)));
    await f.api.setEnabled({ id: active!.id, enabled: false });
    assert.equal((await f.scheduled()).enabled, true);
  });

  await t.test("list/get paginate deterministically and DTOs hide internal keys and leases", async (st) => {
    const f = await fixture(st);
    const created: number[] = [];
    for (let index = 0; index < 3; index++) created.push((await f.manual()).id);
    const globalIds = (await db.select({ id: tasks.id }).from(tasks).orderBy(desc(tasks.id))).map((row) => row.id);
    for (const page of [1, 2, 3]) {
      const listed = await f.api.list({ page, pageSize: 2 });
      assert.deepEqual(listed.items.map((row) => row.id), globalIds.slice((page - 1) * 2, page * 2));
      assert.equal(listed.total, globalIds.length);
      assert.equal(listed.page, page);
      assert.equal(listed.pageSize, 2);
      noPrivateFields(listed);
    }
    assert.deepEqual((await f.api.list({ page: 1_000_000, pageSize: 20 })).items, []);
    const claimed = await f.claim();
    assert.ok(claimed);
    const detail = await f.api.get({ id: claimed.task.id });
    assert.equal(detail.page, 1);
    assert.equal(detail.pageSize, 10);
    noPrivateFields(detail);
    assert.ok(!JSON.stringify(detail).includes(claimed.run.leaseOwner!));
    let parent = (await taskRuns(created[2]!))[0]!;
    for (let index = 0; index < 3; index++) {
      await f.fail(parent.id);
      parent = await runRow((await f.api.retry({ runId: parent.id, requestKey: randomUUID() })).id);
    }
    const expected = (await taskRuns(created[2]!)).map((row) => row.id).reverse();
    for (const page of [1, 2, 3]) {
      const result = await f.api.get({ id: created[2]!, page, pageSize: 2 });
      assert.deepEqual(result.runs.map((row) => row.id), expected.slice((page - 1) * 2, page * 2));
      assert.equal(result.total, 4);
      noPrivateFields(result);
    }
  });

  await t.test("CSV/JSON exports preserve persisted provenance and statistics without internal credentials (format fixture only)", async (st) => {
    const f = await fixture(st);
    const task = await f.manual({ name: '=HYPERLINK("https://example.test","report")' });
    const [run] = await taskRuns(task.id);
    // This explicitly seeded result tests export serialization, never claims a real graph build.
    const result: GraphBuildResult = {
      status: "active", version: 123, attemptVersion: 123, nodeCount: 11, edgeCount: 14, fingerprint: "f".repeat(64),
      stats: { nodesByType: { resource: 5, expert: 1, subject: 5 }, edgesByType: { belongs_to: 7 }, authorMatched: 1,
        authorAmbiguous: 0, authorUnmatched: 4, organizerMatched: 0, organizerUnmatched: 0 },
      updateReport: { schemaVersion: "graph-update-v1", sourceCounts: { resources: 8, experts: 2, subject_databases: 0, events: 1, frontier_news: 0 },
        processedCount: 6, failedCount: 0, changes: { nodes: { added: 3, updated: 2, deleted: 1 },
          edges: { added: 2, updated: 1, deleted: 0 }, changed: true }, validation: { valid: true, checks: [] } }
    };
    await db.update(runs).set({ status: "succeeded", attempts: 1, startedAt: new Date(), finishedAt: new Date(),
      graphVersion: result.version, result }).where(eq(runs.id, run!.id));
    const json = await f.api.exportRun({ runId: run!.id, format: "json" });
    assert.equal(json.filename, `graph-update-${run!.id}.json`);
    assert.equal(json.mimeType, "application/json; charset=utf-8");
    const document = JSON.parse(json.content);
    assert.equal(document.schemaVersion, "graph-update-export-v1");
    assert.equal(document.task.id, task.id);
    assert.equal(document.run.id, run!.id);
    assert.equal(document.run.graphVersion, 123);
    assert.equal(document.run.trigger, "manual");
    assert.equal(document.run.scheduledFor, run!.scheduledFor.toISOString());
    assert.deepEqual(document.run.result, result);
    assert.equal(document.run.failureReport, null);
    assert.ok(Number.isFinite(Date.parse(document.exportedAt)));
    noPrivateFields(document);
    const csv = await f.api.exportRun({ runId: run!.id, format: "csv" });
    assert.equal(csv.filename, `graph-update-${run!.id}.csv`);
    assert.equal(csv.mimeType, "text/csv; charset=utf-8");
    assert.ok(csv.content.startsWith("\uFEFF"));
    const rows = parseCsv(csv.content, { strictColumns: true });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.task_id, String(task.id));
    assert.equal(rows[0]!.task_name, `'${task.name}`, "spreadsheet formulas must be neutralized");
    assert.equal(rows[0]!.mode, "full");
    assert.equal(rows[0]!.run_id, String(run!.id));
    assert.equal(rows[0]!.status, "succeeded");
    assert.equal(rows[0]!.graph_version, "123");
    assert.deepEqual(JSON.parse(rows[0]!.update_report!), result.updateReport);
    assert.equal(rows[0]!.failure_report, "");
    assert.equal(await auditCount("export", run!.id), 2);
    await assert.rejects(() => f.api.cancel({ runId: run!.id }), errorCode("CONFLICT"));
    await assert.rejects(() => f.api.retry({ runId: run!.id, requestKey: randomUUID() }), errorCode("CONFLICT"));
  });

  await t.test("failed diagnostics get/JSON/CSV allowlist (serialization fixture, not a real validation failure)", async (st) => {
    const f = await fixture(st);
    const task = await f.manual();
    const [run] = await taskRuns(task.id);
    const [maximum] = await db.select({ value: sql<number>`coalesce(max(${builds.version}), 0)` }).from(builds);
    const version = Number(maximum!.value) + 1;
    const report = {
      schemaVersion: "graph-validation-failure-v1",
      sourceCounts: { experts: 2, subject_databases: 1, resources: 5, events: 0, frontier_news: 0 },
      processedCount: 6,
      violationCount: 2,
      validation: { valid: false, checks: [
        { key: "unique_nodes", passed: true, count: 0 },
        { key: "unique_relationships", passed: true, count: 0 },
        { key: "relationship_endpoints", passed: true, count: 0 },
        { key: "node_labels", passed: false, count: 2 },
        { key: "relationship_labels", passed: true, count: 0 },
        { key: "finite_node_values", passed: false, count: 3 },
        { key: "finite_relationship_values", passed: true, count: 0 }
      ] }
    };
    const privateText = "PRIVATE_DIAGNOSTIC_SQL_SOURCE_TOKEN";
    // Seed a failed ledger only to test DTO/export sanitization. Collection,
    // validation failure detection and graph construction are not exercised here.
    const [inserted] = await db.insert(builds).values({
      version, status: "failed", triggeredBy: f.actors[0]!.id, finishedAt: new Date(), error: "GRAPH_VALIDATION_FAILED",
      stats: { privateSource: privateText, failureReport: {
        ...report, sourceText: privateText, leaseOwner: privateText,
        sourceCounts: { ...report.sourceCounts, privateTable: 123 },
        validation: { ...report.validation, rawError: privateText,
          checks: report.validation.checks.map((check) => ({ ...check, evidenceText: privateText })) }
      } }
    });
    await f.fail(run!.id, "validation_failed");
    await db.update(runs).set({ graphVersion: version }).where(eq(runs.id, run!.id));
    const checkExports = async (expected: typeof report | null) => {
      const detail = await f.api.get({ id: task.id });
      const json = JSON.parse((await f.api.exportRun({ runId: run!.id, format: "json" })).content);
      const csv = parseCsv((await f.api.exportRun({ runId: run!.id, format: "csv" })).content, { strictColumns: true });
      assert.deepEqual(detail.runs[0]!.failureReport, expected);
      assert.deepEqual(json.run.failureReport, expected);
      assert.deepEqual(csv[0]!.failure_report ? JSON.parse(csv[0]!.failure_report) : null, expected);
      assert.equal(json.run.status, "failed");
      assert.equal(json.run.result, null);
      assert.equal(csv[0]!.update_report, "");
      assert.equal(csv[0]!.graph_version, String(version));
      noPrivateFields(detail);
      noPrivateFields(json);
      for (const value of [detail, json, csv]) assert.ok(!JSON.stringify(value).includes(privateText));
    };
    await checkExports(report);
    for (const invalid of [
      null, { ...report, schemaVersion: "unknown" }, { ...report, processedCount: 9 },
      { ...report, violationCount: 5 }, { ...report, sourceCounts: { ...report.sourceCounts, resources: -1 } },
      { ...report, validation: { ...report.validation, checks: Array(7).fill(report.validation.checks[0]) } },
      { ...report, validation: { ...report.validation, checks: report.validation.checks.slice(1) } }
    ]) {
      await db.update(builds).set({ stats: { failureReport: invalid, rawError: privateText } }).where(eq(builds.id, Number(inserted.insertId)));
      await checkExports(null);
    }
    assert.equal((await runRow(run!.id)).status, "failed");
    assert.equal((await runRow(run!.id)).result, null);
  });
});
