import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ResearchPlanNode } from "../src/lib/research-plan-contract.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const MODEL_URL = "http://127.0.0.1:1/global-replan-fixture/v1/chat/completions";
const modelEnvironment = {
  RESEARCH_PLANNER_MODE: "deterministic", RESEARCH_EXECUTOR_MODE: "model",
  RESEARCH_EXECUTOR_MODEL_ID: "customer-openai", RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION: "0",
  RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION: "1000000", RESEARCH_EXECUTOR_MAX_OUTPUT_TOKENS: "512",
  RESEARCH_EXECUTOR_TIMEOUT_MS: "30000", CUSTOM_LLM_BASE_URL: MODEL_URL.replace(/\/chat\/completions$/, ""),
  CUSTOM_LLM_MODEL: "global-replan-fixture", CUSTOM_LLM_API_KEY: "fake-key-global-replan",
  CUSTOM_LLM_TRANSPORT: "openai_chat_completions", CUSTOM_LLM_REASONING: "false",
  DEEPSEEK_USER_SCOPE_SECRET: "fake-secret-global-replan-isolation"
};

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Global replan fixture barrier timed out")), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}

function completion() {
  return Response.json({
    id: `fixture-${randomUUID()}`, model: "global-replan-fixture",
    choices: [{ index: 0, message: { role: "assistant", content: "Synthetic evidence-backed analysis." }, finish_reason: "stop" }],
    usage: { prompt_tokens: 31, completion_tokens: 7, total_tokens: 38 }
  });
}

