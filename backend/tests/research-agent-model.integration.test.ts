import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { validateResearchPlan, type ResearchPlanNode } from "../src/lib/research-plan-contract.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const MODEL_URL = "http://127.0.0.1:1/research-model-fixture/v1/chat/completions";
const MODEL_NAME = "research-executor-fixture";
const MAX_OUTPUT = 512;
const fixtureEnvironment = {
  RESEARCH_PLANNER_MODE: "deterministic",
  RESEARCH_EXECUTOR_MODE: "model",
  RESEARCH_EXECUTOR_MODEL_ID: "customer-openai",
  RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION: "1000000",
  RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION: "2000000",
  RESEARCH_EXECUTOR_MAX_OUTPUT_TOKENS: String(MAX_OUTPUT),
  RESEARCH_EXECUTOR_TIMEOUT_MS: "30000",
  CUSTOM_LLM_BASE_URL: MODEL_URL.replace(/\/chat\/completions$/, ""),
  CUSTOM_LLM_MODEL: MODEL_NAME,
  CUSTOM_LLM_API_KEY: "fake-key-research-executor",
  CUSTOM_LLM_TRANSPORT: "openai_chat_completions",
  CUSTOM_LLM_REASONING: "false",
  DEEPSEEK_USER_SCOPE_SECRET: "fake-secret-research-executor-isolation"
};
const MODEL_KEY = fixtureEnvironment.CUSTOM_LLM_API_KEY;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Model fixture timed out: ${label}`)), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}

async function until(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Model fixture timed out: ${label}`);
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function budgetOf(view: unknown) {
  const value = record(record(view).researchBudget);
  const number = (key: string) => {
    assert.equal(typeof value[key], "number", `researchBudget.${key} must be persisted usage`);
    const result = value[key] as number;
    assert.ok(Number.isSafeInteger(result) && result >= 0);
    return result;
  };
  return {
    mode: value.mode,
    inputTokens: number("inputTokens"), outputTokens: number("outputTokens"),
    costMicros: number("costMicros"), unknownCalls: number("unknownCalls"),
    maxTokens: number("maxTokens"), maxCostMicros: number("maxCostMicros")
  };
}

interface ModelRequest {
  key: string;
  prompt: string;
  body: Record<string, unknown>;
}

function completion(text: string, inputTokens = 31, outputTokens = 7) {
  return Response.json({
    id: `fixture-${randomUUID()}`, model: MODEL_NAME,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens }
  });
}

function node(key: string, kind: ResearchPlanNode["kind"], dependsOn: string[] = [], maxTokens = 16_000): ResearchPlanNode {
  return {
    key, title: key, kind, dependsOn, instructions: `MODEL_TASK=${key}; use only frozen evidence.`,
    requiresUserApproval: kind === "review", sourceRequirements: [],
    budget: { maxTokens, maxWallTimeMs: 90_000, maxToolCalls: 1 }
  };
}

