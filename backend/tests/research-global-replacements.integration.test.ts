import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ResearchPlanNode } from "../src/lib/research-plan-contract.ts";

// Run only after the main thread explicitly hands over 3307. Never provision services here.
const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const MODEL_URL = "http://127.0.0.1:1/global-replacement-fixture/v1/chat/completions";
const modelEnvironment = {
  RESEARCH_PLANNER_MODE: "deterministic", RESEARCH_EXECUTOR_MODE: "deterministic",
  RESEARCH_EXECUTOR_MODEL_ID: "customer-openai", RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION: "0",
  RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION: "1000000", RESEARCH_EXECUTOR_MAX_OUTPUT_TOKENS: "512",
  RESEARCH_EXECUTOR_TIMEOUT_MS: "30000", CUSTOM_LLM_BASE_URL: MODEL_URL.replace(/\/chat\/completions$/, ""),
  CUSTOM_LLM_MODEL: "global-replacement-fixture", CUSTOM_LLM_API_KEY: "fake-key-global-replacement",
  CUSTOM_LLM_TRANSPORT: "openai_chat_completions", CUSTOM_LLM_REASONING: "false",
  DEEPSEEK_USER_SCOPE_SECRET: "fake-secret-global-replacement-isolation"
};
const textHash = (text: string) => createHash("sha256").update(text).digest("hex");

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Global replacement fixture barrier timed out")), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}

function completion() {
  return Response.json({
    id: `fixture-${randomUUID()}`, model: "global-replacement-fixture",
    choices: [{ index: 0, message: { role: "assistant", content: "Synthetic evidence-backed analysis." }, finish_reason: "stop" }],
    usage: { prompt_tokens: 31, completion_tokens: 7, total_tokens: 38 }
  });
}