test("global replan routes, immutable versions, execution and transaction boundaries on real MySQL", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const priorEnvironment = new Map(Object.keys(modelEnvironment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, modelEnvironment, { RESEARCH_EXECUTOR_MODE: "deterministic" });
  const calls: string[] = [];
  let respond = async () => completion();
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(input instanceof Request ? input.url : String(input), MODEL_URL, "only the injected loopback model is allowed");
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "global-replan-fixture");
    assert.equal(body.stream, false);
    calls.push(JSON.stringify(body.messages));
    return respond();
  });
  const [{ appRouter }, store, loop, { db, pool }, s, { and, eq, inArray, desc }, contract, users] = await Promise.all([
    import("../src/api/root.ts"), import("../src/lib/agent-run-store.ts"), import("../src/lib/agent-loop.ts"),
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"),
    import("../src/lib/research-plan-contract.ts"), import("./fixtures/research-test-users.ts")
  ]);
  const actors = { owner: 989_901, editor: 989_902, outsider: 989_903, admin: 989_904 };
  const userIds = Object.values(actors), projectIds: number[] = [], runIds: number[] = [];
  const caller = (id: number | null) => appRouter.createCaller({
    user: id === null ? null : { id, name: "Synthetic global replan actor", role: id === actors.admin ? "admin" : "user" },
    authMethod: id === null ? null : "local", requestId: randomUUID(), clientAddressHash: "global-replan-fixture"
  });
  const owner = caller(actors.owner);
  type ProposeInput = Parameters<typeof owner.agentRuns.proposeReplan>[0];
  type Preview = Awaited<ReturnType<typeof owner.agentRuns.proposeReplan>>["replan"];
  let rejectAudit = false, injectedFailures = 0;
  let afterQuery: ((sql: string) => Promise<void>) | undefined;
  const intercept = (query: (...args: any[]) => Promise<any>) => async (options: any, values: any) => {
    const sql = typeof options === "string" ? options : options.sql;
    if (rejectAudit && /^insert into `?audit_logs`?/i.test(sql)) {
      injectedFailures++;
      return query("select global_replan_injected_missing_column from agent_run_replans limit 1");
    }
    const result = await query(options, values);
    await afterQuery?.(sql);
    return result;
  };
  t.mock.method(pool, "query", intercept(pool.query.bind(pool)));
  const acquire = pool.getConnection.bind(pool), wrapped = new WeakSet<object>();
  t.mock.method(pool, "getConnection", async () => {
    const connection = await acquire();
    if (!wrapped.has(connection)) {
      wrapped.add(connection);
      t.mock.method(connection, "query", intercept(connection.query.bind(connection)));
    }
    return connection;
  });
  t.after(async () => {
    rejectAudit = false; afterQuery = undefined;
    try {
      if (runIds.length) {
        await db.update(s.agentRunResearchBindings).set({ outputProposalId: null }).where(inArray(s.agentRunResearchBindings.runId, runIds));
        await db.delete(s.agentRunCommands).where(inArray(s.agentRunCommands.runId, runIds));
        await db.delete(s.agentRunReplanNodes).where(inArray(s.agentRunReplanNodes.runId, runIds));
        await db.delete(s.agentRunReplans).where(inArray(s.agentRunReplans.runId, runIds));
        await db.delete(s.researchPlanNodeRuns).where(inArray(s.researchPlanNodeRuns.runId, runIds));
        await db.delete(s.agentRunEvents).where(inArray(s.agentRunEvents.runId, runIds));
        await db.delete(s.agentRunSteps).where(inArray(s.agentRunSteps.runId, runIds));
        await db.delete(s.agentRunResearchSources).where(inArray(s.agentRunResearchSources.runId, runIds));
        await db.delete(s.agentRunResearchBindings).where(inArray(s.agentRunResearchBindings.runId, runIds));
        await db.delete(s.agentRuns).where(inArray(s.agentRuns.id, runIds));
      }
      for (const projectId of projectIds) {
        await db.update(s.researchPlans).set({ currentVersionId: null }).where(eq(s.researchPlans.projectId, projectId));
        const versions = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.projectId, projectId))
          .orderBy(desc(s.researchPlanVersions.versionNo));
        for (const version of versions) await db.delete(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, version.id));
        await db.delete(s.researchPlans).where(eq(s.researchPlans.projectId, projectId));
        await db.update(s.researchManuscripts).set({ currentRevisionId: null }).where(eq(s.researchManuscripts.projectId, projectId));
        await db.delete(s.manuscriptProposals).where(eq(s.manuscriptProposals.projectId, projectId));
        await db.delete(s.manuscriptSections).where(eq(s.manuscriptSections.projectId, projectId));
        await db.delete(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.projectId, projectId));
        await db.delete(s.researchManuscripts).where(eq(s.researchManuscripts.projectId, projectId));
        await db.delete(s.projectMembers).where(eq(s.projectMembers.projectId, projectId));
        await db.delete(s.researchProjects).where(eq(s.researchProjects.id, projectId));
      }
      await db.delete(s.auditLogs).where(inArray(s.auditLogs.actorId, userIds));
      await users.removeResearchTestUsers(userIds);
      assert.equal((await db.select().from(s.agentRuns).where(inArray(s.agentRuns.userId, userIds))).length, 0);
      t.diagnostic("Global fixtures removed; healthy 3307 migration database retained");
    } finally {
      for (const [key, value] of priorEnvironment) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await pool.end();
    }
  });
  await users.seedResearchTestUsers(userIds.map((id) => ({ id })));
  await db.update(s.users).set({ role: "admin" }).where(eq(s.users.id, actors.admin));

  async function fixture(actorId = actors.owner, model = false, maxCostMicros = 1000000) {
    process.env.RESEARCH_EXECUTOR_MODE = model ? "model" : "deterministic";
    const project = await owner.researchProjects.create({ title: `Global constraint ${randomUUID()}` });
    projectIds.push(project.id);
    await db.insert(s.projectMembers).values({ projectId: project.id, userId: actors.editor, role: "editor" });
    const manuscript = await owner.researchManuscripts.create({ projectId: project.id, title: "Frozen manuscript", firstHeading: "Evidence" });
    const saved = await owner.researchManuscripts.byId({ projectId: project.id, manuscriptId: manuscript.id });
    assert.ok(saved);
    const draft = await owner.researchPlans.create({
      projectId: project.id, manuscriptId: manuscript.id, manuscriptVersion: saved.version,
      inputRevisionId: saved.currentRevision.id, requestKey: randomUUID(), title: "Global fixture plan",
      objective: "Analyze frozen research evidence", constraints: ["Original evidence restriction"], sourceRequirements: []
    });
    const [version] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.publicId, draft.plan.currentVersion.id));
    assert.ok(version);
    const node = (key: string, kind: ResearchPlanNode["kind"], dependsOn: string[] = []): ResearchPlanNode => ({
      key, title: key, kind, dependsOn, instructions: `GLOBAL_MODEL_TASK=${key}; use frozen evidence.`,
      requiresUserApproval: kind === "review", sourceRequirements: [], budget: { maxTokens: 16000, maxWallTimeMs: 90000, maxToolCalls: 10 }
    });
    const validated = contract.validateResearchPlan({
      ...contract.validateResearchPlan(version.planJson).plan,
      nodes: [node("retrieve", "retrieve"), node("analyze", "analyze", ["retrieve"]), node("review", "review", ["analyze"])],
      budget: { maxTokens: 48000, maxCostMicros, maxWallTimeMs: 270000, maxToolCalls: 30, maxConcurrency: 1 }
    });
    await db.update(s.researchPlanVersions).set({
      planJson: validated.plan, contentHash: validated.contentHash, topologicalOrder: validated.topologicalOrder
    }).where(eq(s.researchPlanVersions.id, version.id));
    await owner.researchPlans.decide({ projectId: project.id, planId: draft.plan.id, planVersionId: version.publicId,
      contentHash: validated.contentHash, decision: "approve", decisionKey: randomUUID() });
    const actor = caller(actorId);
    const row = (await store.startAgentRun({
      userId: actorId, requestKey: randomUUID(), sessionId: randomUUID(), goal: validated.plan.objective, plannedTools: [],
      researchContext: { projectId: project.id, manuscriptId: manuscript.id, inputRevisionId: saved.currentRevision.id,
        sourceSnapshotIds: [], ...(model ? { executionConfirmation: store.getResearchExecutionPreview().confirmationHash! } : {}),
        approvedPlan: { planId: version.planId, planVersionId: version.id, contentHash: validated.contentHash } }
    })).row;
    runIds.push(row.id);
    return { project, manuscript, version, validated, row, actor, actorId };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const nodes = (f: Fixture) => db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, f.row.id))
    .orderBy(s.researchPlanNodeRuns.id);
  const view = async (f: Fixture) => (await f.actor.agentRuns.status({ id: f.row.publicId })).run;
  const pause = async (f: Fixture) => f.actor.agentRuns.pause({
    id: f.row.publicId, expectedRunVersion: (await store.findAgentRunById(f.row.id))!.version, requestKey: randomUUID()
  });
  const pausedFixture = async (actorId = actors.owner) => { const f = await fixture(actorId); await pause(f); return f; };
  async function input(f: Fixture, constraint = `Global evidence constraint ${randomUUID()}`) {
    const status = await view(f);
    assert.equal(status.researchContext?.planVersionId, f.version.id);
    assert.equal(status.researchContext?.planVersionPublicId, f.version.publicId);
    assert.equal(status.researchContext?.planContentHash, f.validated.contentHash);
    return { scope: "plan" as const, id: f.row.publicId, expectedRunVersion: status.version,
      expectedPlanVersionId: status.researchContext.planVersionPublicId!, expectedPlanContentHash: status.researchContext.planContentHash!,
      requestKey: randomUUID(), constraint };
  }
  const decision = async (f: Fixture, preview: Preview, action: "approve" | "reject" = "approve") => ({
    id: f.row.publicId, replanId: preview.id, expectedRunVersion: (await view(f)).version,
    expectedReplanVersion: preview.version, previewHash: preview.previewHash, decision: action,
    requestKey: randomUUID(), ...(action === "reject" ? { reason: "Keep the original frozen plan" } : {})
  });
  async function footprint(f: Fixture) {
    return {
      run: await db.select().from(s.agentRuns).where(eq(s.agentRuns.id, f.row.id)),
      bindings: await db.select().from(s.agentRunResearchBindings).where(eq(s.agentRunResearchBindings.runId, f.row.id)),
      nodes: await nodes(f),
      replans: await db.select().from(s.agentRunReplans).where(eq(s.agentRunReplans.runId, f.row.id)).orderBy(s.agentRunReplans.id),
      impacts: await db.select().from(s.agentRunReplanNodes).where(eq(s.agentRunReplanNodes.runId, f.row.id)).orderBy(s.agentRunReplanNodes.id),
      commands: await db.select().from(s.agentRunCommands).where(eq(s.agentRunCommands.runId, f.row.id)).orderBy(s.agentRunCommands.id),
      events: await db.select().from(s.agentRunEvents).where(eq(s.agentRunEvents.runId, f.row.id)).orderBy(s.agentRunEvents.id),
      steps: await db.select().from(s.agentRunSteps).where(eq(s.agentRunSteps.runId, f.row.id)).orderBy(s.agentRunSteps.id),
      plan: await db.select().from(s.researchPlans).where(eq(s.researchPlans.id, f.version.planId)),
      versions: await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.planId, f.version.planId)).orderBy(s.researchPlanVersions.id),
      revisions: await db.select().from(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.manuscriptId, f.manuscript.id)),
      proposals: await db.select().from(s.manuscriptProposals).where(eq(s.manuscriptProposals.manuscriptId, f.manuscript.id)),
      audits: await db.select().from(s.auditLogs).where(inArray(s.auditLogs.actorId, userIds)).orderBy(s.auditLogs.id)
    };
  }
  const expectCode = (operation: Promise<unknown>, code: string) => assert.rejects(operation, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code); return true;
  });
  async function denied(f: Fixture, operation: () => Promise<unknown>, code: string) {
    const before = await footprint(f);
    await expectCode(operation(), code);
    assert.deepEqual(await footprint(f), before, `${code} must leave all persisted state untouched`);
  }

  await t.test("owner/editor can modify only their own run; outsiders, downgrade and archive cannot write", async () => {
    const f = await pausedFixture(actors.editor), request = await input(f);
    await denied(f, () => caller(null).agentRuns.proposeReplan(request), "UNAUTHORIZED");
    for (const id of [actors.owner, actors.outsider, actors.admin]) {
      await denied(f, () => caller(id).agentRuns.proposeReplan(request), "NOT_FOUND");
      await expectCode(caller(id).agentRuns.replans({ id: f.row.publicId }), "NOT_FOUND");
    }
    for (const role of ["viewer", "reviewer"]) {
      await db.update(s.projectMembers).set({ role }).where(and(eq(s.projectMembers.projectId, f.project.id), eq(s.projectMembers.userId, actors.editor)));
      await denied(f, () => f.actor.agentRuns.proposeReplan(request), "FORBIDDEN");
    }
    await db.update(s.projectMembers).set({ role: "editor" }).where(and(eq(s.projectMembers.projectId, f.project.id), eq(s.projectMembers.userId, actors.editor)));
    const preview = (await f.actor.agentRuns.proposeReplan(request)).replan;
    assert.equal(preview.scope, "plan");
    assert.equal((await f.actor.agentRuns.replans({ id: f.row.publicId })).items[0]?.constraint, request.constraint);
    await db.update(s.projectMembers).set({ role: "viewer" }).where(and(eq(s.projectMembers.projectId, f.project.id), eq(s.projectMembers.userId, actors.editor)));
    const approve = await decision(f, preview);
    await denied(f, () => f.actor.agentRuns.decideReplan(approve), "FORBIDDEN");
    await db.update(s.projectMembers).set({ role: "editor" }).where(and(eq(s.projectMembers.projectId, f.project.id), eq(s.projectMembers.userId, actors.editor)));
    await db.update(s.researchProjects).set({ status: "archived", archivedAt: new Date() }).where(eq(s.researchProjects.id, f.project.id));
    await denied(f, () => f.actor.agentRuns.proposeReplan(request), "CONFLICT");
    await denied(f, () => f.actor.agentRuns.decideReplan(approve), "CONFLICT");
    const own = await pausedFixture();
    assert.equal((await own.actor.agentRuns.proposeReplan(await input(own))).replan.scope, "plan");
  });

  await t.test("strict node/plan union, exact UUID/hash/CAS and normalized replay preserve a single immutable preview", async () => {
    const f = await pausedFixture(), request = await input(f, "  Restrict\n evidence  to Ａ   ");
    const target = (await nodes(f))[0]!;
    const nodeRequest = { id: request.id, nodeId: target.publicId, expectedNodeVersion: target.version,
      expectedRunVersion: request.expectedRunVersion, requestKey: request.requestKey, constraint: request.constraint };
    for (const invalid of [
      { ...request, nodeId: target.publicId }, { ...request, expectedNodeVersion: target.version },
      { ...request, targetNodeKey: "retrieve" }, { ...request, scope: undefined },
      { ...nodeRequest, expectedPlanVersionId: request.expectedPlanVersionId },
      { ...nodeRequest, expectedPlanContentHash: request.expectedPlanContentHash },
      { ...request, expectedPlanVersionId: f.version.id }, { ...request, expectedPlanVersionId: "invalid" },
      { ...request, expectedPlanContentHash: "a".repeat(63) }, { ...request, expectedPlanContentHash: "A".repeat(64) },
      { ...request, executionBasisVersion: 2 }, { ...request, budget: {} }
    ]) await denied(f, () => f.actor.agentRuns.proposeReplan(invalid as ProposeInput), "BAD_REQUEST");
    const other = await pausedFixture();
    for (const invalid of [
      { ...request, expectedPlanVersionId: randomUUID() }, { ...request, expectedPlanVersionId: other.version.publicId },
      { ...request, expectedPlanContentHash: "0".repeat(64) }, { ...request, expectedRunVersion: request.expectedRunVersion + 1 }
    ]) await denied(f, () => f.actor.agentRuns.proposeReplan(invalid), "CONFLICT");
    const before = await footprint(f), callCount = calls.length;
    const result = await f.actor.agentRuns.proposeReplan(request), preview = result.replan;
    assert.equal(result.idempotent, false);
    assert.equal(preview.scope, "plan"); assert.equal(preview.targetNodeKey, null);
    assert.equal(preview.constraint, "Restrict evidence to A");
    assert.deepEqual(preview.nodes.map((node) => node.action), ["rerun", "rerun", "rerun"]);
    const after = await footprint(f);
    for (const key of ["run", "bindings", "nodes", "commands", "steps", "plan", "revisions", "proposals"] as const) assert.deepEqual(after[key], before[key]);
    assert.deepEqual(after.versions.slice(0, -1), before.versions);
    assert.equal(after.versions.length, before.versions.length + 1);
    const candidate = contract.validateResearchPlan(after.versions.at(-1)!.planJson).plan;
    assert.deepEqual(candidate, { ...f.validated.plan, constraints: [...f.validated.plan.constraints, preview.constraint], executionBasisVersion: 2 });
    assert.equal(after.versions.at(-1)!.parentVersionId, f.version.id);
    assert.equal(after.versions.at(-1)!.status, "draft");
    assert.equal(calls.length, callCount);
    assert.equal(JSON.stringify(after.audits).includes(preview.constraint), false, "audit must not contain the constraint text");
    const replay = await f.actor.agentRuns.proposeReplan({ ...request, constraint: "Restrict evidence to A" });
    assert.equal(replay.replan.id, preview.id); assert.equal(replay.idempotent, true);
    assert.deepEqual(await footprint(f), after);
    await denied(f, () => f.actor.agentRuns.proposeReplan({ ...request, constraint: "Another constraint" }), "CONFLICT");
    await denied(f, () => f.actor.agentRuns.proposeReplan(nodeRequest), "CONFLICT");
    await denied(f, () => f.actor.agentRuns.proposeReplan({ ...request, requestKey: randomUUID() }), "CONFLICT");
    const approve = await decision(f, preview);
    for (const invalid of [{ ...approve, expectedRunVersion: approve.expectedRunVersion + 1 },
      { ...approve, expectedReplanVersion: approve.expectedReplanVersion + 1 }, { ...approve, previewHash: "0".repeat(64) }]) {
      await denied(f, () => f.actor.agentRuns.decideReplan(invalid), "CONFLICT");
    }
  });

  await t.test("concurrent same-key global replay and node-vs-plan proposals produce one active preview", async () => {
    const f = await pausedFixture(), request = await input(f);
    const results = await Promise.all(Array.from({ length: 8 }, () => f.actor.agentRuns.proposeReplan(request)));
    assert.equal(new Set(results.map((result) => result.replan.id)).size, 1);
    assert.equal(results.filter((result) => !result.idempotent).length, 1);
    assert.equal((await footprint(f)).versions.length, 2);
    const mixed = await pausedFixture(), planInput = await input(mixed), target = (await nodes(mixed))[0]!;
    const outcomes = await Promise.allSettled([
      mixed.actor.agentRuns.proposeReplan(planInput),
      mixed.actor.agentRuns.proposeReplan({ id: mixed.row.publicId, nodeId: target.publicId, expectedNodeVersion: target.version,
        expectedRunVersion: planInput.expectedRunVersion, requestKey: randomUUID(), constraint: "Node-specific evidence restriction" })
    ]);
    assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 1);
    const failure = outcomes.find((result) => result.status === "rejected");
    assert.ok(failure?.status === "rejected"); assert.equal(failure.reason.code, "CONFLICT");
    const state = await footprint(mixed);
    assert.equal(state.versions.length, 2); assert.equal(state.replans.length, 1); assert.equal(state.impacts.length, 3);
  });

  await t.test("reject is idempotent and leaves the binding, old plan and outputs unchanged", async () => {
    const f = await pausedFixture(), preview = (await f.actor.agentRuns.proposeReplan(await input(f))).replan;
    const before = await footprint(f), request = await decision(f, preview, "reject");
    const result = await f.actor.agentRuns.decideReplan(request);
    assert.equal(result.replan.status, "rejected");
    const after = await footprint(f);
    for (const key of ["bindings", "nodes", "plan", "steps", "revisions", "proposals"] as const) assert.deepEqual(after[key], before[key]);
    assert.deepEqual(after.versions[0], before.versions[0]);
    assert.equal((await f.actor.agentRuns.decideReplan(request)).command.idempotent, true);
    assert.deepEqual(await footprint(f), after);
  });

  await t.test("approval reruns successful retrieval and model nodes, preserves cumulative budgets and sends the global constraint", async () => {
    const f = await fixture(actors.owner, true), visited: string[] = [], callStart = calls.length;
    await bounded(loop.executeAgentRun(f.row.id, { beforePlanNode: async (key) => { visited.push(key); } }));
    assert.deepEqual(visited, ["retrieve", "analyze"]);
    assert.equal(calls.length, callStart + 1);
    await pause(f);
    // Model usage comes from the real call; these nonzero historical counters prove that
    // the plan switch also preserves accounting not exercised by this read-only tool.
    await db.update(s.researchPlanNodeRuns).set({ usedToolCalls: 2, usedReasoningTokens: 3, activeWallTimeMs: 321 })
      .where(and(eq(s.researchPlanNodeRuns.runId, f.row.id), eq(s.researchPlanNodeRuns.nodeKey, "retrieve")));
    const oldNodes = await nodes(f);
    assert.equal(oldNodes[0]?.status, "succeeded");
    const oldBudget = (await view(f)).researchBudget;
    assert.equal(oldBudget?.inputTokens, 31); assert.equal(oldBudget?.outputTokens, 7);
    const preview = (await f.actor.agentRuns.proposeReplan(await input(f, "GLOBAL_SCOPE_MUST_REACH_NEW_MODEL"))).replan;
    const before = await footprint(f), approve = await decision(f, preview);
    const results = await Promise.all(Array.from({ length: 4 }, () => f.actor.agentRuns.decideReplan(approve)));
    assert.equal(new Set(results.map((result) => result.command.id)).size, 1);
    assert.equal(results.filter((result) => !result.command.idempotent).length, 1);
    const after = await footprint(f), replacement = after.nodes.filter((node) => node.status !== "superseded");
    assert.equal(after.run[0]?.status, "paused");
    assert.equal(after.bindings[0]?.planVersionId, after.versions.at(-1)?.id);
    assert.equal(after.plan[0]?.currentVersionId, after.versions.at(-1)?.id);
    assert.deepEqual(after.versions[0]?.planJson, before.versions[0]?.planJson);
    assert.equal(after.versions[0]?.contentHash, before.versions[0]?.contentHash);
    assert.deepEqual(after.steps, before.steps);
    assert.equal(after.run[0]?.activeWallTimeMs, before.run[0]?.activeWallTimeMs);
    assert.equal(after.run[0]?.toolCallCount, before.run[0]?.toolCallCount);
    assert.equal(replacement.length, oldNodes.length);
    for (const old of oldNodes) {
      const current = replacement.find((node) => node.nodeKey === old.nodeKey)!;
      assert.ok(current); assert.equal(current.reusedFromNodeRunId, null); assert.equal(current.outputContent, null);
      assert.notEqual(current.executionBasisHash, old.executionBasisHash);
      for (const key of ["attempt", "maxAttempts", "usedInputTokens", "usedOutputTokens", "usedReasoningTokens", "usedCostMicros",
        "activeWallTimeMs", "usedToolCalls", "maxTokens", "maxWallTimeMs", "maxToolCalls"] as const) assert.equal(current[key], old[key], key);
      assert.equal(after.nodes.find((node) => node.id === old.id)?.outputContent, old.outputContent);
    }
    assert.deepEqual((await view(f)).researchBudget, oldBudget);
    await store.resumeOwnedResearchAgentRun({ runPublicId: f.row.publicId, userId: f.actorId,
      expectedRunVersion: (await view(f)).version, requestKey: randomUUID(),
      auditRecord: { actorId: f.actorId, actorRole: "user", action: "research_agent.run_resume", targetType: "agent_run", outcome: "success" } });
    await bounded(loop.executeAgentRun(f.row.id, { beforePlanNode: async (key) => { visited.push(key); } }));
    assert.deepEqual(visited, ["retrieve", "analyze", "retrieve", "analyze"]);
    assert.equal(calls.length, callStart + 2);
    assert.equal(calls[callStart]!.includes("GLOBAL_SCOPE_MUST_REACH_NEW_MODEL"), false);
    assert.ok(calls[callStart + 1]!.includes("GLOBAL_SCOPE_MUST_REACH_NEW_MODEL"));
    const result = await view(f);
    assert.equal(result.status, "waiting_for_user");
    assert.equal(result.researchBudget?.inputTokens, 62); assert.equal(result.researchBudget?.outputTokens, 14);
    assert.equal(result.researchContext?.planVersionPublicId, preview.candidatePlanVersion.id);
    assert.equal(result.researchContext?.planContentHash, preview.candidatePlanVersion.hash);
    const all = await nodes(f);
    for (const key of ["retrieve", "analyze"]) assert.equal(all.find((node) => node.nodeKey === key && node.status !== "superseded")?.attempt, 2);
    assert.deepEqual((await footprint(f)).steps[0], before.steps[0]);
  });

  await t.test("global approval cannot erase exhausted attempt/token/wall/tool budgets", async () => {
    for (const field of ["attempt", "usedInputTokens", "activeWallTimeMs", "usedToolCalls"] as const) {
      const f = await pausedFixture(), target = (await nodes(f))[0]!;
      const value = { attempt: target.maxAttempts, usedInputTokens: target.maxTokens,
        activeWallTimeMs: target.maxWallTimeMs, usedToolCalls: target.maxToolCalls }[field];
      await db.update(s.researchPlanNodeRuns).set({ [field]: value }).where(eq(s.researchPlanNodeRuns.id, target.id));
      const preview = (await f.actor.agentRuns.proposeReplan(await input(f))).replan;
      const approve = await decision(f, preview);
      await denied(f, () => f.actor.agentRuns.decideReplan(approve), "CONFLICT");
      assert.equal((await view(f)).researchContext?.planVersionId, f.version.id);
    }
  });

  await t.test("global impact null or cross-node base mapping cannot reset inherited budgets", async () => {
    for (const corrupt of ["null", "other-node"] as const) {
      const f = await pausedFixture(), original = (await nodes(f))[1]!;
      const usage = { attempt: 2, usedInputTokens: 123, usedOutputTokens: 45, usedReasoningTokens: 6,
        usedCostMicros: 78, activeWallTimeMs: 345, usedToolCalls: 2 };
      await db.update(s.researchPlanNodeRuns).set(usage).where(eq(s.researchPlanNodeRuns.id, original.id));
      const preview = (await f.actor.agentRuns.proposeReplan(await input(f))).replan;
      const [impact] = await db.select().from(s.agentRunReplanNodes).where(and(
        eq(s.agentRunReplanNodes.runId, f.row.id), eq(s.agentRunReplanNodes.nodeKey, original.nodeKey)));
      assert.ok(impact);
      const other = (await nodes(f))[0]!;
      await db.update(s.agentRunReplanNodes).set(corrupt === "null" ? {
        baseNodeRunId: null, baseNodeSpecHash: null, baseExecutionBasisHash: null
      } : { baseNodeRunId: other.id, baseNodeSpecHash: other.nodeSpecHash, baseExecutionBasisHash: other.executionBasisHash })
        .where(eq(s.agentRunReplanNodes.id, impact.id));
      const approve = await decision(f, preview);
      await denied(f, () => f.actor.agentRuns.decideReplan(approve), "CONFLICT");
      await db.update(s.agentRunReplanNodes).set({ baseNodeRunId: impact.baseNodeRunId,
        baseNodeSpecHash: impact.baseNodeSpecHash, baseExecutionBasisHash: impact.baseExecutionBasisHash })
        .where(eq(s.agentRunReplanNodes.id, impact.id));
      await f.actor.agentRuns.decideReplan(approve);
      const replacement = (await nodes(f)).find((node) => node.nodeKey === original.nodeKey && node.status !== "superseded");
      assert.ok(replacement);
      for (const field of Object.keys(usage) as Array<keyof typeof usage>) assert.equal(replacement[field], usage[field], field);
    }
  });

  await t.test("unknown model dispatch remains reserved after global approval and blocks resume with zero writes", async () => {
    const f = await fixture(actors.owner, true), entered = gate(), release = gate(), callStart = calls.length;
    respond = async () => { entered.release(); await bounded(release.promise); throw new TypeError("Synthetic unknown model receipt"); };
    const execution = loop.executeAgentRun(f.row.id);
    try { await bounded(entered.promise); await pause(f); }
    finally { release.release(); await bounded(execution); respond = async () => completion(); }
    const budget = (await view(f)).researchBudget;
    assert.equal(budget?.unknownCalls, 1); assert.equal(calls.length, callStart + 1);
    const before = await footprint(f), preview = (await f.actor.agentRuns.proposeReplan(await input(f))).replan;
    await f.actor.agentRuns.decideReplan(await decision(f, preview));
    assert.deepEqual((await view(f)).researchBudget, budget);
    const resume = { id: f.row.publicId, expectedRunVersion: (await view(f)).version, requestKey: randomUUID() };
    await denied(f, () => f.actor.agentRuns.resume(resume), "CONFLICT");
    assert.deepEqual((await footprint(f)).steps, before.steps);
    assert.equal(calls.length, callStart + 1);
  });

  await t.test("spent model budget survives global approval and prevents another dispatch after resume", async () => {
    const f = await fixture(actors.owner, true, 512), callStart = calls.length;
    await bounded(loop.executeAgentRun(f.row.id));
    assert.equal(calls.length, callStart + 1);
    await pause(f);
    const budget = (await view(f)).researchBudget;
    assert.equal(budget?.costMicros, 7);
    assert.equal(budget?.maxCostMicros, 512);
    const preview = (await f.actor.agentRuns.proposeReplan(await input(f))).replan;
    await f.actor.agentRuns.decideReplan(await decision(f, preview));
    assert.deepEqual((await view(f)).researchBudget, budget);
    await store.resumeOwnedResearchAgentRun({ runPublicId: f.row.publicId, userId: f.actorId,
      expectedRunVersion: (await view(f)).version, requestKey: randomUUID(),
      auditRecord: { actorId: f.actorId, actorRole: "user", action: "research_agent.run_resume", targetType: "agent_run", outcome: "success" } });
    await bounded(loop.executeAgentRun(f.row.id));
    assert.equal(calls.length, callStart + 1, "remaining budget cannot cover another model reservation");
    assert.equal((await view(f)).status, "failed");
    assert.deepEqual((await view(f)).researchBudget, budget);
  });

  for (const operation of ["propose", "approve"] as const) {
    for (const change of ["revoke", "head"] as const) {
      await t.test(`${operation} rechecks ${change} after the outside identity read and rolls back without side effects`, async () => {
        const f = await pausedFixture(actors.editor), request = await input(f);
        const preview = operation === "approve" ? (await f.actor.agentRuns.proposeReplan(request)).replan : undefined;
        const approve = preview ? await decision(f, preview) : undefined;
        const read = gate(), release = gate(); let interceptions = 0;
        afterQuery = async (sql) => {
          if (!sql.includes("from `agent_runs` inner join `agent_run_research_bindings`")
            || !sql.includes("`agent_run_research_bindings`.`context_packet_hash`")) return;
          afterQuery = undefined; interceptions++; read.release(); await bounded(release.promise);
        };
        const pending = expectCode(operation === "propose" ? f.actor.agentRuns.proposeReplan(request)
          : f.actor.agentRuns.decideReplan(approve!), change === "revoke" ? "FORBIDDEN" : "CONFLICT");
        try {
          await bounded(read.promise);
          if (change === "revoke") {
            await db.update(s.projectMembers).set({ role: "viewer" }).where(and(eq(s.projectMembers.projectId, f.project.id), eq(s.projectMembers.userId, actors.editor)));
          } else {
            const versions = (await footprint(f)).versions;
            const { id: _id, ...base } = versions[0]!;
            const result = await db.insert(s.researchPlanVersions).values({
              ...base, publicId: randomUUID(), parentVersionId: base.parentVersionId, versionNo: versions.length + 1,
              requestKey: randomUUID(), decisionKey: randomUUID()
            });
            await db.update(s.researchPlans).set({ currentVersionId: Number(result[0].insertId) }).where(eq(s.researchPlans.id, f.version.planId));
          }
          const before = await footprint(f); release.release(); await bounded(pending);
          assert.equal(interceptions, 1); assert.deepEqual(await footprint(f), before);
        } finally { afterQuery = undefined; release.release(); await bounded(pending); }
      });
    }
  }

  await t.test("real SQL audit failures roll back propose/approve/reject and leave request keys reusable", async () => {
    for (const operation of ["propose", "approve", "reject"] as const) {
      const f = await pausedFixture(), request = await input(f);
      const preview = operation === "propose" ? undefined : (await f.actor.agentRuns.proposeReplan(request)).replan;
      const decide = preview ? await decision(f, preview, operation === "reject" ? "reject" : "approve") : undefined;
      const invoke = () => operation === "propose" ? f.actor.agentRuns.proposeReplan(request) : f.actor.agentRuns.decideReplan(decide!);
      const before = await footprint(f), count = injectedFailures;
      rejectAudit = true;
      try { await expectCode(invoke(), "INTERNAL_SERVER_ERROR"); } finally { rejectAudit = false; }
      assert.equal(injectedFailures, count + 1);
      assert.deepEqual(await footprint(f), before);
      await invoke();
    }
  });
});