// The database is opt-in; even enabled runs have no real provider or HTTP server.
test("research model execution, durable budgets and stale response fencing", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const originalFetch = globalThis.fetch;
  const previousEnvironment = new Map(Object.keys(fixtureEnvironment).map((key) => [key, process.env[key]]));
  const calls: ModelRequest[] = [];
  let respond: (call: ModelRequest) => Promise<Response> = async () => {
    throw new Error("Unexpected model dispatch");
  };
  Object.assign(process.env, fixtureEnvironment);
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    assert.equal(url, MODEL_URL, "all fetches must terminate in the local fixture");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${MODEL_KEY}`);
    assert.equal(typeof init.body, "string");
    const body = record(JSON.parse(init.body as string));
    assert.equal(body.model, MODEL_NAME);
    assert.equal(body.stream, false, "use the production non-streaming transport");
    const prompt = JSON.stringify(body.messages);
    assert.equal(typeof prompt, "string");
    const matches = [...prompt.matchAll(/MODEL_TASK=([a-z][a-z0-9_-]*);/g)];
    assert.equal(matches.length, 1, "each request must carry the current node's instructions");
    const call = { key: matches[0]![1]!, prompt, body };
    calls.push(call);
    return respond(call);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  t.beforeEach(() => {
    Object.assign(process.env, fixtureEnvironment);
    calls.length = 0;
    respond = async () => { throw new Error("Unexpected model dispatch"); };
  });

  const { appRouter } = await import("../src/api/root.ts");
  const store = await import("../src/lib/agent-run-store.ts");
  const loop = await import("../src/lib/agent-loop.ts");
  const replans = await import("../src/lib/research-agent-replan-store.ts");
  const { db, pool } = await import("../src/db/client.ts");
  const schema = await import("../src/db/schema.ts");
  const { and, eq, inArray, desc, count } = await import("drizzle-orm");
  const { seedResearchTestUsers, removeResearchTestUsers } = await import("./fixtures/research-test-users.ts");
  const userId = 989_731;
  const marker = randomUUID();
  const projectIds: number[] = [];
  const caller = appRouter.createCaller({
    user: { id: userId, name: "Research model integration", role: "user" }, authMethod: "local",
    requestId: `research-model-${marker}`, clientAddressHash: "research-model-integration"
  });

  t.after(async () => {
    try {
      const runs = await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns).where(eq(schema.agentRuns.userId, userId));
      const runIds = runs.map((row) => row.id);
      if (runIds.length) {
        await db.update(schema.agentRunResearchBindings).set({ outputProposalId: null }).where(inArray(schema.agentRunResearchBindings.runId, runIds));
        await db.delete(schema.agentRunCommands).where(inArray(schema.agentRunCommands.runId, runIds));
        await db.delete(schema.agentRunReplanNodes).where(inArray(schema.agentRunReplanNodes.runId, runIds));
        await db.delete(schema.agentRunReplans).where(inArray(schema.agentRunReplans.runId, runIds));
        await db.delete(schema.researchPlanNodeRuns).where(inArray(schema.researchPlanNodeRuns.runId, runIds));
        await db.delete(schema.agentRunResearchSources).where(inArray(schema.agentRunResearchSources.runId, runIds));
        await db.delete(schema.agentRunResearchBindings).where(inArray(schema.agentRunResearchBindings.runId, runIds));
        await db.delete(schema.agentRunEvents).where(inArray(schema.agentRunEvents.runId, runIds));
        await db.delete(schema.agentRunSteps).where(inArray(schema.agentRunSteps.runId, runIds));
        await db.delete(schema.agentRuns).where(inArray(schema.agentRuns.id, runIds));
      }
      if (projectIds.length) {
        const plans = await db.select({ id: schema.researchPlans.id }).from(schema.researchPlans).where(inArray(schema.researchPlans.projectId, projectIds));
        if (plans.length) {
          const planIds = plans.map((row) => row.id);
          await db.update(schema.researchPlans).set({ currentVersionId: null }).where(inArray(schema.researchPlans.id, planIds));
          const versions = await db.select({ id: schema.researchPlanVersions.id }).from(schema.researchPlanVersions)
            .where(inArray(schema.researchPlanVersions.planId, planIds)).orderBy(desc(schema.researchPlanVersions.versionNo));
          for (const version of versions) await db.delete(schema.researchPlanVersions).where(eq(schema.researchPlanVersions.id, version.id));
          await db.delete(schema.researchPlans).where(inArray(schema.researchPlans.id, planIds));
        }
        const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts)
          .where(inArray(schema.researchManuscripts.projectId, projectIds));
        for (const manuscript of manuscripts) {
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(eq(schema.researchManuscripts.id, manuscript.id));
          await db.delete(schema.manuscriptSections).where(eq(schema.manuscriptSections.manuscriptId, manuscript.id));
          await db.delete(schema.manuscriptProposals).where(eq(schema.manuscriptProposals.manuscriptId, manuscript.id));
          await db.delete(schema.manuscriptRevisions).where(eq(schema.manuscriptRevisions.manuscriptId, manuscript.id));
        }
        await db.delete(schema.researchManuscripts).where(inArray(schema.researchManuscripts.projectId, projectIds));
        await db.delete(schema.projectMembers).where(inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(eq(schema.auditLogs.actorId, userId));
    } finally {
      try { await removeResearchTestUsers([userId]); } finally { await pool.end(); }
    }
  });
  await seedResearchTestUsers([{ id: userId }]);

  async function approvedPlan(label: string, planNodes: ResearchPlanNode[], maxCostMicros = 1_000_000, maxConcurrency = 2) {
    const project = await caller.researchProjects.create({ title: `${label}-${marker}` });
    projectIds.push(project.id);
    const created = await caller.researchManuscripts.create({ projectId: project.id, title: label, firstHeading: "Introduction" });
    const manuscript = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
    assert.ok(manuscript);
    const draft = await caller.researchPlans.create({
      projectId: project.id, manuscriptId: created.id, manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.currentRevision.id, requestKey: randomUUID(), title: label,
      objective: "Synthesize frozen research evidence and review the draft", constraints: [], sourceRequirements: []
    });
    const [version] = await db.select().from(schema.researchPlanVersions).where(eq(schema.researchPlanVersions.publicId, draft.plan.currentVersion.id));
    assert.ok(version);
    const base = validateResearchPlan(version.planJson).plan;
    const validated = validateResearchPlan({
      ...base, nodes: planNodes,
      budget: {
        maxTokens: planNodes.reduce((sum, item) => sum + item.budget.maxTokens, 0), maxCostMicros,
        maxWallTimeMs: planNodes.reduce((sum, item) => sum + item.budget.maxWallTimeMs, 0),
        maxToolCalls: planNodes.length, maxConcurrency
      }
    });
    // Replace only a draft fixture, then approve its real immutable hash through the user API.
    await db.update(schema.researchPlanVersions).set({
      planJson: validated.plan, contentHash: validated.contentHash, topologicalOrder: validated.topologicalOrder
    }).where(eq(schema.researchPlanVersions.id, version.id));
    await caller.researchPlans.decide({
      projectId: project.id, planId: draft.plan.id, planVersionId: version.publicId,
      contentHash: validated.contentHash, decision: "approve", decisionKey: randomUUID()
    });
    return {
      projectId: project.id, manuscriptId: created.id, revisionId: manuscript.currentRevision.id,
      planId: draft.plan.id, version, validated
    };
  }
  type PlanFixture = Awaited<ReturnType<typeof approvedPlan>>;
  function executionConfirmation() {
    const preview = store.getResearchExecutionPreview();
    assert.equal(preview.available, true);
    assert.equal(preview.mode, "model");
    assert.ok(preview.confirmationHash);
    assert.match(preview.confirmationHash, /^[a-f0-9]{64}$/);
    return preview.confirmationHash;
  }
  async function boundRun(plan: PlanFixture) {
    return (await store.startAgentRun({
      userId, requestKey: randomUUID(), sessionId: `model-${randomUUID()}`, goal: plan.validated.plan.objective, plannedTools: [],
      researchContext: {
        projectId: plan.projectId, manuscriptId: plan.manuscriptId, inputRevisionId: plan.revisionId, sourceSnapshotIds: [],
        executionConfirmation: executionConfirmation(),
        approvedPlan: { planId: plan.version.planId, planVersionId: plan.version.id, contentHash: plan.validated.contentHash }
      }
    })).row;
  }
  const nodes = (runId: number) => db.select().from(schema.researchPlanNodeRuns)
    .where(eq(schema.researchPlanNodeRuns.runId, runId)).orderBy(schema.researchPlanNodeRuns.id);
  const ledger = (runId: number) => db.select().from(schema.agentRunSteps)
    .where(and(eq(schema.agentRunSteps.runId, runId), eq(schema.agentRunSteps.kind, "research_model"))).orderBy(schema.agentRunSteps.id);
  const view = async (id: string) => (await caller.agentRuns.status({ id })).run;
  const audit = (action: string, targetId: string) => ({
    actorId: userId, actorRole: "user", action, targetType: "agent_run", targetId, outcome: "success"
  });
  async function retry(runId: number, nodeKey: string) {
    const row = await store.findAgentRunById(runId);
    const target = (await nodes(runId)).find((item) => item.nodeKey === nodeKey && item.status !== "superseded");
    assert.ok(row && target);
    return store.retryOwnedResearchAgentNode({
      runPublicId: row.publicId, nodePublicId: target.publicId, userId, requestKey: randomUUID(),
      expectedRunVersion: row.version, expectedNodeVersion: target.version,
      auditRecord: audit("research_agent.node_retry", row.publicId)
    });
  }
  async function manuscriptFootprint(plan: PlanFixture) {
    return {
      manuscript: await db.select().from(schema.researchManuscripts).where(eq(schema.researchManuscripts.id, plan.manuscriptId)),
      revisions: await db.select().from(schema.manuscriptRevisions).where(eq(schema.manuscriptRevisions.manuscriptId, plan.manuscriptId)),
      sections: await db.select().from(schema.manuscriptSections).where(eq(schema.manuscriptSections.manuscriptId, plan.manuscriptId))
    };
  }
  async function footprint(runId: number) {
    const row = await store.findAgentRunById(runId);
    assert.ok(row);
    return {
      run: { status: row.status, version: row.version, currentStep: row.currentStep, answer: row.answer,
        leaseOwner: row.leaseOwner, errorCategory: row.errorCategory, terminationReason: row.terminationReason },
      nodes: await nodes(runId),
      events: await db.select().from(schema.agentRunEvents).where(eq(schema.agentRunEvents.runId, runId)).orderBy(schema.agentRunEvents.id)
    };
  }

  for (const invalid of ["missing", "stale"] as const) {
    await t.test(`${invalid} model processing confirmation rejects API and store starts without rows or dispatch`, async () => {
      const plan = await approvedPlan(`model-confirmation-${invalid}`, [node("analyze", "analyze")]);
      const shown = (await caller.researchPlans.byId({ projectId: plan.projectId, planId: plan.planId })).plan.execution;
      assert.deepEqual(shown, store.getResearchExecutionPreview());
      assert.equal(shown.confirmationHash, executionConfirmation());
      let confirmation: string | undefined;
      if (invalid === "stale") {
        confirmation = executionConfirmation();
        process.env.RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION = "3000000";
        assert.notEqual(executionConfirmation(), confirmation, "a server pricing change invalidates the displayed approval");
      }
      const rowCounts = async () => {
        const result: number[] = [];
        for (const table of [schema.agentRuns, schema.agentRunResearchBindings, schema.agentRunResearchSources,
          schema.researchPlanNodeRuns, schema.agentRunSteps, schema.agentRunEvents, schema.agentRunCommands, schema.auditLogs]) {
          const [row] = await db.select({ value: count() }).from(table);
          result.push(row!.value);
        }
        return result;
      };
      const before = await rowCounts();
      const denied = (error: unknown) => {
        assert.equal(record(error).code, "PRECONDITION_FAILED");
        return true;
      };
      await assert.rejects(caller.researchPlans.startRun({
        projectId: plan.projectId, planId: plan.planId, planVersionId: plan.version.publicId,
        contentHash: plan.validated.contentHash, requestKey: randomUUID(), sessionId: `denied-api-${randomUUID()}`,
        sourceSnapshotIds: [], executionConfirmation: confirmation
      }), denied);
      assert.deepEqual(await rowCounts(), before);
      await assert.rejects(store.startAgentRun({
        userId, requestKey: randomUUID(), sessionId: `denied-store-${randomUUID()}`, goal: plan.validated.plan.objective, plannedTools: [],
        researchContext: {
          projectId: plan.projectId, manuscriptId: plan.manuscriptId, inputRevisionId: plan.revisionId,
          sourceSnapshotIds: [], executionConfirmation: confirmation,
          approvedPlan: { planId: plan.version.planId, planVersionId: plan.version.id, contentHash: plan.validated.contentHash }
        }
      }), denied);
      assert.deepEqual(await rowCounts(), before, "missing/stale consent must roll back every run artifact and success audit");
      assert.equal(calls.length, 0);
    });
  }

  await t.test("user-approved DAG dispatches model nodes, joins every branch and preserves manuscript revisions", async () => {
    const plan = await approvedPlan("model-user-plan", [
      node("clarify", "clarify"), node("retrieve", "retrieve", ["clarify"]),
      node("analyze-a", "analyze", ["retrieve"]), node("analyze-b", "analyze", ["retrieve"]),
      node("outline", "outline", ["analyze-a", "analyze-b"]), node("draft", "draft", ["outline"]),
      node("export", "export", ["draft"]), node("review", "review", ["export"])
    ]);
    const before = await manuscriptFootprint(plan);
    const release = gate(), started = gate();
    const texts: Record<string, string> = {
      "analyze-a": `LEFT_EVIDENCE_${marker}`, "analyze-b": `RIGHT_EVIDENCE_${marker}`,
      outline: `JOINED_OUTLINE_${marker}`, draft: `MODEL_DRAFT_${marker}`, review: `MODEL_REVIEW_${marker}`
    };
    respond = async (call) => {
      if (call.key.startsWith("analyze-")) { started.release(); await bounded(release.promise, "release analyses"); }
      assert.equal(call.body.max_tokens, MAX_OUTPUT, "creation-time output limit must survive environment changes");
      assert.ok(texts[call.key], "clarify/retrieve/export must remain deterministic");
      if (call.key === "outline") {
        assert.ok(call.prompt.includes(texts["analyze-a"]!) && call.prompt.includes(texts["analyze-b"]!),
          "a multi-dependency prompt must include both branch outputs");
      }
      if (call.key === "draft") assert.ok(call.prompt.includes(texts.outline!));
      if (call.key === "review") assert.ok(call.prompt.includes(texts.draft!));
      return completion(texts[call.key]!);
    };
    const input = {
      projectId: plan.projectId, planId: plan.planId, planVersionId: plan.version.publicId,
      contentHash: plan.validated.contentHash, requestKey: randomUUID(), sessionId: `model-user-${marker}`, sourceSnapshotIds: [],
      executionConfirmation: executionConfirmation()
    };
    const startedRun = await caller.researchPlans.startRun(input);
    const row = await store.findOwnedAgentRun(startedRun.run.id, userId);
    assert.ok(row);
    try {
      await bounded(started.promise, "first real transport dispatch");
      const frozen = record(record(row.state).researchExecution);
      assert.equal(frozen.mode, "model");
      assert.equal(record(frozen.confirmation).configHash, input.executionConfirmation);
      assert.equal(record(frozen.confirmation).confirmedBy, userId);
      assert.deepEqual(frozen.limits, {
        maxTokens: plan.validated.plan.budget.maxTokens, maxCostMicros: plan.validated.plan.budget.maxCostMicros,
        maxWallTimeMs: plan.validated.plan.budget.maxWallTimeMs
      });
      assert.doesNotMatch(JSON.stringify(frozen), new RegExp(MODEL_KEY), "never freeze provider credentials into run state");
      process.env.RESEARCH_EXECUTOR_MODE = "deterministic";
      process.env.RESEARCH_EXECUTOR_MAX_OUTPUT_TOKENS = "1024";
      process.env.RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION = "9000000";
      process.env.RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION = "9000000";
      const replay = await caller.researchPlans.startRun(input);
      assert.equal(replay.created, false);
      assert.equal(replay.run.id, row.publicId);
      assert.deepEqual(record(record((await store.findAgentRunById(row.id))!.state).researchExecution), frozen);
    } finally { release.release(); await bounded(loop.kickAgentRun(row.id), "drain first user execution"); }
    const waiting = await view(row.publicId);
    assert.equal(waiting.status, "waiting_for_user");
    assert.equal(waiting.answer, null);
    assert.deepEqual(calls.map((call) => call.key).sort(), ["analyze-a", "analyze-b", "draft", "outline"]);
    const review = waiting.planNodes.find((item) => item.key === "review");
    assert.ok(review?.approvalContext);
    assert.equal(review.attempt, 0);
    assert.ok(review.approvalContext.preview.includes(texts.draft!));
    assert.deepEqual(await manuscriptFootprint(plan), before);
    await caller.agentRuns.decideNode({
      id: row.publicId, nodeId: review.id, decision: "approve", requestKey: randomUUID(),
      expectedRunVersion: waiting.version, expectedNodeVersion: review.version, approvalHash: review.approvalContext.approvalHash
    });
    await bounded(loop.kickAgentRun(row.id), "drain approved review");
    await until(async () => (await view(row.publicId)).status === "completed", "approval follow-up execution");
    const completed = await view(row.publicId);
    assert.equal(completed.status, "completed");
    assert.equal(completed.answer, texts.review);
    assert.equal(completed.currentStep, 8);
    assert.equal(calls.length, 5, "plan replay and human approval must not duplicate provider calls");
    const persisted = await nodes(row.id);
    for (const item of persisted) {
      assert.equal(item.status, "succeeded");
      if (texts[item.nodeKey]) {
        assert.equal(item.outputContent, texts[item.nodeKey]);
        assert.equal(item.usedInputTokens, 31);
        assert.equal(item.usedOutputTokens, 7);
        assert.equal(item.usedCostMicros, 45, "bill with frozen input/output rates");
      } else {
        assert.equal(item.usedInputTokens + item.usedOutputTokens + item.usedCostMicros, 0);
      }
    }
    assert.deepEqual(budgetOf(completed), {
      mode: "model", inputTokens: 155, outputTokens: 35, costMicros: 225, unknownCalls: 0,
      maxTokens: plan.validated.plan.budget.maxTokens, maxCostMicros: plan.validated.plan.budget.maxCostMicros
    });
    const steps = await ledger(row.id);
    assert.equal(steps.length, 5);
    assert.ok(steps.every((step) => step.status === "completed"));
    const metadata = JSON.stringify(steps.map((step) => ({ args: step.args, result: step.result })));
    for (const privateText of [MODEL_KEY, ...Object.values(texts), "MODEL_TASK="]) {
      assert.ok(!metadata.includes(privateText), "the budget ledger contains metadata, not credentials or research text");
    }
    assert.deepEqual(await manuscriptFootprint(plan), before, "model execution must not silently create or modify a revision");
  });

  await t.test("an input that cannot fit the frozen token budget is rejected before dispatch", async () => {
    const plan = await approvedPlan("model-input-budget", [node("analyze", "analyze", [], 1_000)]);
    const row = await boundRun(plan);
    await bounded(loop.executeAgentRun(row.id), "input budget rejection");
    const failed = await view(row.publicId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.planNodes[0]?.errorCategory, "budget_exceeded");
    assert.equal(calls.length, 0);
    assert.deepEqual(await ledger(row.id), []);
    const budget = budgetOf(failed);
    assert.equal(budget.maxTokens, 1_000);
    assert.equal(budget.inputTokens + budget.outputTokens + budget.costMicros + budget.unknownCalls, 0);
  });

  for (const { maxCostMicros, unknown } of [
    { maxCostMicros: MAX_OUTPUT * 2 - 1, unknown: false },
    { maxCostMicros: MAX_OUTPUT * 2, unknown: false },
    { maxCostMicros: MAX_OUTPUT * 2, unknown: true }
  ]) {
    await t.test(`parallel cost boundary ${maxCostMicros} with ${unknown ? "unknown" : "verified"} receipts`, async () => {
      process.env.RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION = "0";
      process.env.RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION = "1000000";
      const plan = await approvedPlan(`model-budget-${maxCostMicros}`,
        [node("a", "analyze"), node("b", "analyze"), node("c", "analyze")], maxCostMicros, 3);
      const row = await boundRun(plan);
      const release = gate();
      const admitted = Math.floor(maxCostMicros / MAX_OUTPUT);
      respond = async () => {
        await bounded(release.promise, "parallel reservations");
        if (unknown) throw new TypeError("Fixture disconnected after dispatch");
        return completion("BUDGET_RESULT");
      };
      const execution = loop.executeAgentRun(row.id, { owner: `budget-${randomUUID()}`, leaseMs: 300_000 });
      try {
        await until(async () => calls.length === admitted
          && (await nodes(row.id)).filter((item) => item.status === "failed").length === 3 - admitted,
          "over-budget sibling rejection");
        assert.equal(calls.length, admitted, "parallel siblings may not each spend the same remaining budget");
        const held = await ledger(row.id);
        assert.equal(held.length, admitted, "rejected reservations must not create billable dispatches");
        assert.ok(held.every((step) => step.status === "running"));
        const budget = budgetOf(await view(row.publicId));
        assert.equal(budget.costMicros, admitted * MAX_OUTPUT);
        assert.equal(budget.unknownCalls, admitted);
        assert.ok(budget.costMicros <= budget.maxCostMicros);
      } finally { release.release(); await bounded(execution, "drain budget siblings"); }
      assert.equal((await view(row.publicId)).status, "failed");
      assert.equal(calls.length, admitted);
      assert.equal(budgetOf(await view(row.publicId)).costMicros, admitted * (unknown ? MAX_OUTPUT : 7),
        "only verified receipts can reduce their own reservation");
      if (unknown) {
        assert.ok((await nodes(row.id)).some((item) => item.errorCategory === "budget_exceeded"));
        assert.ok((await ledger(row.id)).every((step) => step.status === "failed"));
        assert.equal(budgetOf(await view(row.publicId)).unknownCalls, admitted);
      }
    });
  }

  await t.test("unknown failures retain reservations and block manual redispatch despite spare budget", async () => {
    process.env.RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION = "0";
    process.env.RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION = "1000000";
    const plan = await approvedPlan("model-unknown-retry", [node("analyze", "analyze")], MAX_OUTPUT * 2);
    const row = await boundRun(plan);
    respond = async () => { throw new TypeError("Fixture disconnected after provider accepted request"); };
    await bounded(loop.executeAgentRun(row.id), "first unknown failure");
    assert.equal(calls.length, 1, "the adapter must not retry a dispatched request internally");
    const firstLedger = await ledger(row.id);
    assert.equal(firstLedger.length, 1);
    assert.equal(firstLedger[0]?.status, "failed");
    const firstBudget = budgetOf(await view(row.publicId));
    assert.equal(firstBudget.costMicros, MAX_OUTPUT);
    assert.equal(firstBudget.outputTokens, MAX_OUTPUT);
    assert.equal(firstBudget.unknownCalls, 1);
    assert.ok(firstBudget.costMicros < firstBudget.maxCostMicros);
    const firstState = await footprint(row.id);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(retry(row.id, "analyze"), { code: "CONFLICT" });
      assert.deepEqual(await ledger(row.id), firstLedger, "retry cannot delete or rewrite charged history");
      assert.deepEqual(budgetOf(await view(row.publicId)), firstBudget, "rejected retries must still expose old usage");
      assert.equal(calls.length, 1, "manual retries cannot safely resend an unknown provider request");
      assert.deepEqual(await footprint(row.id), firstState, "a rejected retry cannot consume another attempt or create events");
    }
    const projected = (await view(row.publicId)).planNodes.find((item) => item.key === "analyze");
    assert.equal(projected?.usedInputTokens, firstBudget.inputTokens);
    assert.equal(projected?.usedOutputTokens, firstBudget.outputTokens);
    assert.equal(projected?.usedCostMicros, firstBudget.costMicros);
  });

  for (const unknown of [false, true]) {
    await t.test(`replan carries ${unknown ? "unknown" : "verified"} usage across plan versions by nodeKey`, async () => {
      process.env.RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION = "0";
      process.env.RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION = "1000000";
      const plan = await approvedPlan(`model-replan-${unknown}`, [node("analyze", "analyze"), node("review", "review", ["analyze"])], MAX_OUTPUT * 2);
      const row = await boundRun(plan);
      const entered = gate(), release = gate();
      respond = async () => {
        if (unknown) {
          entered.release();
          await bounded(release.promise, "interrupted request before replan");
          throw new TypeError("Fixture unknown dispatch before replan");
        }
        return completion("VERIFIED_ANALYSIS_BEFORE_REVIEW");
      };
      const execution = loop.executeAgentRun(row.id);
      if (unknown) await bounded(entered.promise, "model request before pause");
      else await bounded(execution, "model call before replan");
      assert.equal(calls.length, 1);
      const pending = await store.findAgentRunById(row.id);
      assert.ok(pending);
      let paused: Awaited<ReturnType<typeof store.pauseOwnedResearchAgentRun>>;
      try {
        paused = await store.pauseOwnedResearchAgentRun({
          runPublicId: row.publicId, userId, expectedRunVersion: pending.version, requestKey: randomUUID(),
          auditRecord: audit("research_agent.run_pause", row.publicId)
        });
      } finally { release.release(); await bounded(execution, "drain interrupted request before replan"); }
      const beforeBudget = budgetOf(await view(row.publicId));
      const beforeLedger = await ledger(row.id);
      const [oldNode] = await nodes(row.id);
      assert.ok(oldNode);
      const preview = await replans.proposeOwnedResearchAgentReplan({
        runPublicId: row.publicId, nodePublicId: oldNode.publicId, userId,
        expectedRunVersion: paused.row.version, expectedNodeVersion: oldNode.version, requestKey: randomUUID(),
        constraint: "Explicitly distinguish missing evidence from supported findings.",
        auditRecord: audit("research_agent.replan_propose", row.publicId)
      });
      const current = await store.findAgentRunById(row.id);
      assert.ok(current);
      await replans.decideOwnedResearchAgentReplan({
        runPublicId: row.publicId, replanPublicId: preview.replan.id, userId, decision: "approve",
        expectedRunVersion: current.version, expectedReplanVersion: preview.replan.version,
        previewHash: preview.replan.previewHash, requestKey: randomUUID(),
        auditRecord: audit("research_agent.replan_approve", row.publicId)
      });
      const rebound = await store.findAgentRunById(row.id);
      assert.ok(rebound);
      const beforeResume = unknown ? await footprint(row.id) : null;
      if (rebound.status === "paused") {
        const resume = () => store.resumeOwnedResearchAgentRun({
          runPublicId: row.publicId, userId, expectedRunVersion: rebound.version, requestKey: randomUUID(),
          auditRecord: audit("research_agent.run_resume", row.publicId)
        });
        if (unknown) await assert.rejects(resume(), { code: "CONFLICT" });
        else await resume();
      }
      const replacement = (await nodes(row.id)).find((item) => item.nodeKey === "analyze" && item.status !== "superseded");
      assert.ok(replacement);
      assert.notEqual(replacement.planVersionId, oldNode.planVersionId);
      assert.deepEqual(budgetOf(await view(row.publicId)), beforeBudget);
      const projected = (await view(row.publicId)).planNodes.find((item) => item.key === "analyze");
      assert.equal(projected?.usedInputTokens, beforeBudget.inputTokens);
      assert.equal(projected?.usedOutputTokens, beforeBudget.outputTokens);
      assert.equal(projected?.usedCostMicros, beforeBudget.costMicros);
      if (!unknown) await bounded(loop.executeAgentRun(row.id), "model execution after replan");
      const after = await view(row.publicId);
      if (unknown) {
        assert.equal(calls.length, 1, "switching planVersionId cannot authorize an unknown same-node redispatch");
        assert.deepEqual(await ledger(row.id), beforeLedger);
        assert.deepEqual(budgetOf(after), beforeBudget);
        assert.equal(after.status, "paused", "replan does not bypass the pre-resume accounting gate");
        assert.equal(after.planNodes.find((item) => item.key === "analyze")?.attempt, oldNode.attempt,
          "replan preserves prior attempts and the rejected resume consumes none");
        assert.deepEqual(await footprint(row.id), beforeResume, "the pre-resume gate has no write side effects");
      } else {
        assert.equal(calls.length, 2);
        assert.equal(after.status, "waiting_for_user", "recomputed review still requires approval");
        const afterLedger = await ledger(row.id);
        assert.equal(afterLedger.length, 2);
        assert.deepEqual(afterLedger[0], beforeLedger[0]);
        assert.notEqual(record(afterLedger[0]!.args).planVersionId, record(afterLedger[1]!.args).planVersionId);
        assert.deepEqual(budgetOf(after), {
          ...beforeBudget, inputTokens: beforeBudget.inputTokens * 2,
          outputTokens: beforeBudget.outputTokens * 2, costMicros: beforeBudget.costMicros * 2
        });
        const cumulative = after.planNodes.find((item) => item.key === "analyze");
        assert.equal(cumulative?.usedInputTokens, 62);
        assert.equal(cumulative?.usedOutputTokens, 14);
        assert.equal(cumulative?.usedCostMicros, 14);
      }
    });
  }

  for (const action of ["cancel", "pause"] as const) {
    await t.test(`${action} fences late model results and preserves unknown reservations`, async () => {
      const plan = await approvedPlan(`model-stale-${action}`, [node("analyze", "analyze")]);
      const row = await boundRun(plan);
      const started = gate(), release = gate(), returned = gate();
      respond = async () => {
        started.release();
        // Deliberately ignore AbortSignal: the provider has accepted the request already.
        await bounded(release.promise, "late provider response");
        returned.release();
        return completion(`STALE_MODEL_RESULT_${marker}`);
      };
      const execution = loop.executeAgentRun(row.id, { owner: `old-${randomUUID()}`, leaseMs: 300_000 });
      try {
        await bounded(started.promise, "in-flight provider request");
        const reserved = budgetOf(await view(row.publicId));
        assert.equal(reserved.unknownCalls, 1);
        assert.equal((await ledger(row.id)).length, 1, "reservation must exist before fetch starts");
        if (action === "cancel") {
          await caller.agentRuns.cancel({ id: row.publicId });
          await bounded(execution, "worker observes cancellation");
        } else {
          const running = await store.findAgentRunById(row.id);
          assert.ok(running);
          const paused = await store.pauseOwnedResearchAgentRun({
            runPublicId: row.publicId, userId, expectedRunVersion: running.version, requestKey: randomUUID(),
            auditRecord: audit("research_agent.run_pause", row.publicId)
          });
          assert.deepEqual(budgetOf(await view(row.publicId)), reserved);
          await bounded(execution, "worker observes pause");
          await assert.rejects(store.resumeOwnedResearchAgentRun({
            runPublicId: row.publicId, userId, expectedRunVersion: paused.row.version, requestKey: randomUUID(),
            auditRecord: audit("research_agent.run_resume", row.publicId)
          }), { code: "CONFLICT" });
          assert.equal(calls.length, 1, "unknown calls block resume before a successor consumes a node attempt");
          assert.equal((await nodes(row.id)).find((item) => item.nodeKey === "analyze")?.status, "ready");
        }
        const controlled = await footprint(row.id);
        release.release();
        await bounded(returned.promise, "late fixture returns after worker interruption");
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(await footprint(row.id), controlled, "late success cannot overwrite the current run, node or events");
        if (action === "cancel") {
          assert.equal(controlled.run.status, "cancelled");
          assert.equal(controlled.run.answer, null);
        } else {
          assert.equal(controlled.run.status, "paused");
          assert.equal(controlled.run.errorCategory, null);
          assert.equal(controlled.run.terminationReason, null);
          assert.equal(controlled.run.answer, null);
        }
        assert.ok(!JSON.stringify(controlled).includes(`STALE_MODEL_RESULT_${marker}`),
          "a safe terminal message is allowed, but late model text must never reach the run, nodes or events");
        assert.ok(controlled.nodes.every((item) => item.outputContent === null && item.outputHash === null));
        assert.ok(controlled.events.every((item) => item.eventType !== "replace"));
        assert.equal(calls.length, 1);
        assert.deepEqual(budgetOf(await view(row.publicId)), reserved, "fenced results do not erase unknown spend");
      } finally { release.release(); await bounded(execution, "drain stale worker"); }
    });
  }
});
