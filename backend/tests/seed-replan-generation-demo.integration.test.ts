/**
 * Uses the repository's exact isolated3307 test database gate and NODE_ENV=test.
 * Direct invocations require an exclusive database handoff and a migrated database with
 * user/expert/admin names unused. Executor mode is restored after the test.
 * Never invoke this test against daily3306. It does not run a worker or approve/resume demo runs.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import {
  assertReplanDemoTarget, DEMO_DESCRIPTION, DEMO_MARKER, DEMO_ROLES, demoIdentity,
  type seedReplanGenerationDemo
} from "../scripts/seed-replan-generation-demo.js";
import { freezeReplanInput, hashReplanInput } from "../src/lib/research-replan-generation-contract.js";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const execFileAsync = promisify(execFile);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const tables = ["users", "local_users", "research_projects", "project_members", "research_manuscripts",
  "manuscript_revisions", "manuscript_sections", "research_plans", "research_plan_versions", "agent_runs",
  "agent_run_research_bindings", "research_plan_node_runs", "research_replan_generation_jobs",
  "agent_run_steps", "agent_run_replans", "agent_run_replan_nodes", "audit_logs", "agent_run_events"] as const;

test("generation demo seeds three accounts once, has readable linked previews and leaves existing rows untouched", {
  skip: !enabled, timeout: 120_000
}, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  assert.equal(process.env.NODE_ENV, "test");
  const previousExecutorMode = process.env.RESEARCH_EXECUTOR_MODE;
  process.env.RESEARCH_EXECUTOR_MODE = "deterministic";
  t.after(() => {
    if (previousExecutorMode === undefined) delete process.env.RESEARCH_EXECUTOR_MODE;
    else process.env.RESEARCH_EXECUTOR_MODE = previousExecutorMode;
  });
  assert.deepEqual(assertReplanDemoTarget(process.env.DATABASE_URL ?? "", process.env.NODE_ENV, process.env.RESEARCH_EXECUTOR_MODE), { isolated: true });
  const { db, pool } = await import("../src/db/client.js");
  const s = await import("../src/db/schema.js");
  const { eq, inArray, desc, and } = await import("drizzle-orm");
  const { initialAgentState, getResearchExecutionPreview } = await import("../src/lib/agent-run-store.js");
  const { assertGenerationForReplanApproval } = await import("../src/lib/research-replan-generation-store.js");
  const { readResearchNodeBudgetLedger, assertResearchGenerationBudgetLinks } = await import("../src/lib/research-node-budget-store.js");
  const { appRouter } = await import("../src/api/root.js");
  const actors: Array<{ id: number; name: string; role: typeof DEMO_ROLES[number] }> = [];
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Integration API reads must not invoke a model"); });

  type Row = { id: number; [key: string]: unknown };
  async function captureRows() {
    const result = new Map<string, Map<number, string>>();
    for (const table of tables) {
      // Identifiers are a fixed source-code allowlist; stored rows are compared only by digest.
      const key = table === "agent_run_research_bindings" ? "run_id" : "id";
      const [rows] = await pool.query(`select * from \`${table}\` order by \`${key}\``);
      assert.ok(Array.isArray(rows));
      result.set(table, new Map((rows as Row[]).map((row) => [Number(row[key]), digest(row)])));
    }
    return result;
  }
  let before: Awaited<ReturnType<typeof captureRows>> | undefined;
  t.after(async () => {
    try {
      const actorIds = actors.map((actor) => actor.id);
      if (actorIds.length) {
        const runs = await db.select().from(s.agentRuns).where(inArray(s.agentRuns.userId, actorIds));
        const runIds = runs.map((row) => row.id);
        if (runIds.length) {
          await db.delete(s.researchReplanGenerationJobs).where(inArray(s.researchReplanGenerationJobs.runId, runIds));
          await db.delete(s.agentRunReplanNodes).where(inArray(s.agentRunReplanNodes.runId, runIds));
          await db.delete(s.agentRunReplans).where(inArray(s.agentRunReplans.runId, runIds));
          await db.delete(s.researchPlanNodeRuns).where(inArray(s.researchPlanNodeRuns.runId, runIds));
          await db.delete(s.agentRunSteps).where(inArray(s.agentRunSteps.runId, runIds));
          await db.delete(s.agentRunEvents).where(inArray(s.agentRunEvents.runId, runIds));
          await db.delete(s.agentRunResearchBindings).where(inArray(s.agentRunResearchBindings.runId, runIds));
          await db.delete(s.agentRuns).where(inArray(s.agentRuns.id, runIds));
        }
        const projects = await db.select().from(s.researchProjects).where(inArray(s.researchProjects.ownerId, actorIds));
        for (const project of projects) {
          await db.update(s.researchPlans).set({ currentVersionId: null }).where(eq(s.researchPlans.projectId, project.id));
          const versions = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.projectId, project.id))
            .orderBy(desc(s.researchPlanVersions.versionNo));
          for (const version of versions) await db.delete(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, version.id));
          await db.delete(s.researchPlans).where(eq(s.researchPlans.projectId, project.id));
          await db.update(s.researchManuscripts).set({ currentRevisionId: null }).where(eq(s.researchManuscripts.projectId, project.id));
          await db.delete(s.manuscriptSections).where(eq(s.manuscriptSections.projectId, project.id));
          await db.delete(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.projectId, project.id));
          await db.delete(s.researchManuscripts).where(eq(s.researchManuscripts.projectId, project.id));
          await db.delete(s.projectMembers).where(eq(s.projectMembers.projectId, project.id));
          await db.delete(s.researchProjects).where(eq(s.researchProjects.id, project.id));
        }
        await db.delete(s.auditLogs).where(inArray(s.auditLogs.actorId, actorIds));
        await db.delete(s.localUsers).where(inArray(s.localUsers.userId, actorIds));
        await db.delete(s.users).where(inArray(s.users.id, actorIds));
      }
      if (before) assert.deepEqual(await captureRows(), before, "Cleanup must restore all original rows; auto-increment counters are not reset");
    } finally { await pool.end(); }
  });
  before = await captureRows();
  assert.deepEqual(await db.select({ id: s.localUsers.id }).from(s.localUsers).where(inArray(s.localUsers.username, [...DEMO_ROLES])), [],
    "Reserved role names must be unused; never reuse or delete existing accounts in this test");
  const marker = `generation-seed-${randomUUID()}`;
  for (const role of DEMO_ROLES) {
    const name = `${marker}-${role}`, email = `${name}@example.invalid`;
    const [row] = await db.insert(s.users).values({ name, email, role });
    const actor = { id: Number(row.insertId), name, role }; actors.push(actor);
    await db.insert(s.localUsers).values({ userId: actor.id, username: role, displayName: name, email, role,
      status: "active", passwordHash: "integration-test-not-a-login-secret" });
  }
  // A pending unrelated run would be eligible for the general worker, but the seeder must not start one.
  const sentinelId = Number((await db.insert(s.agentRuns).values({ publicId: randomUUID(), userId: actors[0]!.id,
    sessionId: randomUUID(), requestKey: randomUUID(), goal: "Untouched unrelated deterministic task",
    status: "pending", state: initialAgentState([]) }))[0].insertId);
  const baseline = await captureRows();
  const dailyPreview = getResearchExecutionPreview();
  assert.equal(dailyPreview.mode, "deterministic");

  async function seed() {
    const child = await execFileAsync(process.execPath, ["--import", "tsx", "scripts/seed-replan-generation-demo.ts", "--confirm-local-synthetic-demo"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), timeout: 45_000, maxBuffer: 256_000,
      env: { ...process.env, NODE_ENV: "test", DATABASE_URL: process.env.DATABASE_URL, RESEARCH_EXECUTOR_MODE: "deterministic" }
    });
    assert.equal(child.stderr, "");
    return JSON.parse(child.stdout.trim()) as Awaited<ReturnType<typeof seedReplanGenerationDemo>>;
  }
  const first = await seed();
  assert.equal(first.marker, DEMO_MARKER); assert.equal(first.localCalls, 3); assert.equal(first.externalCalls, 0);
  assert.equal(first.qualityEvidence, false); assert.equal(first.results.length, 3);
  const afterFirst = await captureRows();
  for (const [table, rows] of baseline) for (const [id, hash] of rows) {
    assert.equal(afterFirst.get(table)?.get(id), hash, `Existing ${table} row ${id} must be untouched`);
  }
  const second = await seed();
  assert.equal(second.localCalls, 0); assert.equal(second.externalCalls, 0);
  assert.deepEqual(second.results.map((item) => item.status), DEMO_ROLES.map(() => "existing_records_preserved"));
  assert.deepEqual(await captureRows(), afterFirst, "Second seed must change neither row counts nor row contents");

  for (const actor of actors) {
    const result = first.results.find((item) => item.account === actor.role)!;
    assert.equal(result.status, "ready"); if (result.status !== "ready") throw new Error("Missing demo");
    const api = appRouter.createCaller({ user: actor, authMethod: "local", requestId: randomUUID() });
    const ids = demoIdentity(actor.id, actor.role);
    const projects = await api.researchProjects.list({ status: "all" });
    assert.equal(projects.items.length, 1); assert.equal(projects.items[0]!.id, result.projectId);
    assert.equal(projects.items[0]!.title, ids.title); assert.ok(projects.items[0]!.description?.includes(DEMO_DESCRIPTION));
    const runView = (await api.agentRuns.list({ limit: 20 })).items.find((item) => item.id === ids.id("run"))!;
    assert.ok(runView); assert.equal(runView.status, "paused");
    assert.equal(runView.researchContext?.projectId, result.projectId);
    const manuscript = await api.researchManuscripts.byId({ projectId: result.projectId,
      manuscriptId: runView.researchContext!.manuscriptId });
    assert.ok(manuscript); assert.equal(manuscript.currentRevision.id, runView.researchContext!.inputRevisionId);
    assert.ok(manuscript.sections[0]!.content.includes(DEMO_DESCRIPTION));
    assert.equal(runView.researchBudget?.unknownCalls, 0);
    assert.equal(runView.researchBudget?.inputTokens, result.receipt.inputTokens);
    assert.equal(runView.researchBudget?.outputTokens, result.receipt.outputTokens);
    assert.equal(runView.researchBudget?.costMicros, 0);
    assert.deepEqual(runView.planNodes.map((node) => node.status), ["succeeded", "succeeded", "waiting_for_user"]);
    const generations = await api.agentRuns.replanGenerations({ id: ids.id("run") });
    assert.equal(generations.items.length, 1);
    const generation = generations.items[0]!;
    assert.equal(generation.id, ids.id("generation")); assert.equal(generation.status, "ready");
    assert.equal(generation.accounting, "verified"); assert.ok(generation.result?.constraint.includes("本地合成演示"));
    const previews = await api.agentRuns.replans({ id: ids.id("run") });
    assert.equal(previews.items.length, 1); assert.equal(previews.items[0]!.id, generation.replanId);
    assert.equal(previews.items[0]!.status, "proposed");
    const [job] = await db.select().from(s.researchReplanGenerationJobs).where(eq(s.researchReplanGenerationJobs.publicId, generation.id));
    assert.ok(job); assert.equal(job.projectId, result.projectId); assert.equal(job.createdBy, actor.id);
    assert.equal(job.leaseOwner, null); assert.equal(job.leaseExpiresAt, null);
    const frozen = freezeReplanInput(job.frozenInput);
    assert.equal(hashReplanInput(frozen), job.inputHash); assert.equal(frozen.run.publicId, ids.id("run"));
    const steps = await db.select().from(s.agentRunSteps).where(eq(s.agentRunSteps.runId, job.runId));
    const ledger = readResearchNodeBudgetLedger(steps, job.runId);
    assertResearchGenerationBudgetLinks(ledger, [job]); assert.equal(ledger.entries.length, 1);
    assert.equal(ledger.entries[0]!.args.requestHash, result.requestHash);
    assert.equal(ledger.total.inputTokens, result.receipt.inputTokens); assert.equal(ledger.total.outputTokens, result.receipt.outputTokens);
    assert.equal(ledger.total.costMicros, 0); assert.equal(ledger.total.unknownCalls, 0);
    const [audit] = await db.select().from(s.auditLogs).where(and(eq(s.auditLogs.actorId, actor.id), eq(s.auditLogs.action, "research_agent.local_synthetic_demo")));
    assert.equal((audit?.afterValue as { requestBodyHash?: string })?.requestBodyHash, result.receipt.requestBodyHash);
    assert.ok(job.outputReplanId);
    // This validates approval eligibility under real locks without deciding it, queuing nodes or resuming.
    await db.transaction((tx) => assertGenerationForReplanApproval(tx, job.outputReplanId!));
    const outsider = appRouter.createCaller({ user: actors[(actors.indexOf(actor) + 1) % actors.length]!, authMethod: "local" });
    await assert.rejects(outsider.agentRuns.replanGenerations({ id: ids.id("run") }));
  }
  assert.equal((await db.select().from(s.agentRuns).where(eq(s.agentRuns.id, sentinelId)))[0]!.status, "pending");
  assert.deepEqual(getResearchExecutionPreview(), dailyPreview);
  assert.deepEqual(await captureRows(), afterFirst, "Read and approval eligibility checks must keep demos paused/ready and unchanged");
  t.diagnostic("Two seed invocations: 3 then 0 loopback requests; no worker, vendor call, daily3306 access or approval mutation");
});
