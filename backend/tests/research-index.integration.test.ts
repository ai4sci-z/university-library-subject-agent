import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { SessionUser } from "../src/trpc.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("SW08 durable indexes use real isolated persistence, ACL and lease fencing (protocol vectors only)", { skip: !enabled, timeout: 120_000 }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const { db, pool } = await import("../src/db/client.ts");
  const schema = await import("../src/db/schema.ts");
  const { and, eq, asc } = await import("drizzle-orm");
  const store = await import("../src/lib/research-index-store.ts");
  const { runOneResearchIndex } = await import("../src/lib/research-index-worker.ts");
  const { createResearchIndexFixture, indexTestConfig: config, heldIndexFetch, indexProtocolResponse } = await import("./fixtures/research-index-fixture.ts");
  t.after(async () => { await pool.end(); });
  const successFetch: typeof fetch = async (_url, init) => indexProtocolResponse(init);
  const run = (runId: number, fetcher: typeof fetch = successFetch) => runOneResearchIndex({ runId, config, dependencies: { fetch: fetcher } });
  const enqueue = (f: Awaited<ReturnType<typeof createResearchIndexFixture>>, actor = f.owner, requestKey = randomUUID()) =>
    store.enqueueResearchIndexes({ ...f.scope, requestKey }, actor, config);
  async function readJob(id: number) {
    const [job] = await db.select().from(schema.researchIndexJobs).where(eq(schema.researchIndexJobs.id, id));
    assert.ok(job);
    return job;
  }
  async function expire(id: number) {
    await db.update(schema.researchIndexJobs).set({ leaseExpiresAt: new Date(Date.now() - 60_000) }).where(eq(schema.researchIndexJobs.id, id));
  }
  function assertPublic(value: unknown) {
    const text = JSON.stringify(value);
    assert.doesNotMatch(text, /leaseOwner|leaseExpiresAt|requestKey|configHash|spaceHash|activeKey|cursorChunkId|storageKey|apiKey|baseUrl|errorCode/);
    for (const secret of [config.baseUrl, config.apiKey, config.model, "RAW_PROVIDER_SECRET", "private-index/"]) {
      assert.ok(!text.includes(secret), `public output leaked ${secret}`);
    }
  }

  await t.test("simultaneous request replay and cross-actor active dedupe create one job and one audit event", async (st) => {
    const f = await createResearchIndexFixture(st);
    const requestKey = randomUUID();
    const [first, replay] = await Promise.all([enqueue(f, f.owner, requestKey), enqueue(f, f.owner, requestKey)]);
    assert.equal(first.items.length, 1);
    assert.deepEqual(replay, first);
    const [ownerRetry, editorRetry] = await Promise.all([enqueue(f), enqueue(f, f.editor)]);
    assert.equal(ownerRetry.items[0]!.id, first.items[0]!.id);
    assert.equal(editorRetry.items[0]!.id, first.items[0]!.id);
    assert.equal((await f.jobs()).length, 1);
    const audit = await db.select().from(schema.auditLogs).where(and(
      eq(schema.auditLogs.targetType, "research_index"), eq(schema.auditLogs.targetId, String(first.items[0]!.id))
    ));
    assert.deepEqual(audit.map((row) => row.action), ["research_index.enqueue"]);
    await assert.rejects(store.enqueueResearchIndexes({ ...f.scope, requestKey }, f.owner, { ...config, modelVersion: "changed" }), { code: "CONFLICT" });
    assertPublic(first);
  });

  await t.test("batch builds persist all source chunks, retry reuses vectors, and ingestion stays immutable", async (st) => {
    const f = await createResearchIndexFixture(st);
    await f.addSource(["another source chunk"]);
    const before = await db.select().from(schema.researchIngestionJobs).where(eq(schema.researchIngestionJobs.projectId, f.projectId));
    const first = await enqueue(f);
    assert.equal(first.items.length, 2);
    let calls = 0;
    for (const item of first.items) {
      assert.equal((await run(item.id, async (_url, init) => { calls += 1; return indexProtocolResponse(init); })).status, "completed");
      const job = await readJob(item.id);
      assert.equal(job.processedChunks, job.totalChunks);
      assert.equal(job.embeddedChunks, job.totalChunks);
      assert.equal(job.reusedChunks, 0);
      assert.equal(job.failedChunks, 0);
      assert.equal(job.activeKey, null);
      assert.equal(job.leaseOwner, null);
      assert.ok(job.completedAt);
    }
    assert.equal(calls, 3, "three bounded protocol batches cover four chunks across two sources");
    const rows = await f.embeddings();
    assert.equal(rows.length, 4);
    assert.ok(rows.every((row) => row.status === "ready" && row.dimensions === 3));
    const rebuilt = await enqueue(f);
    let unexpectedCalls = 0;
    for (const item of rebuilt.items) {
      assert.equal((await run(item.id, async () => { unexpectedCalls += 1; throw new Error("reuse must not dispatch"); })).status, "completed");
      const job = await readJob(item.id);
      assert.equal(job.reusedChunks, job.totalChunks);
      assert.equal(job.embeddedChunks, 0);
    }
    assert.equal(unexpectedCalls, 0);
    assert.deepEqual(await f.embeddings(), rows, "reuse must not rewrite successful embedding rows");
    assert.deepEqual(await db.select().from(schema.researchIngestionJobs).where(eq(schema.researchIngestionJobs.projectId, f.projectId)), before);
  });

  await t.test("partial upstream failure is durable and sanitized; a new job rebuilds only failed chunks", async (st) => {
    const f = await createResearchIndexFixture(st);
    const requestKey = randomUUID();
    const first = (await enqueue(f, f.owner, requestKey)).items[0]!;
    let calls = 0;
    const outcome = await run(first.id, async (_url, init) => {
      calls += 1;
      return calls === 1 ? indexProtocolResponse(init) : new Response(`RAW_PROVIDER_SECRET ${config.apiKey} ${config.baseUrl}`, { status: 503 });
    });
    assert.equal(outcome.status, "failed");
    assert.equal(calls, 2);
    const failed = await readJob(first.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.errorCode, "server_error");
    assert.equal(failed.processedChunks, 3);
    assert.equal(failed.embeddedChunks, 2);
    assert.equal(failed.failedChunks, 1);
    assert.equal(failed.cursorChunkId, f.source.chunkIds[2]);
    assert.equal(failed.activeKey, null);
    assert.equal(failed.leaseOwner, null);
    assert.equal(failed.leaseExpiresAt, null);
    assert.ok(failed.completedAt, "failed progress, cursor and terminal state must all be durable together");
    const rows = (await f.embeddings()).sort((a, b) => a.chunkId - b.chunkId);
    assert.deepEqual(rows.map((row) => row.status), ["ready", "ready", "failed"]);
    assert.equal(rows[2]!.embedding, null);
    assert.doesNotMatch(JSON.stringify(rows), /RAW_PROVIDER_SECRET|index-fixture-not-a-real-key|index-protocol\.invalid/);
    const replay = await enqueue(f, f.owner, requestKey);
    assert.equal(replay.items[0]!.id, first.id, "replaying a failed request is not an implicit retry");
    assert.equal(replay.items[0]!.status, "failed");
    assertPublic(await store.listResearchIndexJobs(f.scope));
    const retried = (await enqueue(f)).items[0]!;
    assert.notEqual(retried.id, first.id);
    const dispatched: string[] = [];
    assert.equal((await run(retried.id, async (_url, init) => {
      dispatched.push(...JSON.parse(String(init?.body)).input);
      return indexProtocolResponse(init);
    })).status, "completed");
    assert.equal(dispatched.length, 1);
    assert.match(dispatched[0]!, /index chunk three/);
    const ready = (await f.embeddings()).sort((a, b) => a.chunkId - b.chunkId);
    assert.deepEqual(ready.slice(0, 2), rows.slice(0, 2));
    assert.deepEqual(ready.map((row) => row.id), rows.map((row) => row.id));
    assert.ok(ready.every((row) => row.status === "ready" && row.errorCode === null && row.errorMessage === null));
    const done = await readJob(retried.id);
    assert.deepEqual([done.processedChunks, done.embeddedChunks, done.reusedChunks, done.failedChunks], [3, 1, 2, 0]);
    const audit = await db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.targetType, "research_index"), eq(schema.auditLogs.targetId, String(first.id))));
    assert.equal(audit.filter((row) => row.action === "research_index.failed").length, 1);
    assert.doesNotMatch(JSON.stringify(audit), /RAW_PROVIDER_SECRET|index-fixture-not-a-real-key|index-protocol\.invalid/);
  });

  for (const crashState of ["failed-count", "incomplete-progress"] as const) {
    await t.test(`a recovered cursor at end with ${crashState} cannot be marked completed`, async (st) => {
      const f = await createResearchIndexFixture(st);
      const queued = (await enqueue(f)).items[0]!;
      const claimed = await store.claimResearchIndex("pre-crash-worker", queued.id);
      assert.ok(claimed);
      // Model a crash snapshot with cursor advancement but no successful terminal commit.
      await db.update(schema.researchIndexJobs).set({
        cursorChunkId: f.source.chunkIds.at(-1)!, processedChunks: crashState === "failed-count" ? 3 : 2,
        embeddedChunks: 2, failedChunks: crashState === "failed-count" ? 1 : 0
      }).where(eq(schema.researchIndexJobs.id, claimed.id));
      const before = await readJob(claimed.id);
      await assert.rejects(store.finishResearchIndex(claimed, "completed"), /Index progress is incomplete/);
      assert.deepEqual(await readJob(claimed.id), before, "completion guard must not partially mutate terminal fields");
      await expire(claimed.id);
      let calls = 0;
      const recovered = await run(claimed.id, async () => { calls += 1; throw new Error("cursor is already at end"); });
      assert.equal(recovered.status, "failed");
      const after = await readJob(claimed.id);
      assert.equal(after.attempt, 2);
      assert.equal(after.status, "failed");
      assert.equal(after.processedChunks, before.processedChunks);
      assert.equal(after.failedChunks, before.failedChunks);
      assert.equal(after.errorCode, "build_failed");
      assert.equal(after.activeKey, null);
      assert.equal(calls, 0);
      const audit = await db.select().from(schema.auditLogs).where(and(
        eq(schema.auditLogs.targetType, "research_index"), eq(schema.auditLogs.targetId, String(claimed.id))
      ));
      assert.ok(!audit.some((row) => row.action === "research_index.completed"));
    });
  }

  await t.test("malformed embedding protocol response is a failed job rather than successful empty output", async (st) => {
    const f = await createResearchIndexFixture(st, ["single fragment"]);
    const job = (await enqueue(f)).items[0]!;
    assert.equal((await run(job.id, async () => Response.json({ data: [], error: "RAW_PROVIDER_SECRET" }))).status, "failed");
    assert.equal((await readJob(job.id)).errorCode, "bad_response");
    const rows = await f.embeddings();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "failed");
    assert.equal(rows[0]!.embedding, null);
    assertPublic(await store.listResearchIndexJobs(f.scope));
  });

  await t.test("simultaneous claims have one winner and an unexpired lease cannot be stolen", async (st) => {
    const f = await createResearchIndexFixture(st);
    const job = (await enqueue(f)).items[0]!;
    const claims = await Promise.all([store.claimResearchIndex("worker-a", job.id), store.claimResearchIndex("worker-b", job.id)]);
    const winners = claims.filter((item) => item !== null);
    assert.equal(winners.length, 1);
    assert.equal(winners[0]!.attempt, 1);
    assert.equal(await store.claimResearchIndex("worker-c", job.id), null);
    await db.transaction((tx) => store.assertResearchIndexLease(tx, winners[0]!));
  });

  for (const responseKind of ["success", "failure"] as const) {
    await t.test(`cancellation fences an in-flight ${responseKind} response and preserves already committed batches`, async (st) => {
      const f = await createResearchIndexFixture(st);
      const job = (await enqueue(f)).items[0]!;
      const held = heldIndexFetch(responseKind === "failure" ? () => new Response("RAW_PROVIDER_SECRET", { status: 503 }) : indexProtocolResponse);
      let calls = 0;
      const running = run(job.id, async (url, init) => {
        calls += 1;
        return calls === 1 ? indexProtocolResponse(init) : held.fetch(url, init);
      });
      try {
        await held.waitUntilDispatched();
        const current = await readJob(job.id);
        assert.equal(current.processedChunks, 2);
        await assert.rejects(store.cancelResearchIndex({ projectId: f.projectId, jobId: job.id, expectedVersion: job.version }, f.owner), { code: "CONFLICT" });
        await store.cancelResearchIndex({ projectId: f.projectId, jobId: job.id, expectedVersion: current.version }, f.owner);
        held.release();
        assert.equal((await running).status, "lease_lost");
        const persisted = await readJob(job.id);
        assert.equal(persisted.status, "cancelled");
        assert.equal(persisted.errorCode, "cancelled");
        assert.deepEqual([persisted.processedChunks, persisted.embeddedChunks, persisted.failedChunks], [2, 2, 0]);
        const rows = await f.embeddings();
        assert.deepEqual(rows.map((row) => row.chunkId).sort((a, b) => a - b), f.source.chunkIds.slice(0, 2));
        assert.ok(rows.every((row) => row.status === "ready"));
        assertPublic(await store.listResearchIndexJobs(f.scope));
      } finally { held.release(); await running; }
    });
  }

  for (const change of ["member-removed", "member-demoted", "account-disabled", "project-archived", "corpus-archived", "object-revoked", "head-changed"] as const) {
    await t.test(`${change} after dispatch prevents vector persistence`, async (st) => {
      const f = await createResearchIndexFixture(st, ["private fragment"]);
      const job = (await enqueue(f, f.editor)).items[0]!;
      const held = heldIndexFetch();
      const running = run(job.id, held.fetch);
      try {
        await held.waitUntilDispatched();
        if (change === "member-removed") await db.delete(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, f.editor.id)));
        if (change === "member-demoted") await db.update(schema.projectMembers).set({ role: "viewer" }).where(and(eq(schema.projectMembers.projectId, f.projectId), eq(schema.projectMembers.userId, f.editor.id)));
        if (change === "account-disabled") await db.update(schema.localUsers).set({ status: "disabled" }).where(eq(schema.localUsers.userId, f.editor.id));
        if (change === "project-archived") await db.update(schema.researchProjects).set({ status: "archived" }).where(eq(schema.researchProjects.id, f.projectId));
        if (change === "corpus-archived") await db.update(schema.researchCorpora).set({ status: "archived" }).where(eq(schema.researchCorpora.id, f.corpusId));
        if (change === "object-revoked") await db.update(schema.researchSourceObjects).set({ revokedAt: new Date() }).where(eq(schema.researchSourceObjects.id, f.source.objectId));
        if (change === "head-changed") await f.source.replaceHead();
        held.release();
        assert.equal((await running).status, "failed");
        assert.deepEqual(await f.embeddings(), [], "the held provider response must not write ready or failed rows");
        const persisted = await readJob(job.id);
        assert.equal(persisted.errorCode, ["corpus-archived", "object-revoked", "head-changed"].includes(change) ? "source_changed" : "access_changed");
        assert.equal(persisted.processedChunks, 0);
        assertPublic(await store.listResearchIndexJobs(f.scope));
      } finally { held.release(); await running; }
    });
  }

  await t.test("expired in-flight worker cannot overwrite successor vectors or complete the successor attempt", async (st) => {
    const f = await createResearchIndexFixture(st);
    const job = (await enqueue(f)).items[0]!;
    const held = heldIndexFetch();
    let calls = 0;
    const oldWorker = runOneResearchIndex({ owner: "old-worker", runId: job.id, config, dependencies: {
      fetch: async (url, init) => ++calls === 1 ? indexProtocolResponse(init) : held.fetch(url, init)
    } });
    try {
      await held.waitUntilDispatched();
      const oldLease = await readJob(job.id);
      assert.equal(oldLease.processedChunks, 2);
      assert.equal(oldLease.cursorChunkId, f.source.chunkIds[1]);
      await expire(job.id);
      let takeoverCalls = 0;
      const replacement = await runOneResearchIndex({ owner: "new-worker", runId: job.id, config,
        dependencies: { fetch: async (_url, init) => { takeoverCalls += 1; return indexProtocolResponse(init, [0.2, 1, 0.75]); } } });
      assert.equal(replacement.status, "completed");
      const finished = await readJob(job.id);
      assert.equal(finished.attempt, 2);
      assert.equal(takeoverCalls, 1, "takeover resumes the persisted cursor rather than rebuilding earlier batches");
      assert.deepEqual([finished.processedChunks, finished.embeddedChunks, finished.reusedChunks, finished.failedChunks], [3, 3, 0, 0]);
      const vectors = (await f.embeddings()).sort((a, b) => a.chunkId - b.chunkId);
      assert.deepEqual(vectors[2]!.embedding, [0.2, 1, 0.75]);
      await assert.rejects(db.transaction((tx) => store.assertResearchIndexLease(tx, oldLease)), { code: "lease_lost" });
      assert.equal(await store.finishResearchIndex(oldLease, "failed", "build_failed"), false);
      held.release();
      assert.equal((await oldWorker).status, "lease_lost");
      assert.deepEqual((await f.embeddings()).sort((a, b) => a.chunkId - b.chunkId), vectors);
      assert.deepEqual(await readJob(job.id), finished);
    } finally { held.release(); await oldWorker; }
  });

  await t.test("lease expiration alone rejects a late response; a later worker resumes the job", async (st) => {
    const f = await createResearchIndexFixture(st, ["expired chunk"]);
    const job = (await enqueue(f)).items[0]!;
    const held = heldIndexFetch();
    const running = run(job.id, held.fetch);
    try {
      await held.waitUntilDispatched();
      await expire(job.id);
      held.release();
      assert.equal((await running).status, "lease_lost");
      assert.deepEqual(await f.embeddings(), []);
      assert.equal((await readJob(job.id)).status, "running", "expired lease remains claimable");
      assert.equal((await run(job.id)).status, "completed");
      assert.equal((await readJob(job.id)).attempt, 2);
    } finally { held.release(); await running; }
  });

  await t.test("crash recovery attempt limit becomes terminal and allows a fresh explicit retry", async (st) => {
    const f = await createResearchIndexFixture(st, ["bounded recovery"]);
    const job = (await enqueue(f)).items[0]!;
    for (let attempt = 1; attempt <= store.INDEX_MAX_ATTEMPTS; attempt += 1) {
      const claimed = await store.claimResearchIndex(`crash-${attempt}`, job.id);
      assert.ok(claimed);
      assert.equal(claimed.attempt, attempt);
      await expire(job.id);
      await assert.rejects(db.transaction((tx) => store.assertResearchIndexLease(tx, claimed)), { code: "lease_lost" });
    }
    assert.deepEqual(await Promise.all([
      store.claimResearchIndex("beyond-limit-a", job.id),
      store.claimResearchIndex("beyond-limit-b", job.id)
    ]), [null, null]);
    const exhausted = await readJob(job.id);
    assert.equal(exhausted.status, "failed");
    assert.equal(exhausted.errorCode, "max_attempts");
    assert.equal(exhausted.attempt, store.INDEX_MAX_ATTEMPTS);
    assert.equal(exhausted.activeKey, null);
    assert.equal(exhausted.leaseOwner, null);
    assert.ok(exhausted.completedAt);
    const terminalAudits = () => db.select().from(schema.auditLogs).where(and(
      eq(schema.auditLogs.targetType, "research_index"), eq(schema.auditLogs.targetId, String(job.id)),
      eq(schema.auditLogs.action, "research_index.failed")
    ));
    const recorded = await terminalAudits();
    assert.equal(recorded.length, 1, "exhausted recovery must create exactly one durable failure audit");
    assert.equal(recorded[0]!.actorId, null);
    assert.equal(recorded[0]!.actorRole, "system");
    assert.equal(recorded[0]!.outcome, "failure");
    assert.equal(recorded[0]!.reason, "max_attempts");
    assert.equal(await store.claimResearchIndex("repeat-poll", job.id), null);
    assert.deepEqual(await terminalAudits(), recorded, "later polls must not duplicate terminal auditing");
    assertPublic(await store.listResearchIndexJobs(f.scope));
    const retried = (await enqueue(f)).items[0]!;
    assert.notEqual(retried.id, job.id);
    assert.equal((await run(retried.id)).status, "completed");
  });

  await t.test("exhausted recovery rolls back its terminal state when real audit SQL fails", async (st) => {
    const f = await createResearchIndexFixture(st, ["audit rollback"]);
    const job = (await enqueue(f)).items[0]!;
    await store.claimResearchIndex("crashed-before-audit", job.id);
    await db.update(schema.researchIndexJobs).set({ attempt: store.INDEX_MAX_ATTEMPTS })
      .where(eq(schema.researchIndexJobs.id, job.id));
    await expire(job.id);
    const before = await readJob(job.id);
    const getConnection = pool.getConnection.bind(pool);
    let injected = 0;
    const connections = st.mock.method(pool, "getConnection", async () => {
      const connection = await getConnection();
      const query = connection.query.bind(connection);
      st.mock.method(connection, "query", async (options: any, values: any) => {
        const statement = typeof options === "string" ? options : options.sql;
        if (statement.startsWith("insert into `audit_logs`") && injected === 0) {
          injected += 1;
          return query("SELECT Q47_AUDIT_FAILURE FROM research_index_jobs LIMIT 1");
        }
        return query(options, values);
      });
      return connection;
    });
    try {
      await assert.rejects(store.claimResearchIndex("exhausted-audit-fails", job.id));
      assert.equal(injected, 1, "failure must reach the real MySQL audit query");
    } finally { connections.mock.restore(); }
    assert.deepEqual(await readJob(job.id), before, "terminal fields and lease must roll back together");
    assert.equal(await store.claimResearchIndex("exhausted-audit-recovers", job.id), null);
    const terminal = await readJob(job.id);
    assert.equal(terminal.status, "failed");
    assert.equal(terminal.errorCode, "max_attempts");
    const audits = await db.select().from(schema.auditLogs).where(and(
      eq(schema.auditLogs.targetType, "research_index"), eq(schema.auditLogs.targetId, String(job.id)),
      eq(schema.auditLogs.action, "research_index.failed")
    ));
    assert.equal(audits.length, 1);
    assert.equal(audits[0]!.reason, "max_attempts");
    assert.deepEqual(await f.embeddings(), []);
  });

  await t.test("deadline and config drift fail before dispatch and retain no fabricated vectors", async (st) => {
    const f = await createResearchIndexFixture(st);
    const expired = (await enqueue(f)).items[0]!;
    await store.claimResearchIndex("crashed", expired.id);
    await db.update(schema.researchIndexJobs).set({ startedAt: new Date(Date.now() - store.INDEX_DEADLINE_MS - 60_000) }).where(eq(schema.researchIndexJobs.id, expired.id));
    await expire(expired.id);
    let calls = 0;
    const noFetch: typeof fetch = async () => { calls += 1; throw new Error("must fail before dispatch"); };
    assert.equal((await run(expired.id, noFetch)).status, "failed");
    assert.equal((await readJob(expired.id)).errorCode, "execution_timeout");
    const changed = (await enqueue(f)).items[0]!;
    assert.equal((await runOneResearchIndex({ runId: changed.id, config: { ...config, modelVersion: "changed" }, dependencies: { fetch: noFetch } })).status, "failed");
    assert.equal((await readJob(changed.id)).errorCode, "config_changed");
    const missing = (await enqueue(f)).items[0]!;
    assert.equal((await runOneResearchIndex({ runId: missing.id, config: null, dependencies: { fetch: noFetch } })).status, "failed");
    assert.equal((await readJob(missing.id)).errorCode, "not_configured");
    assert.equal(calls, 0);
    assert.deepEqual(await f.embeddings(), []);
  });

  await t.test("indexes API enforces read-only roles, project/corpus isolation, CAS and sanitized status counts", async (st) => {
    const f = await createResearchIndexFixture(st);
    const other = await createResearchIndexFixture(st, ["other project private chunk"]);
    const { appRouter } = await import("../src/api/root.ts");
    const api = (user: SessionUser | null) => appRouter.createCaller({ user, authMethod: user ? "local" : null });
    const environment = {
      RESEARCH_EMBED_BASE_URL: "", RESEARCH_EMBED_API_KEY: "",
      SILICONFLOW_API_KEY: "", ["LLM_API_KEY"]: config.apiKey, LLM_BASE_URL: config.baseUrl,
      RESEARCH_EMBED_MODEL: config.model, RESEARCH_EMBED_MODEL_VERSION: config.modelVersion
    };
    const saved = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
    st.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
    Object.assign(process.env, environment);
    const initial = await api(f.viewer).researchCorpora.indexes.status(f.scope);
    assert.deepEqual(initial.summary, { total: 3, ready: 0, failed: 0, pending: 3 });
    assert.equal(initial.configured, true);
    await assert.rejects(api(null).researchCorpora.indexes.status(f.scope), { code: "UNAUTHORIZED" });
    await assert.rejects(api(null).researchCorpora.indexes.enqueue({ ...f.scope, requestKey: randomUUID() }), { code: "UNAUTHORIZED" });
    await assert.rejects(api(f.outsider).researchCorpora.indexes.status(f.scope), { code: "NOT_FOUND" });
    await assert.rejects(api({ ...f.outsider, role: "admin" }).researchCorpora.indexes.status(f.scope), { code: "NOT_FOUND" });
    await assert.rejects(api(f.outsider).researchCorpora.indexes.enqueue({ ...f.scope, requestKey: randomUUID() }), { code: "NOT_FOUND" });
    await assert.rejects(api(f.viewer).researchCorpora.indexes.enqueue({ ...f.scope, requestKey: randomUUID() }), { code: "FORBIDDEN" });
    await assert.rejects(api(f.owner).researchCorpora.indexes.enqueue({ projectId: f.projectId, corpusId: other.corpusId, requestKey: randomUUID() }), { code: "NOT_FOUND" });
    await assert.rejects(api(f.owner).researchCorpora.indexes.status({ projectId: f.projectId, corpusId: other.corpusId }), { code: "NOT_FOUND" });
    await assert.rejects(api(f.owner).researchCorpora.indexes.enqueue({ ...f.scope, corpusSourceId: other.source.corpusSourceId, requestKey: randomUUID() }), { code: "BAD_REQUEST" });
    assert.deepEqual(await f.jobs(), [], "rejected enqueue calls must not create jobs");
    assert.deepEqual(await other.jobs(), [], "foreign corpus/source IDs must not enqueue foreign work");
    assert.deepEqual(await f.embeddings(), []);
    const job = (await api(f.editor).researchCorpora.indexes.enqueue({ ...f.scope, corpusSourceId: f.source.corpusSourceId, requestKey: randomUUID() })).items[0]!;
    const beforeDenials = await readJob(job.id);
    await assert.rejects(api(null).researchCorpora.indexes.cancel({ projectId: f.projectId, jobId: job.id, expectedVersion: job.version }), { code: "UNAUTHORIZED" });
    await assert.rejects(api(f.viewer).researchCorpora.indexes.cancel({ projectId: f.projectId, jobId: job.id, expectedVersion: job.version }), { code: "FORBIDDEN" });
    await assert.rejects(api(other.owner).researchCorpora.indexes.cancel({ projectId: other.projectId, jobId: job.id, expectedVersion: job.version }), { code: "CONFLICT" });
    await assert.rejects(api(f.outsider).researchCorpora.indexes.cancel({ projectId: f.projectId, jobId: job.id, expectedVersion: job.version }), { code: "NOT_FOUND" });
    assert.deepEqual(await readJob(job.id), beforeDenials, "rejected cancellation must not mutate the job");
    let calls = 0;
    assert.equal((await run(job.id, async (_url, init) => ++calls === 1 ? indexProtocolResponse(init) : new Response("RAW_PROVIDER_SECRET", { status: 401 }))).status, "failed");
    const failed = await api(f.viewer).researchCorpora.indexes.status(f.scope);
    assert.deepEqual(failed.summary, { total: 3, ready: 2, failed: 1, pending: 0 });
    assert.equal(failed.total, 1);
    assert.equal(failed.items[0]!.status, "failed");
    assert.ok(failed.items[0]!.errorMessage);
    assertPublic(failed);
    assert.deepEqual(await other.embeddings(), []);
    assert.deepEqual(await other.jobs(), []);
    const retried = (await api(f.owner).researchCorpora.indexes.enqueue({ ...f.scope, requestKey: randomUUID() })).items[0]!;
    assert.equal((await run(retried.id)).status, "completed");
    assert.deepEqual((await api(f.viewer).researchCorpora.indexes.status(f.scope)).summary, { total: 3, ready: 3, failed: 0, pending: 0 });
    const cancelled = (await api(f.owner).researchCorpora.indexes.enqueue({ ...f.scope, requestKey: randomUUID() })).items[0]!;
    await api(f.editor).researchCorpora.indexes.cancel({ projectId: f.projectId, jobId: cancelled.id, expectedVersion: cancelled.version });
    assert.equal((await readJob(cancelled.id)).status, "cancelled");
    await assert.rejects(api(f.owner).researchCorpora.indexes.cancel({ projectId: f.projectId, jobId: cancelled.id, expectedVersion: cancelled.version }), { code: "CONFLICT" });
    assert.equal((await run(cancelled.id)).status, "idle");
    await f.source.replaceHead();
    assert.deepEqual((await api(f.viewer).researchCorpora.indexes.status(f.scope)).summary, { total: 1, ready: 0, failed: 0, pending: 1 }, "status counts current source generation only");
    assert.equal((await db.select().from(schema.researchChunkEmbeddings).where(eq(schema.researchChunkEmbeddings.projectId, f.projectId)).orderBy(asc(schema.researchChunkEmbeddings.id))).length, 3, "old vectors remain stored but excluded from current counts");
    const queued = (await api(f.owner).researchCorpora.indexes.enqueue({ ...f.scope, requestKey: randomUUID() })).items[0]!;
    const secondSource = await f.addSource(["second current source"]);
    const secondJob = (await api(f.owner).researchCorpora.indexes.enqueue({ ...f.scope, corpusSourceId: secondSource.corpusSourceId, requestKey: randomUUID() })).items[0]!;
    const claimed = await store.claimResearchIndex("pagination-worker", secondJob.id);
    assert.ok(claimed);
    await enqueue(other);
    const all = (await f.jobs()).sort((a, b) => b.id - a.id);
    assert.equal(all.length, 5);
    const pageIds: number[] = [];
    for (let page = 1; page <= 3; page += 1) {
      const status = await api(f.viewer).researchCorpora.indexes.status({ ...f.scope, page, pageSize: 2 });
      assert.equal(status.page, page);
      assert.equal(status.pageSize, 2);
      assert.equal(status.total, all.length);
      assert.equal(status.activeCount, all.filter((item) => item.status === "queued" || item.status === "running").length);
      assert.equal(status.activeCount, 2, "count all queued/running jobs, including jobs outside this page");
      assert.deepEqual(status.summary, { total: 2, ready: 0, failed: 0, pending: 2 });
      assert.equal(status.items.length, page === 3 ? 1 : 2);
      pageIds.push(...status.items.map((item) => item.id));
      assertPublic(status);
    }
    assert.deepEqual(pageIds, all.map((item) => item.id), "pages must neither duplicate nor omit jobs");
    const beyond = await api(f.viewer).researchCorpora.indexes.status({ ...f.scope, page: 4, pageSize: 2 });
    assert.deepEqual(beyond.items, []);
    assert.equal(beyond.total, 5);
    assert.equal(beyond.activeCount, 2);
    await assert.rejects(api(f.viewer).researchCorpora.indexes.status({ ...f.scope, page: 0 }), { code: "BAD_REQUEST" });
    await assert.rejects(api(f.viewer).researchCorpora.indexes.status({ ...f.scope, pageSize: 51 }), { code: "BAD_REQUEST" });
    await api(f.owner).researchCorpora.indexes.cancel({ projectId: f.projectId, jobId: queued.id, expectedVersion: queued.version });
    assert.equal((await api(f.viewer).researchCorpora.indexes.status(f.scope)).activeCount, 1);
    assert.equal(await store.finishResearchIndex(claimed, "failed", "build_failed"), true);
    assert.equal((await api(f.viewer).researchCorpora.indexes.status(f.scope)).activeCount, 0);
    assert.equal((await api(other.owner).researchCorpora.indexes.status(other.scope)).activeCount, 1, "foreign active jobs are excluded");
    delete process.env.LLM_API_KEY;
    assert.equal((await api(f.viewer).researchCorpora.indexes.status(f.scope)).configured, false);
    await assert.rejects(api(f.owner).researchCorpora.indexes.enqueue({ ...f.scope, requestKey: randomUUID() }), { code: "PRECONDITION_FAILED" });
  });

  await t.test("status counts malformed ready vectors as failed and non-current embedding spaces as pending", async (st) => {
    const f = await createResearchIndexFixture(st, Array.from({ length: 12 }, (_, index) => `status fixture chunk ${index}`));
    const { appRouter } = await import("../src/api/root.ts");
    const { researchEmbeddingSpaceHash } = await import("../src/lib/research-embedding.ts");
    const caller = appRouter.createCaller({ user: f.viewer, authMethod: "local" });
    const environment = {
      RESEARCH_EMBED_BASE_URL: "", RESEARCH_EMBED_API_KEY: "",
      SILICONFLOW_API_KEY: "", ["LLM_API_KEY"]: config.apiKey, LLM_BASE_URL: config.baseUrl,
      RESEARCH_EMBED_MODEL: config.model, RESEARCH_EMBED_MODEL_VERSION: config.modelVersion
    };
    const saved = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
    st.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
    Object.assign(process.env, environment);
    const job = (await enqueue(f)).items[0]!;
    assert.equal((await run(job.id)).status, "completed");
    const ready = await caller.researchCorpora.indexes.status(f.scope);
    assert.deepEqual(ready.summary, { total: 12, ready: 12, failed: 0, pending: 0 });
    const corruptions = [
      { index: 1, values: { embedding: [], dimensions: 0 } },
      { index: 2, values: { embedding: [0, 0, 0] } },
      { index: 3, values: { embedding: [1, 2] } },
      { index: 4, values: { embedding: ["1", 0, 0] } },
      { index: 5, values: { embedding: null } },
      { index: 6, values: { embedding: 1 } },
      { index: 7, values: { embedding: [null, 1, 0] } },
      { index: 8, values: { spaceHash: null } },
      { index: 9, values: { spaceHash: researchEmbeddingSpaceHash({ ...config, baseUrl: "https://other-embedding.invalid/v1" }) } },
      { index: 10, values: { dimensions: 0 } },
      { index: 11, values: { dimensions: 65_537 } }
    ];
    for (const item of corruptions) await db.update(schema.researchChunkEmbeddings).set(item.values)
      .where(eq(schema.researchChunkEmbeddings.chunkId, f.source.chunkIds[item.index]!));
    const before = await f.embeddings();
    assert.ok(before.every((row) => row.status === "ready"), "simulate corrupt legacy rows, not explicit failed status flags");
    const invalid = await caller.researchCorpora.indexes.status(f.scope);
    assert.deepEqual(invalid.summary, { total: 12, ready: 1, failed: 9, pending: 2 });
    assertPublic(invalid);
    process.env["LLM_API_KEY"] = "fake-key-rotated-status-test";
    assert.deepEqual((await caller.researchCorpora.indexes.status(f.scope)).summary, invalid.summary, "key rotation does not change the vector space");
    process.env.LLM_BASE_URL = "https://other-embedding.invalid/v1";
    assert.deepEqual((await caller.researchCorpora.indexes.status(f.scope)).summary, { total: 12, ready: 1, failed: 0, pending: 11 });
    process.env.LLM_BASE_URL = "https://third-embedding.invalid/v1";
    assert.deepEqual((await caller.researchCorpora.indexes.status(f.scope)).summary, { total: 12, ready: 0, failed: 0, pending: 12 });
    assert.deepEqual(await f.embeddings(), before, "status inspection must not rewrite corrupt or old-space records");
  });
});
