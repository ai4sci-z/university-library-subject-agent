import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, asc, count, desc, eq, inArray } from "drizzle-orm";
import type { GraphBuildControl } from "../src/lib/graph-build.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
if (process.env.REQUIRE_MYSQL_INTEGRATION === "1" && !enabled) {
  throw new Error("graph worker integration requires the fixed 127.0.0.1:3307 test DATABASE_URL");
}
for (const key of ["LLM_API_KEY", "LLM_BASE_URL", "LLM_MODEL", "OPENAI_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_API_KEY",
  "SILICONFLOW_API_KEY", "DEEPSEEK_API_KEY", "CUSTOM_LLM_API_KEY", "CUSTOM_LLM_BASE_URL", "CUSTOM_LLM_MODEL"]) process.env[key] = "";
process.env.OAUTH_ENABLED = "false";

test("graph update worker commits real full/incremental/noop builds and fences failed transactions", { skip: !enabled, timeout: 120_000 }, async (t) => {
  const { db, pool } = await import("../src/db/client.ts");
  const { graphUpdateTasks: tasks, graphUpdateRuns: runs, auditLogs: audits, users, resources,
    experts, events, frontierNews, subjectDatabases, graphBuilds: builds, graphNodes: nodes, graphEdges: edges, graphCommunities: communities } = await import("../src/db/schema.ts");
  const graph = await import("../src/lib/graph-build.ts");
  const { runOneGraphUpdate } = await import("../src/lib/graph-update-worker.ts");
  const { claimGraphUpdateRun } = await import("../src/lib/graph-update-store.ts");
  const { graphUpdatesRouter } = await import("../src/api/graph-updates.ts");
  const { graphBuildLockName } = await import("../src/lib/graph-incremental.ts");
  const { parseCsv } = await import("../src/lib/csv-parser.ts");
  const actorIds: number[] = [];
  const resourceIds: number[] = [];
  const marker = `gwu-${randomUUID()}`;
  t.after(async () => {
    try {
      if (actorIds.length) {
        const ownedBuilds = await db.select().from(builds).where(inArray(builds.triggeredBy, actorIds));
        const versions = ownedBuilds.map((row) => row.version);
        if (versions.length) {
          await db.delete(communities).where(inArray(communities.graphVersion, versions));
          await db.delete(edges).where(inArray(edges.graphVersion, versions));
          await db.delete(nodes).where(inArray(nodes.graphVersion, versions));
        }
        await db.delete(builds).where(inArray(builds.triggeredBy, actorIds));
        const ownedTasks = await db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.createdBy, actorIds));
        if (ownedTasks.length) {
          const ids = ownedTasks.map((row) => row.id);
          const ownedRuns = await db.select({ id: runs.id }).from(runs).where(inArray(runs.taskId, ids)).orderBy(desc(runs.id));
          for (const run of ownedRuns) await db.delete(runs).where(eq(runs.id, run.id));
          await db.delete(tasks).where(inArray(tasks.id, ids));
        }
        await db.delete(audits).where(inArray(audits.actorId, actorIds));
        if (resourceIds.length) await db.delete(resources).where(inArray(resources.id, resourceIds));
        await db.delete(users).where(inArray(users.id, actorIds));
        assert.equal((await db.select({ value: count() }).from(builds).where(inArray(builds.triggeredBy, actorIds)))[0]!.value, 0);
        assert.equal((await db.select({ value: count() }).from(tasks).where(inArray(tasks.createdBy, actorIds)))[0]!.value, 0);
        assert.equal((await db.select({ value: count() }).from(runs).where(inArray(runs.requestedBy, actorIds)))[0]!.value, 0);
      }
    } finally {
      graph.invalidateGraphVersionCache();
      await pool.end();
    }
  });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Network/model calls are forbidden in graph worker tests"); });

  // Real builds can garbage-collect retired payloads. Refuse any existing graph
  // instead of snapshotting/deleting/restoring another test's graph data.
  for (const table of [builds, nodes, edges, communities]) {
    assert.equal((await db.select({ value: count() }).from(table))[0]!.value, 0,
      "This real-worker suite needs an exclusive empty graph window; existing graph data must remain untouched");
  }
  assert.equal((await db.select({ value: count() }).from(runs).where(inArray(runs.status, ["queued", "running"])))[0]!.value, 0,
    "Another suite owns pending graph work; coordinate the graph window first");
  assert.equal((await db.select({ value: count() }).from(tasks).where(eq(tasks.enabled, true)))[0]!.value, 0);
  for (let index = 0; index < 2; index++) {
    const [row] = await db.insert(users).values({ name: `${marker}-${index}`, email: `${marker}-${index}@example.test`, role: "admin" });
    actorIds.push(Number(row.insertId));
  }
  const api = graphUpdatesRouter.createCaller({ user: { id: actorIds[0]!, name: marker, role: "admin" }, authMethod: "local", requestId: marker });
  const otherApi = graphUpdatesRouter.createCaller({ user: { id: actorIds[1]!, name: marker, role: "admin" }, authMethod: "local", requestId: marker });
  const runRow = async (id: number) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
  const activeBuild = async () => (await db.select().from(builds).where(eq(builds.status, "active")))[0]!;
  const createRun = async (mode: "full" | "incremental" = "full") => {
    const task = await api.create({ requestKey: randomUUID(), name: marker, mode, trigger: "manual" });
    return (await db.select().from(runs).where(eq(runs.taskId, task.id)))[0]!;
  };
  const buildRow = async (version: number) => (await db.select().from(builds).where(eq(builds.version, version)))[0]!;
  const succeededAudits = (id: number) => db.select().from(audits).where(and(eq(audits.action, "graph_update.succeeded"), eq(audits.targetId, String(id))));
  const assertFailedBuild = async (runId: number, previousVersion: number) => {
    const run = await runRow(runId);
    assert.equal((await activeBuild()).version, previousVersion, "failed work must not replace the active graph");
    assert.equal(run.result, null);
    assert.equal((await succeededAudits(runId)).length, 0);
    assert.ok(run.graphVersion);
    assert.equal((await buildRow(run.graphVersion)).status, "failed");
    for (const table of [nodes, edges, communities]) {
      assert.equal((await db.select({ value: count() }).from(table).where(eq(table.graphVersion, run.graphVersion)))[0]!.value, 0);
    }
    return run;
  };
  const sourceCounts: Record<string, number> = {};
  for (const [name, table] of Object.entries({ resources, experts, events, frontier_news: frontierNews, subject_databases: subjectDatabases })) {
    sourceCounts[name] = (await db.select({ value: count() }).from(table))[0]!.value;
  }
  for (const status of ["published", "draft"] as const) {
    const [row] = await db.insert(resources).values({ title: `${marker}-${status}`, resourceType: "paper", subject: marker, status });
    resourceIds.push(Number(row.insertId));
  }
  sourceCounts.resources! += 2;
  let fullRunId = 0;
  let incrementalRunId = 0;

  await t.test("real full build persists a result, graph payload and success audit in one transaction", async () => {
    const run = await createRun();
    fullRunId = run.id;
    assert.deepEqual(await runOneGraphUpdate({ runId: run.id }), { status: "succeeded", runId: run.id });
    const completed = await runRow(run.id);
    assert.equal(completed.status, "succeeded");
    assert.equal(completed.attempts, 1);
    assert.equal(completed.leaseOwner, null);
    assert.equal(completed.leaseExpiresAt, null);
    const result = completed.result!;
    assert.equal(result.status, "active");
    assert.equal((await activeBuild()).version, result.version);
    assert.equal(completed.graphVersion, result.version);
    assert.deepEqual(result.updateReport.sourceCounts, sourceCounts);
    assert.equal(result.updateReport.validation.valid, true);
    assert.equal(result.updateReport.failedCount, 0);
    assert.equal(result.nodeCount, (await db.select({ value: count() }).from(nodes).where(eq(nodes.graphVersion, result.version)))[0]!.value);
    assert.equal(result.edgeCount, (await db.select({ value: count() }).from(edges).where(eq(edges.graphVersion, result.version)))[0]!.value);
    const resourceNodes = await db.select().from(nodes).where(and(eq(nodes.graphVersion, result.version), eq(nodes.nodeType, "resource"), inArray(nodes.entityId, resourceIds.map(String))));
    assert.deepEqual(resourceNodes.map((row) => row.entityId), [String(resourceIds[0])]);
    assert.equal((await succeededAudits(run.id)).length, 1);
    assert.deepEqual(((await buildRow(result.version)).stats as Record<string, unknown>).updateReport, result.updateReport);
  });

  await t.test("source edits and publication produce a real incremental version followed by a true noop", async () => {
    const full = (await runRow(fullRunId)).result!;
    assert.ok(full);
    await db.update(resources).set({ title: `${marker}-edited` }).where(eq(resources.id, resourceIds[0]!));
    await db.update(resources).set({ status: "published" }).where(eq(resources.id, resourceIds[1]!));
    const run = await createRun("incremental");
    incrementalRunId = run.id;
    assert.deepEqual(await runOneGraphUpdate({ runId: run.id }), { status: "succeeded", runId: run.id });
    const incremental = (await runRow(run.id)).result!;
    assert.equal(incremental.status, "active");
    assert.notEqual(incremental.version, full.version);
    assert.notEqual(incremental.fingerprint, full.fingerprint);
    assert.deepEqual(incremental.updateReport.sourceCounts, sourceCounts);
    assert.equal(incremental.updateReport.processedCount, full.updateReport.processedCount + 1);
    assert.equal(incremental.updateReport.changes.nodes.added, 1);
    assert.ok(incremental.updateReport.changes.nodes.updated >= 1);
    assert.equal(incremental.updateReport.changes.edges.added, 1);
    const edited = (await db.select().from(nodes).where(and(eq(nodes.graphVersion, incremental.version), eq(nodes.nodeType, "resource"), eq(nodes.entityId, String(resourceIds[0])))))[0]!;
    assert.equal(edited.label, `${marker}-edited`);
    const noopRun = await createRun("incremental");
    assert.deepEqual(await runOneGraphUpdate({ runId: noopRun.id }), { status: "succeeded", runId: noopRun.id });
    const noop = (await runRow(noopRun.id)).result!;
    assert.equal(noop.status, "noop");
    assert.equal(noop.version, incremental.version);
    assert.notEqual(noop.attemptVersion, noop.version);
    assert.equal((await buildRow(noop.attemptVersion)).status, "noop");
    assert.equal(noop.fingerprint, incremental.fingerprint);
    assert.deepEqual(noop.updateReport.changes, { nodes: { added: 0, updated: 0, deleted: 0 }, edges: { added: 0, updated: 0, deleted: 0 }, changed: false });
    assert.equal((await succeededAudits(noopRun.id)).length, 1);
    const json = JSON.parse((await api.exportRun({ runId: run.id, format: "json" })).content);
    const csv = parseCsv((await api.exportRun({ runId: run.id, format: "csv" })).content, { strictColumns: true });
    assert.deepEqual(json.run.result, incremental, "export must contain the result of the real build");
    assert.deepEqual(JSON.parse(csv[0]!.update_report!), incremental.updateReport);
    assert.equal((await api.get({ id: run.taskId })).runs[0]!.result!.version, incremental.version);
  });

  await t.test("targeted execution leaves older queued work and other due schedules untouched", async () => {
    const older = await createRun();
    const due = await api.create({ requestKey: randomUUID(), name: marker, mode: "full", trigger: "scheduled", runAt: new Date(Date.now() + 60_000).toISOString() });
    await db.update(tasks).set({ nextRunAt: new Date(Date.now() - 60_000) }).where(eq(tasks.id, due.id));
    const targeted = await createRun("incremental");
    try {
      assert.equal((await runOneGraphUpdate({ runId: targeted.id })).status, "succeeded");
      assert.equal((await runRow(older.id)).status, "queued");
      assert.equal((await db.select().from(runs).where(eq(runs.taskId, due.id))).length, 0);
      assert.deepEqual(await runOneGraphUpdate({ runId: targeted.id }), { status: "idle" });
      assert.equal(await claimGraphUpdateRun(randomUUID(), new Date(), targeted.id), null);
      for (const runId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(() => runOneGraphUpdate({ runId }), /Invalid graph update run id/);
      }
    } finally {
      await api.cancel({ runId: older.id });
      await api.setEnabled({ id: due.id, enabled: false });
    }
  });

  await t.test("invalid real source data preserves the active graph and exports sanitized validation diagnostics", async () => {
    const before = await activeBuild();
    const run = await createRun();
    await db.update(resources).set({ title: "   " }).where(eq(resources.id, resourceIds[0]!));
    try {
      const outcome = await runOneGraphUpdate({ runId: run.id });
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.errorCode, "validation_failed");
      const failed = await assertFailedBuild(run.id, before.version);
      assert.equal(failed.status, "failed");
      const detail = await api.get({ id: run.taskId });
      const diagnostic = detail.runs[0]!.failureReport;
      assert.ok(diagnostic);
      assert.equal(diagnostic.schemaVersion, "graph-validation-failure-v1");
      assert.deepEqual(diagnostic.sourceCounts, sourceCounts);
      assert.equal(diagnostic.processedCount, (await runRow(incrementalRunId)).result!.updateReport.processedCount);
      assert.equal(diagnostic.violationCount, 1, "violations count failed checks, not fabricated failed source rows");
      assert.equal(diagnostic.validation.valid, false);
      assert.deepEqual(diagnostic.validation.checks.filter((check) => !check.passed), [{ key: "node_labels", passed: false, count: 1 }]);
      assert.deepEqual(((await buildRow(failed.graphVersion!)).stats as Record<string, unknown>).failureReport, diagnostic);
      const json = JSON.parse((await api.exportRun({ runId: run.id, format: "json" })).content);
      const csv = parseCsv((await api.exportRun({ runId: run.id, format: "csv" })).content, { strictColumns: true });
      assert.equal(json.run.result, null);
      assert.deepEqual(json.run.failureReport, diagnostic);
      assert.deepEqual(JSON.parse(csv[0]!.failure_report!), diagnostic);
      assert.equal(csv[0]!.update_report, "");
      assert.ok(!JSON.stringify(diagnostic).includes(marker), "diagnostics must contain counts, not business source text");
      for (const field of ["leaseOwner", "leaseExpiresAt", "requestKey", "requestHash", "retryRequestKey"]) assert.ok(!JSON.stringify(json).includes(`"${field}"`));
      const successful = await api.get({ id: (await runRow(incrementalRunId)).taskId });
      assert.equal(successful.runs[0]!.failureReport, null);
    } finally {
      await db.update(resources).set({ title: `${marker}-edited` }).where(eq(resources.id, resourceIds[0]!));
    }
  });

  for (const mode of ["full", "incremental"] as const) {
    await t.test(`fault injection: real ${mode} callback failure rolls back task result, audit and activation together`, async () => {
      const before = await activeBuild();
      const run = await createRun(mode);
      const realBuild = mode === "full" ? graph.buildGraph : graph.syncGraphIncrementally;
      let verifiedUncommittedState = false;
      const inject = (actorId: number, control: GraphBuildControl) => realBuild(actorId, {
        onStarted: control.onStarted,
        onCommit: async (tx, result) => {
          await control.onCommit!(tx, result);
          assert.equal((await runRow(run.id)).status, "running", "uncommitted success must remain invisible on another connection");
          assert.equal((await activeBuild()).version, before.version);
          await tx.insert(audits).values({ actorId: actorIds[0]!, action: "graph-worker-injected-rollback", targetType: "graph_update", targetId: String(run.id) });
          verifiedUncommittedState = true;
          throw new Error("PRIVATE_SOURCE_SQL_PASSWORD commit injection");
        }
      });
      const outcome = await runOneGraphUpdate({ runId: run.id, build: inject, sync: inject });
      assert.equal(verifiedUncommittedState, true, "a swallowed assertion must not masquerade as the injected failure");
      assert.equal(outcome.status, "failed");
      const failed = await assertFailedBuild(run.id, before.version);
      assert.equal(failed.status, "failed");
      assert.equal(failed.errorCode, "build_failed");
      assert.equal((await db.select().from(audits).where(and(eq(audits.action, "graph-worker-injected-rollback"), eq(audits.targetId, String(run.id))))).length, 0);
      assert.ok(!JSON.stringify(await api.get({ id: run.taskId })).includes("PRIVATE_SOURCE"));
    });
  }

  await t.test("cancelling after real build start fences commit and preserves cancellation", async () => {
    const before = await activeBuild();
    const run = await createRun();
    const outcome = await runOneGraphUpdate({ runId: run.id, build: (actorId, control) => graph.buildGraph(actorId, {
      onStarted: async (attempt) => {
        await control.onStarted!(attempt);
        await otherApi.cancel({ runId: run.id });
      },
      onCommit: control.onCommit
    }) });
    assert.equal(outcome.status, "lease_lost");
    assert.equal(outcome.errorCode, "lease_lost");
    const cancelled = await assertFailedBuild(run.id, before.version);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.errorCode, "cancelled_by_admin");
    assert.equal(cancelled.leaseOwner, null);
  });

  await t.test("lease takeover during a real build prevents the old worker from overwriting its successor", async () => {
    const before = await activeBuild();
    const run = await createRun();
    const successorOwner = randomUUID();
    let successor: Awaited<ReturnType<typeof claimGraphUpdateRun>>;
    let successorRow: Awaited<ReturnType<typeof runRow>>;
    const outcome = await runOneGraphUpdate({ runId: run.id, build: (actorId, control) => graph.buildGraph(actorId, {
      onStarted: async (attempt) => {
        await control.onStarted!(attempt);
        await db.update(runs).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(eq(runs.id, run.id));
        successor = await claimGraphUpdateRun(successorOwner, new Date(), run.id);
        assert.ok(successor);
        successorRow = await runRow(run.id);
      },
      onCommit: control.onCommit
    }) });
    assert.equal(outcome.status, "lease_lost");
    assert.equal(outcome.errorCode, "lease_lost");
    const current = await runRow(run.id);
    assert.equal(current.status, "running");
    assert.equal(current.attempts, 2);
    assert.equal(current.leaseOwner, successorOwner);
    assert.deepEqual(current, successorRow!);
    assert.equal((await activeBuild()).version, before.version);
    assert.equal((await succeededAudits(run.id)).length, 0);
    await api.cancel({ runId: run.id });
  });

  await t.test("role revocation before claim refuses to start any graph build", async () => {
    const run = await createRun();
    const before = (await db.select().from(builds).orderBy(asc(builds.id))).map((row) => row.id);
    await db.update(users).set({ role: "user" }).where(eq(users.id, actorIds[0]!));
    try {
      assert.deepEqual(await runOneGraphUpdate({ runId: run.id }), { status: "idle" });
      assert.equal((await runRow(run.id)).status, "failed");
      assert.equal((await runRow(run.id)).errorCode, "actor_unavailable");
      assert.deepEqual((await db.select().from(builds).orderBy(asc(builds.id))).map((row) => row.id), before);
    } finally { await db.update(users).set({ role: "admin" }).where(eq(users.id, actorIds[0]!)); }
  });

  await t.test("fault injection: an exception after a real commit recovers durable success instead of reporting lease loss", async () => {
    const run = await createRun("incremental");
    let committedVersion = 0;
    const outcome = await runOneGraphUpdate({ runId: run.id, sync: async (actorId, control) => {
      const result = await graph.syncGraphIncrementally(actorId, control);
      committedVersion = result.version;
      assert.equal((await runRow(run.id)).status, "succeeded");
      throw new Error("PRIVATE_ACK lost after real database commit");
    } });
    assert.deepEqual(outcome, { status: "succeeded", runId: run.id });
    const durable = await runRow(run.id);
    assert.equal(durable.status, "succeeded");
    assert.equal(durable.graphVersion, committedVersion);
    assert.equal(durable.errorCode, null);
    assert.equal((await activeBuild()).version, committedVersion);
    assert.equal((await succeededAudits(run.id)).length, 1);
    assert.ok(!JSON.stringify(await api.get({ id: run.taskId })).includes("PRIVATE_ACK"));
  });

  await t.test("role revocation just before real commit rejects activation and records actor_unavailable", async () => {
    const before = await activeBuild();
    const run = await createRun();
    try {
      const outcome = await runOneGraphUpdate({ runId: run.id, build: (actorId, control) => graph.buildGraph(actorId, {
        onStarted: control.onStarted,
        onCommit: async (tx, result) => {
          await db.update(users).set({ role: "user" }).where(eq(users.id, actorIds[0]!));
          await control.onCommit!(tx, result);
        }
      }) });
      assert.equal(outcome.status, "failed");
      const rejected = await assertFailedBuild(run.id, before.version);
      assert.equal(rejected.status, "failed");
      assert.equal(rejected.errorCode, "actor_unavailable");
    } finally { await db.update(users).set({ role: "admin" }).where(eq(users.id, actorIds[0]!)); }
  });

  await t.test("an occupied real graph lock fails the run safely and retry preserves its failed parent", async () => {
    const lockConnection = await pool.getConnection();
    const lockName = graphBuildLockName("subject_agent_test");
    const run = await createRun();
    try {
      await lockConnection.query("SELECT GET_LOCK(?, 0)", [lockName]);
      const outcome = await runOneGraphUpdate({ runId: run.id });
      assert.equal(outcome.status, "failed");
      assert.equal((await runRow(run.id)).errorCode, "graph_busy");
      assert.equal((await runRow(run.id)).graphVersion, null);
    } finally {
      await lockConnection.query("SELECT RELEASE_LOCK(?)", [lockName]);
      lockConnection.release();
    }
    const parent = await runRow(run.id);
    const child = await api.retry({ runId: run.id, requestKey: randomUUID() });
    assert.equal((await runOneGraphUpdate({ runId: child.id })).status, "succeeded");
    assert.equal((await runRow(child.id)).retryOfId, parent.id);
    assert.deepEqual(await runRow(parent.id), parent);
    assert.ok((await runRow(incrementalRunId)).result, "later failures/retries must retain previous successful results");
  });
});