test("bounded global replacements preserve lineage, authority and transactions on real MySQL", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const priorEnvironment = new Map(Object.keys(modelEnvironment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, modelEnvironment);
  t.after(() => {
    for (const [key, value] of priorEnvironment) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const calls: Array<{ constraints: string[]; node: ResearchPlanNode }> = [];
  const unexpectedFetches: string[] = [];
  let respond = async () => completion();
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== MODEL_URL) unexpectedFetches.push(url);
    assert.equal(url, MODEL_URL, "every fetch is intercepted; only the injected loopback model is permitted");
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "global-replacement-fixture");
    assert.equal(body.stream, false);
    const system = body.messages.find((message: { role: string }) => message.role === "system");
    const task = /<authoritative_task>([\s\S]*?)<\/authoritative_task>/.exec(system?.content ?? "");
    assert.ok(task, "inspect the actual authoritative input, not a match in untrusted history");
    calls.push(JSON.parse(task[1]!));
    return respond();
  });
  t.after(() => assert.deepEqual(unexpectedFetches, []));
  const [{ appRouter }, store, loop, { db, pool }, s, { and, eq, inArray, desc }, contract, users] = await Promise.all([
    import("../src/api/root.ts"), import("../src/lib/agent-run-store.ts"), import("../src/lib/agent-loop.ts"),
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"),
    import("../src/lib/research-plan-contract.ts"), import("./fixtures/research-test-users.ts")
  ]);
  const actors = { owner: 989_951, editor: 989_952, outsider: 989_953, admin: 989_954 };
  const userIds = Object.values(actors), projectIds: number[] = [], runIds: number[] = [];
  let seeded = false;
  const caller = (id: number | null) => appRouter.createCaller({
    user: id === null ? null : { id, name: "Synthetic replacement actor", role: id === actors.admin ? "admin" : "user" },
    authMethod: id === null ? null : "local", requestId: randomUUID(), clientAddressHash: "global-replacement-fixture"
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
      return query("select global_replacement_injected_missing_column from agent_run_replans limit 1");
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
        // Break only this fixture's self references before deleting any replan rows.
        await db.update(s.agentRunReplans).set({ operation: "append", replacesReplanId: null, replacesConstraintHash: null })
          .where(inArray(s.agentRunReplans.runId, runIds));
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
      if (seeded) {
        await db.delete(s.auditLogs).where(inArray(s.auditLogs.actorId, userIds));
        await users.removeResearchTestUsers(userIds);
        assert.equal((await db.select().from(s.agentRuns).where(inArray(s.agentRuns.userId, userIds))).length, 0);
      }
      t.diagnostic("Private replacement fixtures removed; existing 3307 database and services retained");
    } finally { await pool.end(); }
  });
  await users.seedResearchTestUsers(userIds.map((id) => ({ id })));
  seeded = true;
  await db.update(s.users).set({ role: "admin" }).where(eq(s.users.id, actors.admin));

  async function fixture(options: { actorId?: number; model?: boolean; constraints?: string[]; maxCostMicros?: number } = {}) {
    const actorId = options.actorId ?? actors.owner;
    process.env.RESEARCH_EXECUTOR_MODE = options.model ? "model" : "deterministic";
    const project = await owner.researchProjects.create({ title: `Global replacement ${randomUUID()}` });
    projectIds.push(project.id);
    await db.insert(s.projectMembers).values({ projectId: project.id, userId: actors.editor, role: "editor" });
    const manuscript = await owner.researchManuscripts.create({ projectId: project.id, title: "Frozen manuscript", firstHeading: "Evidence" });
    const saved = await owner.researchManuscripts.byId({ projectId: project.id, manuscriptId: manuscript.id });
    assert.ok(saved);
    const draft = await owner.researchPlans.create({
      projectId: project.id, manuscriptId: manuscript.id, manuscriptVersion: saved.version,
      inputRevisionId: saved.currentRevision.id, requestKey: randomUUID(), title: "Replacement fixture plan",
      objective: "Analyze frozen research evidence", constraints: [], sourceRequirements: []
    });
    const [version] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.publicId, draft.plan.currentVersion.id));
    assert.ok(version);
    const node = (key: string, kind: ResearchPlanNode["kind"], dependsOn: string[] = []): ResearchPlanNode => ({
      key, title: key, kind, dependsOn, instructions: `REPLACEMENT_TASK=${key}; use frozen evidence.`,
      requiresUserApproval: kind === "review", sourceRequirements: [], budget: { maxTokens: 16000, maxWallTimeMs: 90000, maxToolCalls: 10 }
    });
    const validated = contract.validateResearchPlan({
      ...contract.validateResearchPlan(version.planJson).plan,
      constraints: options.constraints ?? ["Original immutable restriction"],
      nodes: [node("retrieve", "retrieve"), node("analyze", "analyze", ["retrieve"]),
        node("outline", "outline", ["analyze"]), node("review", "review", ["outline"])],
      budget: { maxTokens: 64000, maxCostMicros: options.maxCostMicros ?? 1000000,
        maxWallTimeMs: 360000, maxToolCalls: 40, maxConcurrency: 1 }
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
        sourceSnapshotIds: [], ...(options.model ? { executionConfirmation: store.getResearchExecutionPreview().confirmationHash! } : {}),
        approvedPlan: { planId: version.planId, planVersionId: version.id, contentHash: validated.contentHash } }
    })).row;
    runIds.push(row.id);
    await actor.agentRuns.pause({ id: row.publicId, expectedRunVersion: row.version, requestKey: randomUUID() });
    return { project, manuscript, version, validated, row, actor, actorId, revisionId: saved.currentRevision.id };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const nodes = (f: Fixture) => db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, f.row.id))
    .orderBy(s.researchPlanNodeRuns.id);
  const view = async (f: Fixture) => (await f.actor.agentRuns.status({ id: f.row.publicId })).run;
  const list = async (f: Fixture) => (await f.actor.agentRuns.replans({ id: f.row.publicId })).items;
  const planVersion = async (publicId: string) => {
    const [version] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.publicId, publicId));
    assert.ok(version); return version;
  };
  async function input(f: Fixture, constraint: string) {
    const status = await view(f), context = status.researchContext;
    assert.ok(context?.planVersionPublicId && context.planContentHash);
    return { scope: "plan" as const, id: f.row.publicId, expectedRunVersion: status.version,
      expectedPlanVersionId: context.planVersionPublicId, expectedPlanContentHash: context.planContentHash,
      requestKey: randomUUID(), constraint };
  }
  const replacement = async (f: Fixture, target: Preview, constraint: string) => ({
    ...await input(f, constraint), operation: "replace" as const,
    targetReplanId: target.id, expectedTargetConstraintHash: target.constraintHash
  });
  const decision = async (f: Fixture, preview: Preview, action: "approve" | "reject" = "approve") => ({
    id: f.row.publicId, replanId: preview.id, expectedRunVersion: (await view(f)).version,
    expectedReplanVersion: preview.version, previewHash: preview.previewHash, decision: action,
    requestKey: randomUUID(), ...(action === "reject" ? { reason: "Keep the currently approved constraint" } : {})
  });
  const approve = async (f: Fixture, preview: Preview) => (await f.actor.agentRuns.decideReplan(await decision(f, preview))).replan;
  const append = async (f: Fixture, constraint = "GLOBAL_A") => approve(f, (await f.actor.agentRuns.proposeReplan(await input(f, constraint))).replan);
  async function nodeInput(f: Fixture) {
    const node = (await nodes(f)).find((node) => node.nodeKey === "analyze" && node.status !== "superseded")!;
    return { id: f.row.publicId, nodeId: node.publicId, expectedNodeVersion: node.version,
      expectedRunVersion: (await view(f)).version, requestKey: randomUUID(), constraint: "Retain this node-only restriction" };
  }
  // Resume through the same store used by the API, then await the loop explicitly to avoid a detached worker.
  const resume = async (f: Fixture) => store.resumeOwnedResearchAgentRun({
    runPublicId: f.row.publicId, userId: f.actorId, expectedRunVersion: (await view(f)).version, requestKey: randomUUID(),
    auditRecord: { actorId: f.actorId, actorRole: "user", action: "research_agent.run_resume", targetType: "agent_run", outcome: "success" }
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
      sources: await db.select().from(s.agentRunResearchSources).where(eq(s.agentRunResearchSources.runId, f.row.id)),
      plan: await db.select().from(s.researchPlans).where(eq(s.researchPlans.id, f.version.planId)),
      versions: await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.planId, f.version.planId)).orderBy(s.researchPlanVersions.id),
      revisions: await db.select().from(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.manuscriptId, f.manuscript.id)),
      proposals: await db.select().from(s.manuscriptProposals).where(eq(s.manuscriptProposals.manuscriptId, f.manuscript.id)),
      audits: await db.select().from(s.auditLogs).where(inArray(s.auditLogs.actorId, userIds)).orderBy(s.auditLogs.id)
    };
  }
  const expectCode = (operation: Promise<unknown>, code: string) => assert.rejects(operation, (error: unknown) => {
    const actual = (error as { code?: string }).code;
    assert.equal(actual, code); return true;
  });
  async function denied(f: Fixture, operation: () => Promise<unknown>, code = "CONFLICT") {
    const before = await footprint(f), callCount = calls.length;
    await expectCode(operation(), code);
    assert.deepEqual(await footprint(f), before, "denial must not leave a preview, command, binding, audit or usage write");
    assert.equal(calls.length, callCount);
  }
  async function eligibility(f: Fixture, target: Preview, replaceable: boolean) {
    const item = (await list(f)).find((item) => item.id === target.id);
    assert.ok(item); assert.equal(item.replaceable, replaceable);
    const context = (await view(f)).researchContext!;
    assert.deepEqual(item.replacementBasePlanVersion, replaceable
      ? { id: context.planVersionPublicId, hash: context.planContentHash } : null);
    return item;
  }

  await t.test("A -> B -> A -> C -> A follows immutable ancestry across node/global appends without reviving old A", async () => {
    const f = await fixture(), original = await planVersion(f.version.publicId);
    const a = await append(f, "First global A"), unrelated = await append(f, "Unrelated global restriction");
    const node = await approve(f, (await f.actor.agentRuns.proposeReplan(await nodeInput(f))).replan);
    assert.equal(a.operation, "append"); assert.equal(a.replaces, null);
    assert.equal(node.operation, "append"); assert.equal(node.replaces, null);
    await eligibility(f, node, false);
    const history = await footprint(f);
    let target = a;
    for (const constraint of ["Corrected global B", a.constraint, "Corrected global C", a.constraint]) {
      await eligibility(f, target, true);
      const before = await footprint(f), base = before.versions.find((version) => version.id === before.bindings[0]!.planVersionId)!;
      const preview = (await f.actor.agentRuns.proposeReplan(await replacement(f, target, constraint))).replan;
      assert.equal(preview.operation, "replace"); assert.equal(preview.scope, "plan"); assert.equal(preview.targetNodeKey, null);
      assert.deepEqual(preview.replaces, { replanId: target.id, constraintHash: target.constraintHash, constraint: target.constraint });
      assert.deepEqual(preview.nodes.map((node) => node.action), ["rerun", "rerun", "rerun", "rerun"]);
      await eligibility(f, preview, false);
      const candidate = await planVersion(preview.candidatePlanVersion.id);
      assert.equal(candidate.parentVersionId, base.id);
      assert.deepEqual(candidate.planJson, { ...contract.validateResearchPlan(base.planJson).plan,
        constraints: ["Original immutable restriction", constraint, unrelated.constraint] });
      const proposed = await footprint(f);
      for (const key of ["run", "bindings", "nodes", "commands", "steps", "plan", "revisions", "proposals"] as const) {
        assert.deepEqual(proposed[key], before[key], `proposal cannot change ${key}`);
      }
      const stored = proposed.replans.find((row) => row.publicId === preview.id)!;
      assert.equal(stored.operation, "replace");
      assert.equal(stored.replacesReplanId, proposed.replans.find((row) => row.publicId === target.id)!.id);
      assert.equal(stored.replacesConstraintHash, target.constraintHash);
      const next = await approve(f, preview);
      assert.equal((await view(f)).status, "paused");
      await eligibility(f, target, false); await eligibility(f, next, true); await eligibility(f, unrelated, true);
      await eligibility(f, a, false);
      if (constraint === a.constraint) {
        await denied(f, async () => f.actor.agentRuns.proposeReplan(await replacement(f, a, "Old A cannot reclaim this identical text")));
      }
      assert.deepEqual((await list(f)).find((item) => item.id === next.id)!.replaces, preview.replaces);
      target = next;
    }
    assert.equal(target.constraintHash, a.constraintHash);
    assert.equal(a.constraintHash, textHash("First global A"));
    const stale = await replacement(f, a, "Old A must not be resurrected");
    await denied(f, () => f.actor.agentRuns.proposeReplan(stale));
    const after = await footprint(f);
    assert.deepEqual(after.replans.slice(0, history.replans.length), history.replans, "old text, hashes and decisions remain immutable");
    const old = await planVersion(original.publicId);
    assert.deepEqual(old.planJson, original.planJson); assert.equal(old.contentHash, original.contentHash);
    for (const oldVersion of history.versions) {
      const current = after.versions.find((version) => version.id === oldVersion.id)!;
      assert.deepEqual(current.planJson, oldVersion.planJson); assert.equal(current.contentHash, oldVersion.contentHash);
    }
  });

  await t.test("replacement enforces server-selected targets, 500 characters and 30 slots; reject never binds the candidate", async () => {
    const initial = Array.from({ length: 29 }, (_, index) => `Initial restriction ${index}`);
    const f = await fixture({ constraints: initial }), a = await append(f, "Global A");
    const request = await replacement(f, a, "R".repeat(500));
    for (const invalid of [
      { ...request, constraint: "R".repeat(501) }, { ...request, constraint: " \n " },
      { ...request, targetReplanId: undefined }, { ...request, expectedTargetConstraintHash: undefined },
      { ...request, expectedTargetConstraintHash: "A".repeat(64) }, { ...request, targetReplanId: 1 },
      { ...request, index: 0 }, { ...request, constraintIndex: 0 },
      { ...request, scope: "node", ...await nodeInput(f) }, { ...request, operation: "append" }
    ]) await denied(f, () => f.actor.agentRuns.proposeReplan(invalid as ProposeInput), "BAD_REQUEST");
    await denied(f, () => f.actor.agentRuns.proposeReplan({ ...request, expectedTargetConstraintHash: "0".repeat(64) }));
    await denied(f, () => f.actor.agentRuns.proposeReplan({ ...request, expectedPlanVersionId: f.version.publicId }));
    await denied(f, () => f.actor.agentRuns.proposeReplan({ ...request, expectedPlanContentHash: "0".repeat(64) }));
    await denied(f, () => f.actor.agentRuns.proposeReplan({ ...request, expectedRunVersion: request.expectedRunVersion + 1 }));
    await denied(f, () => f.actor.agentRuns.proposeReplan({ ...request, constraint: "  Global\n \uff21  " }));
    await denied(f, () => f.actor.agentRuns.proposeReplan({ ...request, constraint: "Initial restriction 0" }), "BAD_REQUEST");
    await denied(f, async () => f.actor.agentRuns.proposeReplan(await input(f, "A forbidden thirty-first constraint")), "BAD_REQUEST");
    const preview = (await f.actor.agentRuns.proposeReplan(request)).replan;
    assert.deepEqual(contract.validateResearchPlan((await planVersion(preview.candidatePlanVersion.id)).planJson).plan.constraints,
      [...initial, "R".repeat(500)]);
    const before = await footprint(f), reject = await decision(f, preview, "reject");
    assert.equal((await f.actor.agentRuns.decideReplan(reject)).replan.status, "rejected");
    const after = await footprint(f);
    for (const key of ["bindings", "nodes", "plan", "steps", "revisions", "proposals"] as const) assert.deepEqual(after[key], before[key]);
    assert.equal((await view(f)).status, "paused");
    assert.equal((await f.actor.agentRuns.decideReplan(reject)).command.idempotent, true);
    assert.deepEqual(await footprint(f), after);
    await eligibility(f, preview, false); await eligibility(f, a, true);
    const retry = (await f.actor.agentRuns.proposeReplan(await replacement(f, a, "R".repeat(500)))).replan;
    await approve(f, retry);
    assert.equal(contract.validateResearchPlan((await planVersion(retry.candidatePlanVersion.id)).planJson).plan.constraints.length, 30);
  });

  await t.test("initial, node, foreign-run, rejected and off-chain targets never acquire replacement authority", async () => {
    const f = await fixture(), a = await append(f);
    const node = await approve(f, (await f.actor.agentRuns.proposeReplan(await nodeInput(f))).replan);
    await denied(f, async () => f.actor.agentRuns.proposeReplan({ ...await replacement(f, a, "Correction"),
      targetReplanId: f.version.publicId, expectedTargetConstraintHash: textHash(f.validated.plan.constraints[0]!) }));
    await denied(f, async () => f.actor.agentRuns.proposeReplan(await replacement(f, node, "Cannot replace a node constraint")));

    // A second run on the exact same approved plan inherits its text, not the first run's correction rights.
    const context = (await view(f)).researchContext!;
    const otherRow = (await store.startAgentRun({
      userId: f.actorId, requestKey: randomUUID(), sessionId: randomUUID(), goal: f.validated.plan.objective, plannedTools: [],
      researchContext: { projectId: f.project.id, manuscriptId: f.manuscript.id, inputRevisionId: f.revisionId,
        sourceSnapshotIds: [], approvedPlan: { planId: f.version.planId,
          planVersionId: context.planVersionId!, contentHash: context.planContentHash! } }
    })).row;
    runIds.push(otherRow.id);
    await f.actor.agentRuns.pause({ id: otherRow.publicId, expectedRunVersion: otherRow.version, requestKey: randomUUID() });
    const other = { ...f, row: otherRow };
    await denied(other, async () => other.actor.agentRuns.proposeReplan(await replacement(other, a, "Foreign run correction")));
    assert.deepEqual(await list(other), []);

    const branch = (await f.actor.agentRuns.proposeReplan(await replacement(f, a, "GLOBAL_B"))).replan;
    await denied(f, async () => f.actor.agentRuns.proposeReplan(await replacement(f, branch, "Unapproved correction")));
    await f.actor.agentRuns.decideReplan(await decision(f, branch, "reject"));
    await denied(f, async () => f.actor.agentRuns.proposeReplan(await replacement(f, branch, "Rejected correction")));
    const b = await approve(f, (await f.actor.agentRuns.proposeReplan(await replacement(f, a, branch.constraint))).replan);
    assert.equal(b.constraintHash, branch.constraintHash);
    await eligibility(f, branch, false); await eligibility(f, a, false); await eligibility(f, b, true);

    // Simulate an approved sibling with the same text/hash and a consistent approved count.
    // Only actual ancestry can distinguish it from the current head's approved replacement.
    const state = await footprint(f), branchRow = state.replans.find((row) => row.publicId === branch.id)!;
    await db.update(s.agentRunReplans).set({ status: "approved" }).where(eq(s.agentRunReplans.id, branchRow.id));
    await db.update(s.researchPlanVersions).set({ status: "approved" }).where(eq(s.researchPlanVersions.id, branchRow.candidatePlanVersionId));
    await db.update(s.agentRunResearchBindings).set({ replanCount: state.bindings[0]!.replanCount + 1 })
      .where(eq(s.agentRunResearchBindings.runId, f.row.id));
    try {
      const history = await list(f);
      assert.equal(history.length, state.replans.length);
      assert.ok(history.every((item) => !item.replaceable && item.replacementBasePlanVersion === null));
      await denied(f, async () => f.actor.agentRuns.proposeReplan(await replacement(f, branch, "Sibling correction")));
      await denied(f, async () => f.actor.agentRuns.proposeReplan(await replacement(f, b, "Incomplete lineage correction")));
    } finally {
      await db.update(s.agentRunReplans).set({ status: "rejected" }).where(eq(s.agentRunReplans.id, branchRow.id));
      await db.update(s.researchPlanVersions).set({ status: "rejected" }).where(eq(s.researchPlanVersions.id, branchRow.candidatePlanVersionId));
      await db.update(s.agentRunResearchBindings).set({ replanCount: state.bindings[0]!.replanCount })
        .where(eq(s.agentRunResearchBindings.runId, f.row.id));
    }
    await eligibility(f, b, true);
  });

  await t.test("approval stays paused, preserves every node's accounting and reruns with only the corrected authoritative input", async () => {
    const f = await fixture({ model: true }), a = await append(f, "OBSOLETE_GLOBAL_A"), visited: string[] = [];
    const callStart = calls.length;
    await resume(f);
    await bounded(loop.executeAgentRun(f.row.id, { beforePlanNode: async (key) => { visited.push(key); } }));
    assert.deepEqual(visited, ["retrieve", "analyze", "outline"]);
    assert.equal(calls.length, callStart + 2);
    await eligibility(f, a, false);
    await f.actor.agentRuns.pause({ id: f.row.publicId, expectedRunVersion: (await view(f)).version, requestKey: randomUUID() });
    // Distinct historical counters catch cross-node copying as well as accidental zeroing.
    const active = (await nodes(f)).filter((node) => node.status !== "superseded");
    for (const [index, node] of active.entries()) {
      await db.update(s.researchPlanNodeRuns).set({ usedToolCalls: index + 1, usedReasoningTokens: index + 2,
        activeWallTimeMs: (index + 1) * 101 }).where(eq(s.researchPlanNodeRuns.id, node.id));
    }
    const before = await footprint(f), budget = (await view(f)).researchBudget;
    assert.equal(budget?.inputTokens, 62); assert.equal(budget?.outputTokens, 14);
    const preview = (await f.actor.agentRuns.proposeReplan(await replacement(f, a, "CORRECTED_GLOBAL_B"))).replan;
    await approve(f, preview);
    const after = await footprint(f), current = after.nodes.filter((node) => node.status !== "superseded");
    assert.equal(after.run[0]!.status, "paused");
    assert.equal(after.bindings[0]!.planVersionId, (await planVersion(preview.candidatePlanVersion.id)).id);
    assert.equal(after.plan[0]!.currentVersionId, after.bindings[0]!.planVersionId);
    assert.equal(after.bindings[0]!.replanCount, before.bindings[0]!.replanCount + 1);
    assert.equal(after.bindings[0]!.constraintBytes, before.bindings[0]!.constraintBytes + Buffer.byteLength(preview.constraint));
    assert.equal(current.length, active.length);
    for (const old of before.nodes.filter((node) => node.status !== "superseded")) {
      const next = current.find((node) => node.nodeKey === old.nodeKey)!;
      assert.ok(next); assert.notEqual(next.id, old.id);
      assert.equal(next.reusedFromNodeRunId, null); assert.equal(next.outputContent, null); assert.equal(next.executionInputHash, null);
      assert.notEqual(next.executionBasisHash, old.executionBasisHash);
      for (const key of ["attempt", "maxAttempts", "usedInputTokens", "usedOutputTokens", "usedReasoningTokens", "usedCostMicros",
        "activeWallTimeMs", "usedToolCalls", "maxTokens", "maxCostMicros", "maxWallTimeMs", "maxToolCalls"] as const) {
        assert.equal(next[key], old[key], `${old.nodeKey}.${key}`);
      }
      const historical = after.nodes.find((node) => node.id === old.id)!;
      assert.equal(historical.status, "superseded"); assert.equal(historical.outputContent, old.outputContent);
      assert.equal(historical.outputHash, old.outputHash); assert.equal(historical.executionInputHash, old.executionInputHash);
    }
    assert.deepEqual(after.steps, before.steps);
    assert.equal(after.run[0]!.activeWallTimeMs, before.run[0]!.activeWallTimeMs);
    assert.equal(after.run[0]!.toolCallCount, before.run[0]!.toolCallCount);
    assert.deepEqual((await view(f)).researchBudget, budget);
    await bounded(loop.executeAgentRun(f.row.id));
    assert.equal(calls.length, callStart + 2, "approval alone cannot dispatch another node");
    await resume(f);
    await bounded(loop.executeAgentRun(f.row.id, { beforePlanNode: async (key) => { visited.push(key); } }));
    assert.deepEqual(visited, ["retrieve", "analyze", "outline", "retrieve", "analyze", "outline"]);
    assert.equal(calls.length, callStart + 4);
    for (const call of calls.slice(callStart, callStart + 2)) {
      assert.deepEqual(call.constraints, ["Original immutable restriction", a.constraint]);
    }
    for (const call of calls.slice(callStart + 2)) {
      assert.deepEqual(call.constraints, ["Original immutable restriction", preview.constraint]);
      assert.ok(["analyze", "outline"].includes(call.node.key));
    }
    const result = await view(f);
    assert.equal(result.status, "waiting_for_user");
    assert.equal(result.researchContext?.planVersionPublicId, preview.candidatePlanVersion.id);
    assert.equal(result.researchContext?.planContentHash, preview.candidatePlanVersion.hash);
    assert.equal(result.researchBudget?.inputTokens, 124); assert.equal(result.researchBudget?.outputTokens, 28);
    for (const node of (await nodes(f)).filter((node) => node.status !== "superseded" && node.nodeKey !== "review")) {
      assert.equal(node.attempt, 2, node.nodeKey);
    }
  });

  await t.test("replacement cannot escape exhausted budgets or borrow another node's attempt history", async () => {
    const f = await fixture(), a = await append(f), old = (await nodes(f)).filter((node) => node.status !== "superseded");
    const target = old.find((node) => node.nodeKey === "outline")!;
    const preview = (await f.actor.agentRuns.proposeReplan(await replacement(f, a, "Budget-preserving correction"))).replan;
    const state = await footprint(f), impact = state.impacts.find((item) => item.replanId === state.replans.at(-1)!.id && item.nodeKey === target.nodeKey)!;
    const approveInput = await decision(f, preview);
    for (const field of ["attempt", "usedInputTokens", "activeWallTimeMs", "usedToolCalls"] as const) {
      const exhausted = { attempt: target.maxAttempts, usedInputTokens: target.maxTokens,
        activeWallTimeMs: target.maxWallTimeMs, usedToolCalls: target.maxToolCalls }[field];
      await db.update(s.researchPlanNodeRuns).set({ [field]: exhausted }).where(eq(s.researchPlanNodeRuns.id, target.id));
      try { await denied(f, () => f.actor.agentRuns.decideReplan(approveInput)); }
      finally { await db.update(s.researchPlanNodeRuns).set({ [field]: target[field] }).where(eq(s.researchPlanNodeRuns.id, target.id)); }
    }
    for (const change of [
      { baseNodeRunId: null, baseNodeSpecHash: null, baseExecutionBasisHash: null },
      { baseNodeRunId: old[0]!.id, baseNodeSpecHash: old[0]!.nodeSpecHash, baseExecutionBasisHash: old[0]!.executionBasisHash }
    ]) {
      await db.update(s.agentRunReplanNodes).set(change).where(eq(s.agentRunReplanNodes.id, impact.id));
      try { await denied(f, () => f.actor.agentRuns.decideReplan(approveInput)); }
      finally {
        await db.update(s.agentRunReplanNodes).set({ baseNodeRunId: impact.baseNodeRunId,
          baseNodeSpecHash: impact.baseNodeSpecHash, baseExecutionBasisHash: impact.baseExecutionBasisHash })
          .where(eq(s.agentRunReplanNodes.id, impact.id));
      }
    }
    await f.actor.agentRuns.decideReplan(approveInput);
  });

  await t.test("unknown model receipts remain reserved across replacement and block resume without any new dispatch", async () => {
    const f = await fixture({ model: true }), a = await append(f), entered = gate(), release = gate(), callStart = calls.length;
    respond = async () => { entered.release(); await bounded(release.promise); throw new TypeError("Synthetic unknown model receipt"); };
    await resume(f);
    const execution = loop.executeAgentRun(f.row.id);
    try {
      await bounded(entered.promise);
      await f.actor.agentRuns.pause({ id: f.row.publicId, expectedRunVersion: (await view(f)).version, requestKey: randomUUID() });
    } finally { release.release(); await bounded(execution); respond = async () => completion(); }
    const budget = (await view(f)).researchBudget, before = await footprint(f);
    assert.equal(budget?.unknownCalls, 1); assert.equal(calls.length, callStart + 1);
    const preview = (await f.actor.agentRuns.proposeReplan(await replacement(f, a, "Correction cannot forgive an unknown call"))).replan;
    await approve(f, preview);
    assert.deepEqual((await view(f)).researchBudget, budget);
    assert.deepEqual((await footprint(f)).steps, before.steps);
    const request = { id: f.row.publicId, expectedRunVersion: (await view(f)).version, requestKey: randomUUID() };
    await denied(f, () => f.actor.agentRuns.resume(request));
    assert.equal(calls.length, callStart + 1);
  });

  await t.test("spent model cost survives replacement and cannot fund another reservation", async () => {
    // 519 permits exactly two 512-micro reservations when each completed call costs seven.
    const f = await fixture({ model: true, maxCostMicros: 519 }), a = await append(f), callStart = calls.length;
    await resume(f); await bounded(loop.executeAgentRun(f.row.id));
    assert.equal(calls.length, callStart + 2);
    await f.actor.agentRuns.pause({ id: f.row.publicId, expectedRunVersion: (await view(f)).version, requestKey: randomUUID() });
    const budget = (await view(f)).researchBudget;
    assert.equal(budget?.costMicros, 14); assert.equal(budget?.maxCostMicros, 519);
    await approve(f, (await f.actor.agentRuns.proposeReplan(await replacement(f, a, "Correction retains spent cost"))).replan);
    assert.deepEqual((await view(f)).researchBudget, budget);
    await resume(f); await bounded(loop.executeAgentRun(f.row.id));
    assert.equal(calls.length, callStart + 2);
    assert.equal((await view(f)).status, "failed");
    assert.deepEqual((await view(f)).researchBudget, budget);
  });

  await t.test("concurrent replay creates one preview/command; target identity and decision CAS cannot be replayed differently", async () => {
    const f = await fixture(), a = await append(f, "Global A"), other = await append(f, "Independent global restriction");
    const request = await replacement(f, a, "  Corrected\n global  \uff22  "), before = await footprint(f);
    const results = await Promise.all(Array.from({ length: 4 }, () => f.actor.agentRuns.proposeReplan(request)));
    assert.equal(new Set(results.map((result) => result.replan.id)).size, 1);
    assert.equal(results.filter((result) => !result.idempotent).length, 1);
    const preview = results[0]!.replan, proposed = await footprint(f);
    assert.equal(preview.constraint, "Corrected global B");
    assert.equal(preview.constraintHash, textHash("Corrected global B"));
    assert.equal(proposed.replans.length, before.replans.length + 1);
    assert.equal(proposed.versions.length, before.versions.length + 1);
    assert.equal(proposed.impacts.length, before.impacts.length + 4);
    const replay = await f.actor.agentRuns.proposeReplan({ ...request, constraint: preview.constraint });
    assert.equal(replay.idempotent, true); assert.equal(replay.replan.id, preview.id);
    assert.deepEqual(await footprint(f), proposed);
    await denied(f, () => f.actor.agentRuns.proposeReplan({ ...request,
      targetReplanId: other.id, expectedTargetConstraintHash: other.constraintHash }));
    await denied(f, () => f.actor.agentRuns.proposeReplan({ ...request, constraint: "Different correction" }));
    await denied(f, () => f.actor.agentRuns.proposeReplan({ ...request, expectedRunVersion: request.expectedRunVersion + 1 }));
    const approveInput = await decision(f, preview);
    for (const stale of [
      { ...approveInput, expectedRunVersion: approveInput.expectedRunVersion + 1 },
      { ...approveInput, expectedReplanVersion: approveInput.expectedReplanVersion + 1 },
      { ...approveInput, previewHash: "0".repeat(64) }
    ]) await denied(f, () => f.actor.agentRuns.decideReplan(stale));
    const decisions = await Promise.all(Array.from({ length: 4 }, () => f.actor.agentRuns.decideReplan(approveInput)));
    assert.equal(new Set(decisions.map((result) => result.command.id)).size, 1);
    assert.equal(decisions.filter((result) => !result.command.idempotent).length, 1);
    const approved = await footprint(f);
    assert.equal(approved.commands.length, before.commands.length + 1);
    assert.equal(approved.bindings[0]!.version, before.bindings[0]!.version + 1);
    assert.equal(approved.nodes.length, before.nodes.length + 4);
    assert.equal(approved.run[0]!.status, "paused");
    assert.equal(JSON.stringify(approved.audits).includes(preview.constraint), false, "audit stores hashes, not correction text");
    await denied(f, () => f.actor.agentRuns.decideReplan({ ...approveInput, decision: "reject", reason: "A conflicting decision" }));

    const replaceInput = await replacement(f, preview, "Next global correction"), nodeRequest = await nodeInput(f);
    const proposals = await Promise.allSettled([
      f.actor.agentRuns.proposeReplan(replaceInput), f.actor.agentRuns.proposeReplan(nodeRequest)
    ]);
    const winners = proposals.filter((result) => result.status === "fulfilled");
    const losers = proposals.filter((result) => result.status === "rejected");
    assert.equal(winners.length, 1); assert.equal(losers.length, 1); assert.equal(losers[0]!.reason.code, "CONFLICT");
    const winner = winners[0]!.value.replan, competing = await footprint(f);
    assert.equal(competing.replans.length, approved.replans.length + 1);
    assert.equal(competing.versions.length, approved.versions.length + 1);
    const yes = await decision(f, winner), no = await decision(f, winner, "reject");
    const outcomes = await Promise.allSettled([f.actor.agentRuns.decideReplan(yes), f.actor.agentRuns.decideReplan(no)]);
    assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = outcomes.find((result) => result.status === "rejected");
    assert.ok(rejected?.status === "rejected"); assert.equal(rejected.reason.code, "CONFLICT");
    const settled = await footprint(f), approvedDecision = outcomes[0]!.status === "fulfilled";
    assert.equal(settled.commands.length, competing.commands.length + 1);
    assert.equal(settled.run[0]!.version, competing.run[0]!.version + 1);
    assert.equal(settled.run[0]!.status, "paused");
    assert.equal(settled.replans.at(-1)!.status, approvedDecision ? "approved" : "rejected");
    assert.equal(settled.bindings[0]!.planVersionId,
      approvedDecision ? (await planVersion(winner.candidatePlanVersion.id)).id : competing.bindings[0]!.planVersionId);
    assert.equal((await f.actor.agentRuns.decideReplan(approvedDecision ? yes : no)).command.idempotent, true);
    assert.deepEqual(await footprint(f), settled);
  });

  await t.test("run ownership, downgraded/removed membership and archive apply to replacements and idempotent retries", async () => {
    const f = await fixture({ actorId: actors.editor }), a = await append(f), request = await replacement(f, a, "Editor correction");
    await denied(f, () => caller(null).agentRuns.proposeReplan(request), "UNAUTHORIZED");
    const preview = (await f.actor.agentRuns.proposeReplan(request)).replan, approveInput = await decision(f, preview);
    for (const id of [actors.owner, actors.outsider, actors.admin]) {
      await denied(f, () => caller(id).agentRuns.proposeReplan(request), "NOT_FOUND");
      await denied(f, () => caller(id).agentRuns.decideReplan(approveInput), "NOT_FOUND");
      await expectCode(caller(id).agentRuns.replans({ id: f.row.publicId }), "NOT_FOUND");
    }
    const [member] = await db.select().from(s.projectMembers).where(and(
      eq(s.projectMembers.projectId, f.project.id), eq(s.projectMembers.userId, actors.editor)));
    assert.ok(member);
    for (const role of ["viewer", "reviewer"]) {
      await db.update(s.projectMembers).set({ role }).where(eq(s.projectMembers.id, member.id));
      await eligibility(f, a, false);
      await denied(f, () => f.actor.agentRuns.proposeReplan(request), "FORBIDDEN");
      await denied(f, () => f.actor.agentRuns.decideReplan(approveInput), "FORBIDDEN");
    }
    await db.delete(s.projectMembers).where(eq(s.projectMembers.id, member.id));
    await denied(f, () => f.actor.agentRuns.proposeReplan(request), "NOT_FOUND");
    await denied(f, () => f.actor.agentRuns.decideReplan(approveInput), "NOT_FOUND");
    await expectCode(list(f), "NOT_FOUND");
    await db.insert(s.projectMembers).values(member);
    await eligibility(f, a, true);
    assert.equal((await f.actor.agentRuns.proposeReplan(request)).idempotent, true);
    await db.update(s.researchProjects).set({ status: "archived", archivedAt: new Date() }).where(eq(s.researchProjects.id, f.project.id));
    assert.equal((await list(f)).length, 2); await eligibility(f, a, false);
    await denied(f, () => f.actor.agentRuns.proposeReplan(request));
    await denied(f, () => f.actor.agentRuns.decideReplan(approveInput));
  });

  await t.test("membership revoked during propose and plan head drift during approve are rechecked inside the transaction", async () => {
    for (const change of ["membership", "head"] as const) {
      const f = await fixture({ actorId: actors.editor }), a = await append(f), request = await replacement(f, a, "Race correction");
      const preview = change === "head" ? (await f.actor.agentRuns.proposeReplan(request)).replan : undefined;
      const approveInput = preview ? await decision(f, preview) : undefined;
      const read = gate(), release = gate(); let interceptions = 0;
      afterQuery = async (sql) => {
        if (!sql.includes("from `agent_runs` inner join `agent_run_research_bindings`")
          || !sql.includes("`agent_run_research_bindings`.`context_packet_hash`")) return;
        afterQuery = undefined; interceptions++; read.release(); await bounded(release.promise);
      };
      const pending = expectCode(preview ? f.actor.agentRuns.decideReplan(approveInput!) : f.actor.agentRuns.proposeReplan(request),
        change === "membership" ? "NOT_FOUND" : "CONFLICT");
      try {
        await bounded(read.promise);
        if (change === "membership") {
          await db.delete(s.projectMembers).where(and(eq(s.projectMembers.projectId, f.project.id), eq(s.projectMembers.userId, actors.editor)));
        } else {
          await db.update(s.researchPlans).set({ currentVersionId: f.version.id }).where(eq(s.researchPlans.id, f.version.planId));
        }
        const before = await footprint(f); release.release(); await bounded(pending);
        assert.equal(interceptions, 1); assert.deepEqual(await footprint(f), before);
        if (change === "head") {
          const history = await list(f);
          assert.equal(history.length, 2);
          assert.ok(history.every((item) => !item.replaceable && item.replacementBasePlanVersion === null));
        }
      } finally { afterQuery = undefined; release.release(); await bounded(pending); }
    }
  });

  await t.test("raw candidate or constraint text drift cannot be approved despite unchanged normalized candidate hashes", async () => {
    const f = await fixture(), a = await append(f);
    const preview = (await f.actor.agentRuns.proposeReplan(await replacement(f, a, "Exact candidate correction"))).replan;
    const candidate = await planVersion(preview.candidatePlanVersion.id), approveInput = await decision(f, preview);
    for (const field of ["objective", "node instructions"] as const) {
      const raw = structuredClone(contract.validateResearchPlan(candidate.planJson).plan);
      if (field === "objective") raw.objective += " ";
      else raw.nodes[1]!.instructions += " ";
      assert.notDeepEqual(raw, candidate.planJson);
      assert.equal(contract.validateResearchPlan(raw).contentHash, candidate.contentHash,
        `${field}: canonical hash alone cannot detect this raw edit`);
      await db.update(s.researchPlanVersions).set({ planJson: raw }).where(eq(s.researchPlanVersions.id, candidate.id));
      try {
        assert.equal((await planVersion(candidate.publicId)).contentHash, preview.candidatePlanVersion.hash);
        await denied(f, () => f.actor.agentRuns.decideReplan(approveInput));
        assert.equal((await list(f)).find((item) => item.id === preview.id)!.status, "proposed");
      } finally {
        await db.update(s.researchPlanVersions).set({ planJson: candidate.planJson }).where(eq(s.researchPlanVersions.id, candidate.id));
      }
    }
    const [replan] = await db.select().from(s.agentRunReplans).where(eq(s.agentRunReplans.publicId, preview.id));
    assert.ok(replan);
    const rawText = ` ${replan.constraintText} `;
    assert.equal(rawText.trim(), replan.constraintText);
    assert.notEqual(textHash(rawText), replan.constraintHash);
    // Keep the tampered row's own hash/bytes consistent, so only exact text validation can reject it.
    await db.update(s.agentRunReplans).set({ constraintText: rawText, constraintHash: textHash(rawText),
      constraintBytes: Buffer.byteLength(rawText, "utf8") }).where(eq(s.agentRunReplans.id, replan.id));
    try {
      const unchangedCandidate = await planVersion(candidate.publicId);
      assert.deepEqual(unchangedCandidate.planJson, candidate.planJson);
      assert.equal(contract.validateResearchPlan(unchangedCandidate.planJson).contentHash, preview.candidatePlanVersion.hash);
      await denied(f, () => f.actor.agentRuns.decideReplan(approveInput));
      assert.equal((await list(f)).find((item) => item.id === preview.id)!.status, "proposed");
    } finally {
      await db.update(s.agentRunReplans).set({ constraintText: replan.constraintText, constraintHash: replan.constraintHash,
        constraintBytes: replan.constraintBytes }).where(eq(s.agentRunReplans.id, replan.id));
    }
    await f.actor.agentRuns.decideReplan(approveInput);
    await eligibility(f, a, false); await eligibility(f, preview, true);
  });

  await t.test("broken ancestry remains readable but disables all correction and fails propose/approve without writes", async () => {
    const f = await fixture(), a = await append(f), other = await append(f, "Unrelated restriction");
    const node = await approve(f, (await f.actor.agentRuns.proposeReplan(await nodeInput(f))).replan);
    const b = await approve(f, (await f.actor.agentRuns.proposeReplan(await replacement(f, a, "GLOBAL_B"))).replan);
    const good = await footprint(f), aRow = good.replans.find((row) => row.publicId === a.id)!;
    const otherRow = good.replans.find((row) => row.publicId === other.id)!;
    const nodeRow = good.replans.find((row) => row.publicId === node.id)!, bRow = good.replans.find((row) => row.publicId === b.id)!;
    const initial = good.versions.find((version) => version.id === f.version.id)!;
    const aVersion = good.versions.find((version) => version.id === aRow.candidatePlanVersionId)!;
    const rawHistory = structuredClone(contract.validateResearchPlan(aVersion.planJson).plan);
    rawHistory.objective += " ";
    assert.notDeepEqual(rawHistory, aVersion.planJson);
    assert.equal(contract.validateResearchPlan(rawHistory).contentHash, aVersion.contentHash,
      "the previously approved append must be verified as raw history, not just a canonical hash");
    const corruptions = [
      {
        name: "approved-count mismatch",
        apply: () => db.update(s.agentRunResearchBindings).set({ replanCount: good.bindings[0]!.replanCount - 1 }).where(eq(s.agentRunResearchBindings.runId, f.row.id)),
        restore: () => db.update(s.agentRunResearchBindings).set({ replanCount: good.bindings[0]!.replanCount }).where(eq(s.agentRunResearchBindings.runId, f.row.id))
      }, {
        name: "disconnected candidate parent",
        apply: () => db.update(s.researchPlanVersions).set({ parentVersionId: null }).where(eq(s.researchPlanVersions.id, aVersion.id)),
        restore: () => db.update(s.researchPlanVersions).set({ parentVersionId: aVersion.parentVersionId }).where(eq(s.researchPlanVersions.id, aVersion.id))
      }, {
        name: "ancestor content drift with unchanged hash",
        apply: () => db.update(s.researchPlanVersions).set({ planJson: { ...f.validated.plan, objective: "Corrupted ancestor objective" } }).where(eq(s.researchPlanVersions.id, initial.id)),
        restore: () => db.update(s.researchPlanVersions).set({ planJson: initial.planJson }).where(eq(s.researchPlanVersions.id, initial.id))
      }, {
        name: "approved historical raw candidate drift with unchanged parsed hash",
        apply: () => db.update(s.researchPlanVersions).set({ planJson: rawHistory }).where(eq(s.researchPlanVersions.id, aVersion.id)),
        restore: () => db.update(s.researchPlanVersions).set({ planJson: aVersion.planJson }).where(eq(s.researchPlanVersions.id, aVersion.id))
      }, {
        name: "node append text/hash detached from immutable candidate",
        apply: () => db.update(s.agentRunReplans).set({ constraintText: "Corrupted node restriction", constraintHash: textHash("Corrupted node restriction"),
          constraintBytes: Buffer.byteLength("Corrupted node restriction") }).where(eq(s.agentRunReplans.id, nodeRow.id)),
        restore: () => db.update(s.agentRunReplans).set({ constraintText: nodeRow.constraintText, constraintHash: nodeRow.constraintHash,
          constraintBytes: nodeRow.constraintBytes }).where(eq(s.agentRunReplans.id, nodeRow.id))
      }, {
        name: "replacement points at another valid same-run target",
        apply: () => db.update(s.agentRunReplans).set({ replacesReplanId: otherRow.id, replacesConstraintHash: otherRow.constraintHash }).where(eq(s.agentRunReplans.id, bRow.id)),
        restore: () => db.update(s.agentRunReplans).set({ replacesReplanId: bRow.replacesReplanId, replacesConstraintHash: bRow.replacesConstraintHash }).where(eq(s.agentRunReplans.id, bRow.id))
      }
    ];
    for (const corruption of corruptions) {
      const request = await replacement(f, b, `Correction after ${corruption.name}`), healthyHistory = await list(f);
      await corruption.apply();
      try {
        const history = await list(f);
        assert.deepEqual(history.map((item) => item.id), healthyHistory.map((item) => item.id), corruption.name);
        assert.ok(history.every((item) => !item.replaceable && item.replacementBasePlanVersion === null), corruption.name);
        await denied(f, () => f.actor.agentRuns.proposeReplan(request));
      } finally { await corruption.restore(); }
      await eligibility(f, b, true);
      const preview = (await f.actor.agentRuns.proposeReplan(request)).replan, approveInput = await decision(f, preview);
      await corruption.apply();
      try { await denied(f, () => f.actor.agentRuns.decideReplan(approveInput)); }
      finally { await corruption.restore(); }
      await f.actor.agentRuns.decideReplan(await decision(f, preview, "reject"));
    }

    const foreign = await fixture(), foreignA = await append(foreign), foreignState = await footprint(foreign);
    const foreignRow = foreignState.replans.find((row) => row.publicId === foreignA.id)!;
    const before = await footprint(f);
    await assert.rejects(db.update(s.agentRunReplans).set({ replacesReplanId: foreignRow.id,
      replacesConstraintHash: foreignRow.constraintHash }).where(eq(s.agentRunReplans.id, bRow.id)), (error: unknown) => {
      const failure = error as { code?: string; cause?: { code?: string } };
      assert.equal(failure.cause?.code ?? failure.code, "ER_NO_REFERENCED_ROW_2"); return true;
    });
    assert.deepEqual(await footprint(f), before, "the MySQL self FK must reject a cross-run replacement reference");
    await eligibility(f, b, true);
  });

  await t.test("real audit SQL failures roll back replacement propose/approve/reject and keep the request key usable", async () => {
    const f = await fixture(), a = await append(f), request = await replacement(f, a, "Audit-protected correction");
    const failAudit = async (invoke: () => Promise<unknown>) => {
      const before = await footprint(f), failures = injectedFailures;
      rejectAudit = true;
      try { await expectCode(invoke(), "INTERNAL_SERVER_ERROR"); }
      finally { rejectAudit = false; }
      assert.equal(injectedFailures, failures + 1);
      assert.deepEqual(await footprint(f), before, "audit failure must roll back the whole transaction");
    };
    await failAudit(() => f.actor.agentRuns.proposeReplan(request));
    const preview = (await f.actor.agentRuns.proposeReplan(request)).replan, approveInput = await decision(f, preview);
    await failAudit(() => f.actor.agentRuns.decideReplan(approveInput));
    await eligibility(f, a, true); await eligibility(f, preview, false);
    const b = (await f.actor.agentRuns.decideReplan(approveInput)).replan;
    await eligibility(f, a, false); await eligibility(f, b, true);
    const rejected = (await f.actor.agentRuns.proposeReplan(await replacement(f, b, "Never bound correction"))).replan;
    const rejectInput = await decision(f, rejected, "reject"), before = await footprint(f);
    await failAudit(() => f.actor.agentRuns.decideReplan(rejectInput));
    await f.actor.agentRuns.decideReplan(rejectInput);
    const after = await footprint(f);
    assert.deepEqual(after.bindings, before.bindings); assert.deepEqual(after.nodes, before.nodes);
    await eligibility(f, b, true); await eligibility(f, rejected, false);
  });
});
