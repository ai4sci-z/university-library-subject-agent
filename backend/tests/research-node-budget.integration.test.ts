import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const hash = (value = randomUUID()) => createHash("sha256").update(value).digest("hex");

test("research node ledger conserves armed budgets and fences dispatch", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("External calls are forbidden in ledger tests"); });
  const [{ db, pool }, s, { and, eq, inArray, desc }, budget, plans, users] = await Promise.all([
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"),
    import("../src/lib/research-node-budget-store.ts"), import("../src/lib/research-plan-contract.ts"),
    import("./fixtures/research-test-users.ts")
  ]);
  const ownerId = 989_691;
  const projectIds: number[] = [];
  const reserve = budget.reserveResearchNodeCall;
  const settle = budget.settleResearchNodeCall;
  const read = budget.getResearchNodeBudgetUsage;
  const category = (expected: string) => (error: unknown) =>
    error instanceof budget.ResearchNodeBudgetError && error.category === expected;
  t.after(async () => {
    try {
      for (const projectId of projectIds) {
        const bindings = await db.select().from(s.agentRunResearchBindings).where(eq(s.agentRunResearchBindings.projectId, projectId));
        const runIds = bindings.map((row) => row.runId);
        if (runIds.length) {
          await db.delete(s.agentRunSteps).where(inArray(s.agentRunSteps.runId, runIds));
          await db.delete(s.researchPlanNodeRuns).where(inArray(s.researchPlanNodeRuns.runId, runIds));
          await db.delete(s.agentRunResearchBindings).where(inArray(s.agentRunResearchBindings.runId, runIds));
          await db.delete(s.agentRuns).where(inArray(s.agentRuns.id, runIds));
        }
        await db.update(s.researchPlans).set({ currentVersionId: null }).where(eq(s.researchPlans.projectId, projectId));
        const versions = await db.select().from(s.researchPlanVersions)
          .where(eq(s.researchPlanVersions.projectId, projectId)).orderBy(desc(s.researchPlanVersions.versionNo));
        for (const version of versions) await db.delete(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, version.id));
        await db.delete(s.researchPlans).where(eq(s.researchPlans.projectId, projectId));
        await db.update(s.researchManuscripts).set({ currentRevisionId: null }).where(eq(s.researchManuscripts.projectId, projectId));
        await db.delete(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.projectId, projectId));
        await db.delete(s.researchManuscripts).where(eq(s.researchManuscripts.projectId, projectId));
        await db.delete(s.projectMembers).where(eq(s.projectMembers.projectId, projectId));
        await db.delete(s.researchProjects).where(eq(s.researchProjects.id, projectId));
      }
      // Covers a fixture failing before its binding was inserted.
      await db.delete(s.agentRuns).where(eq(s.agentRuns.userId, ownerId));
      await users.removeResearchTestUsers([ownerId]);
    } finally {
      await pool.end();
    }
  });
  await users.seedResearchTestUsers([{ id: ownerId }]);

  async function fixture(options: {
    nodeTokens?: number; nodeWallMs?: number;
    limits?: Partial<{ maxTokens: number; maxCostMicros: number; maxWallTimeMs: number }>;
  } = {}) {
    const projectId = Number((await db.insert(s.researchProjects).values({ ownerId, title: "Node budget fixture" }))[0].insertId);
    projectIds.push(projectId);
    await db.insert(s.projectMembers).values({ projectId, userId: ownerId, role: "owner" });
    const manuscriptId = Number((await db.insert(s.researchManuscripts).values({
      projectId, title: "Budget manuscript", createdBy: ownerId
    }))[0].insertId);
    const inputRevisionId = Number((await db.insert(s.manuscriptRevisions).values({
      projectId, manuscriptId, revisionNo: 1, contentHash: hash(), idempotencyKey: randomUUID(), createdBy: ownerId
    }))[0].insertId);
    const nodeTokens = options.nodeTokens ?? 500;
    const nodeWallMs = options.nodeWallMs ?? 5_000;
    const plan = plans.validateResearchPlan({
      schemaVersion: 1, objective: "Verify persistent accounting", constraints: [], sourceRequirements: [],
      deliverables: [{ key: "text", title: "Text", kind: "chat_text", description: "Test output" }],
      budget: { maxTokens: nodeTokens * 2, maxCostMicros: 1_000, maxWallTimeMs: nodeWallMs * 2, maxToolCalls: 2, maxConcurrency: 2 },
      successCriteria: ["Conserve budgets"],
      nodes: ["analyze", "draft"].map((key) => ({
        key, title: key, kind: key, instructions: "Fixture only", dependsOn: [], sourceRequirements: [],
        budget: { maxTokens: nodeTokens, maxWallTimeMs: nodeWallMs, maxToolCalls: 1 }
      }))
    });
    const planId = Number((await db.insert(s.researchPlans).values({
      publicId: randomUUID(), projectId, manuscriptId, inputRevisionId, title: "Budget plan", objective: plan.plan.objective,
      constraints: [], requestedDeliverable: {}, requestKey: randomUUID(), requestHash: hash(), createdBy: ownerId
    }))[0].insertId);
    const versionValues = {
      projectId, planId, status: "approved" as const, modelAlias: "fixture", modelMode: "user" as const,
      promptVersion: "fixture-v1", schemaContractVersion: "research-plan-v1", createdBy: ownerId
    };
    const planVersionId = Number((await db.insert(s.researchPlanVersions).values({
      ...versionValues, publicId: randomUUID(), versionNo: 1, contentHash: plan.contentHash,
      planJson: plan.plan, topologicalOrder: plan.topologicalOrder, requestKey: randomUUID(), requestHash: hash()
    }))[0].insertId);
    const owner = `ledger-${randomUUID()}`;
    const limits = { maxTokens: nodeTokens * 2, maxCostMicros: 1_000, maxWallTimeMs: nodeWallMs * 2, ...options.limits };
    const state = { schemaVersion: 1, researchExecution: { mode: "model", config: { modelAlias: "fixture" }, limits } };
    const runId = Number((await db.insert(s.agentRuns).values({
      publicId: randomUUID(), userId: ownerId, sessionId: randomUUID(), requestKey: randomUUID(), goal: "Budget fixture",
      status: "running", state, leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + 600_000)
    }))[0].insertId);
    await db.insert(s.agentRunResearchBindings).values({
      runId, projectId, manuscriptId, inputRevisionId, planId, planVersionId, planContentHash: plan.contentHash
    });
    const inputs: Parameters<typeof reserve>[0][] = [];
    for (const [ordinal, spec] of plan.plan.nodes.entries()) {
      const executionInputHash = hash();
      const nodeRunId = Number((await db.insert(s.researchPlanNodeRuns).values({
        publicId: randomUUID(), projectId, runId, planId, planVersionId, nodeKey: spec.key, ordinal, kind: spec.kind,
        status: "running", version: 1, attempt: 1, dependencyKeys: [], nodeSpecHash: plans.researchPlanNodeSpecHash(spec),
        executionInputHash, maxTokens: nodeTokens, maxWallTimeMs: nodeWallMs, maxToolCalls: 1
      }))[0].insertId);
      inputs.push({
        projectId, runId, planVersionId, nodeRunId, nodeVersion: 1, executionInputHash, owner,
        modelAlias: "fixture-model", promptVersion: "fixture-v1", requestHash: hash(),
        reserved: { inputTokens: 60, outputTokens: 40, costMicros: 100 }, limits, nodeMaxTokens: nodeTokens, timeoutMs: 1_000
      });
    }
    return { projectId, runId, planId, planVersionId, plan, state, versionValues, inputs };
  }

  async function step(id: number) {
    const [row] = await db.select().from(s.agentRunSteps).where(eq(s.agentRunSteps.id, id));
    assert.ok(row);
    return row;
  }
  async function retry(input: Parameters<typeof reserve>[0]) {
    const next = { ...input, nodeVersion: input.nodeVersion + 1 };
    await db.update(s.researchPlanNodeRuns).set({ version: next.nodeVersion, status: "running" })
      .where(eq(s.researchPlanNodeRuns.id, input.nodeRunId));
    return next;
  }
  const receipt = { inputTokens: 30, outputTokens: 20, reasoningTokens: 5, costMicros: 40 };

  await t.test("parallel branches cannot overdraw a frozen run", async () => {
    const f = await fixture({ limits: { maxTokens: 150 } });
    const results = await Promise.allSettled(f.inputs.map(reserve));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    for (const result of results) if (result.status === "rejected") assert.ok(category("budget_exceeded")(result.reason));
    const usage = await read(f.runId);
    assert.equal(usage.inputTokens + usage.outputTokens, 100);
    assert.equal(usage.unknownCalls, 1);
    assert.equal(usage.activeWallTimeMs, 1_000);
    assert.equal(Object.keys(usage.byNode).length, 1);
  });

  await t.test("ordinals include non-model history and remain distinct under concurrency", async () => {
    const f = await fixture();
    await db.insert(s.agentRunSteps).values({ runId: f.runId, ordinal: 17, attempt: 2, kind: "tool", status: "completed", startedAt: new Date() });
    const results = await Promise.all(f.inputs.map(reserve));
    const rows = await Promise.all(results.map((result) => step(result.stepId)));
    assert.deepEqual(rows.map((row) => row.ordinal).sort((a, b) => a - b), [18, 19]);
    assert.ok(rows.every((row) => row.attempt === 1 && row.status === "running"));
    const usage = await read(f.runId);
    assert.equal(usage.unknownCalls, 2);
    assert.equal(usage.byNode.analyze.inputTokens, 60);
    assert.equal(usage.byNode.draft.activeWallTimeMs, 1_000);
    assert.equal((await read(f.runId, "analyze")).inputTokens, 60);
    assert.equal((await read(f.runId, "missing")).unknownCalls, 0);
  });

  await t.test("unacknowledged dispatch blocks takeover and terminal unknown failures block manual retry", async () => {
    const f = await fixture();
    const input = f.inputs[0];
    const results = await Promise.allSettled([reserve(input), reserve(input)]);
    const success = results.find((result) => result.status === "fulfilled");
    assert.ok(success?.status === "fulfilled");
    assert.equal(results.filter((result) => result.status === "rejected" && category("dispatch_unknown")(result.reason)).length, 1);
    const next = await retry({ ...input, owner: `takeover-${randomUUID()}` });
    await db.update(s.agentRuns).set({ leaseOwner: next.owner }).where(eq(s.agentRuns.id, f.runId));
    await assert.rejects(reserve(next), category("dispatch_unknown"));
    await settle({ ...success.value, runId: f.runId, requestHash: input.requestHash, errorCategory: "timeout" });
    await assert.rejects(reserve(next), category("dispatch_unknown"));
    assert.equal((await read(f.runId)).unknownCalls, 1);
    assert.equal((await read(f.runId)).inputTokens, 60);
    assert.equal((await read(f.runId)).activeWallTimeMs, 1_000);
    await assert.rejects(settle({ ...success.value, runId: f.runId, requestHash: input.requestHash, usage: receipt }), category("conflict"));
  });

  await t.test("same node key blocks unknown dispatch and conserves verified charges across plan versions", async () => {
    const f = await fixture();
    const input = { ...f.inputs[0], reserved: { inputTokens: 200, outputTokens: 100, costMicros: 100 } };
    const first = await reserve(input);
    const nextPlan = plans.validateResearchPlan({ ...f.plan.plan, constraints: ["New plan version"] });
    const planVersionId = Number((await db.insert(s.researchPlanVersions).values({
      ...f.versionValues, publicId: randomUUID(), versionNo: 2, parentVersionId: f.planVersionId,
      contentHash: nextPlan.contentHash, planJson: nextPlan.plan, topologicalOrder: nextPlan.topologicalOrder,
      requestKey: randomUUID(), requestHash: hash()
    }))[0].insertId);
    await db.update(s.agentRunResearchBindings).set({ planVersionId, planContentHash: nextPlan.contentHash })
      .where(eq(s.agentRunResearchBindings.runId, f.runId));
    await db.update(s.researchPlanNodeRuns).set({ status: "superseded" }).where(eq(s.researchPlanNodeRuns.id, input.nodeRunId));
    const nodeRunId = Number((await db.insert(s.researchPlanNodeRuns).values({
      publicId: randomUUID(), projectId: f.projectId, runId: f.runId, planId: f.planId, planVersionId,
      nodeKey: "analyze", ordinal: 0, kind: "analyze", status: "running", version: 1, attempt: 1,
      dependencyKeys: [], nodeSpecHash: plans.researchPlanNodeSpecHash(nextPlan.plan.nodes[0]),
      executionInputHash: input.executionInputHash, maxTokens: 500, maxWallTimeMs: 5_000, maxToolCalls: 1
    }))[0].insertId);
    const next = { ...input, nodeRunId, planVersionId };
    await assert.rejects(reserve(next), category("dispatch_unknown"));
    await settle({ ...first, runId: f.runId, requestHash: input.requestHash,
      usage: { ...input.reserved, reasoningTokens: 0 }, latencyMs: 1_000 });
    await assert.rejects(reserve(next), category("budget_exceeded"));
    await reserve({ ...next, reserved: { inputTokens: 100, outputTokens: 100, costMicros: 100 } });
    assert.equal((await read(f.runId, "analyze")).inputTokens, 300);
    assert.equal((await read(f.runId)).unknownCalls, 1);
    await assert.rejects(reserve({ ...input, requestHash: hash() }), category("conflict"));
  });

  await t.test("pause and resume cannot disguise a cancelled unknown call as a new dispatch", async () => {
    const f = await fixture();
    const input = f.inputs[0];
    const first = await reserve(input);
    const before = await read(f.runId);
    await db.transaction(async (tx) => {
      await tx.update(s.agentRuns).set({ status: "paused", leaseOwner: null, leaseExpiresAt: null }).where(eq(s.agentRuns.id, f.runId));
      await tx.update(s.researchPlanNodeRuns).set({ status: "ready", version: 2 }).where(eq(s.researchPlanNodeRuns.id, input.nodeRunId));
      await tx.update(s.agentRunSteps).set({ status: "cancelled", errorCategory: "paused", completedAt: new Date() })
        .where(eq(s.agentRunSteps.id, first.stepId));
    });
    await db.update(s.agentRuns).set({ status: "running", leaseOwner: input.owner, leaseExpiresAt: new Date(Date.now() + 600_000) })
      .where(eq(s.agentRuns.id, f.runId));
    const next = await retry({ ...input, nodeVersion: 2 });
    await assert.rejects(reserve(next), category("dispatch_unknown"));
    await assert.rejects(reserve({ ...next, requestHash: hash() }), category("dispatch_unknown"));
    assert.deepEqual(await read(f.runId), before);
    await settle({ ...first, runId: f.runId, requestHash: input.requestHash, usage: receipt, latencyMs: 200 });
    await reserve(next);
    assert.equal((await read(f.runId)).unknownCalls, 1, "only a verified receipt removes the unknown barrier");
  });

  await t.test("frozen limits and real node budgets reject caller inflation or missing state", async () => {
    const f = await fixture({ limits: { maxTokens: 150 } });
    const input = f.inputs[0];
    await assert.rejects(reserve({ ...input, limits: { ...input.limits, maxTokens: 9_999 } }), category("conflict"));
    await assert.rejects(reserve({ ...input, nodeMaxTokens: 9_999 }), category("conflict"));
    await db.update(s.agentRuns).set({ state: { schemaVersion: 1 } }).where(eq(s.agentRuns.id, f.runId));
    await assert.rejects(reserve(input), category("conflict"));
    await db.update(s.agentRuns).set({ state: f.state }).where(eq(s.agentRuns.id, f.runId));
    await assert.rejects(reserve({ ...input, reserved: { inputTokens: 151, outputTokens: 0, costMicros: 1 } }), category("budget_exceeded"));
    await db.update(s.agentRuns).set({ state: { ...f.state, researchExecution: {
      ...f.state.researchExecution, limits: { ...input.limits, maxCostMicros: 0 }
    } } }).where(eq(s.agentRuns.id, f.runId));
    await assert.rejects(reserve({ ...input, limits: { ...input.limits, maxCostMicros: 0 } }), category("budget_exceeded"));
    assert.equal((await read(f.runId)).unknownCalls, 0);
  });

  await t.test("bound plan caps still apply when frozen limits are larger", async () => {
    const f = await fixture({ limits: { maxTokens: 10_000, maxCostMicros: 10_000, maxWallTimeMs: 100_000 } });
    await assert.rejects(reserve({ ...f.inputs[0], reserved: { inputTokens: 60, outputTokens: 40, costMicros: 1_001 } }), category("budget_exceeded"));
    const [version] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, f.planVersionId));
    await db.update(s.researchPlanVersions).set({ planJson: { ...f.plan.plan, objective: "Tampered immutable plan" } })
      .where(eq(s.researchPlanVersions.id, f.planVersionId));
    await assert.rejects(reserve(f.inputs[0]), category("conflict"));
    await db.update(s.researchPlanVersions).set({ planJson: version.planJson }).where(eq(s.researchPlanVersions.id, f.planVersionId));
  });

  await t.test("authorization, lease, binding and node fencing precede insertion", async () => {
    const f = await fixture();
    const input = f.inputs[0];
    await db.update(s.projectMembers).set({ role: "viewer" }).where(eq(s.projectMembers.projectId, f.projectId));
    await assert.rejects(reserve(input), category("lease_lost"));
    await db.delete(s.projectMembers).where(eq(s.projectMembers.projectId, f.projectId));
    await assert.rejects(reserve(input), category("lease_lost"));
    await db.insert(s.projectMembers).values({ projectId: f.projectId, userId: ownerId, role: "editor" });
    await db.update(s.researchProjects).set({ status: "archived" }).where(eq(s.researchProjects.id, f.projectId));
    await assert.rejects(reserve(input), category("lease_lost"));
    await db.update(s.researchProjects).set({ status: "active" }).where(eq(s.researchProjects.id, f.projectId));
    await assert.rejects(reserve({ ...input, owner: "stale-worker" }), category("lease_lost"));
    await db.update(s.agentRuns).set({ leaseExpiresAt: new Date(Date.now() - 5_000) }).where(eq(s.agentRuns.id, f.runId));
    await assert.rejects(reserve(input), category("lease_lost"));
    await db.update(s.agentRuns).set({ leaseExpiresAt: new Date(Date.now() + 600_000), status: "paused" }).where(eq(s.agentRuns.id, f.runId));
    await assert.rejects(reserve(input), category("lease_lost"));
    await db.update(s.agentRuns).set({ status: "running" }).where(eq(s.agentRuns.id, f.runId));
    await assert.rejects(reserve({ ...input, planVersionId: input.planVersionId + 1 }), category("conflict"));
    await assert.rejects(reserve({ ...input, nodeVersion: input.nodeVersion + 1 }), category("conflict"));
    await assert.rejects(reserve({ ...input, executionInputHash: hash() }), category("conflict"));
    await db.update(s.researchPlanNodeRuns).set({ status: "ready" }).where(eq(s.researchPlanNodeRuns.id, input.nodeRunId));
    await assert.rejects(reserve(input), category("conflict"));
    await db.update(s.researchPlanNodeRuns).set({ status: "running" }).where(eq(s.researchPlanNodeRuns.id, input.nodeRunId));
    assert.equal((await read(f.runId)).unknownCalls, 0);
    await reserve(input);
    assert.equal((await read(f.runId)).unknownCalls, 1, "editor may dispatch");
  });

  await t.test("verified receipt is exact and idempotent and only whitelisted data persists", async () => {
    const f = await fixture();
    const input = { ...f.inputs[0], prompt: "DO_NOT_STORE_BODY", apiKey: "DO_NOT_STORE_KEY", endpoint: "https://secret.invalid" };
    const reserved = await reserve(input);
    const identity = { ...reserved, runId: f.runId, requestHash: input.requestHash };
    await settle({ ...identity, usage: receipt, latencyMs: 250, errorCategory: "DO_NOT_STORE_ERROR" });
    const before = await step(reserved.stepId);
    await settle({ ...identity, usage: receipt, latencyMs: 250 });
    assert.deepEqual(await step(reserved.stepId), before);
    await assert.rejects(settle({ ...identity, usage: { ...receipt, costMicros: 39 }, latencyMs: 250 }), category("conflict"));
    await assert.rejects(settle({ ...identity, usage: receipt, latencyMs: 251 }), category("conflict"));
    await assert.rejects(settle(identity), category("conflict"));
    const expected = { inputTokens: 30, outputTokens: 20, costMicros: 40, unknownCalls: 0, activeWallTimeMs: 250 };
    assert.deepEqual(await read(f.runId), { ...expected, byNode: { analyze: expected } });
    assert.doesNotMatch(JSON.stringify(before), /DO_NOT_STORE|secret\.invalid/);
    assert.equal(before.errorCategory, null);
    assert.deepEqual(Object.keys(before.args as object).sort(), [
      "schemaVersion", "projectId", "runId", "planVersionId", "nodeRunId", "nodeKey", "nodeVersion", "executionInputHash",
      "owner", "modelAlias", "promptVersion", "requestHash", "reserved", "reservedWallTimeMs"
    ].sort());
    const [node] = await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.id, input.nodeRunId));
    assert.equal(node.status, "running");
    assert.equal(node.version, 1);
    assert.equal(node.usedInputTokens, 0);
    assert.equal(node.outputContent, null);
  });

  await t.test("late receipt after cancellation and revocation touches only its own step", async () => {
    const f = await fixture();
    const first = await reserve(f.inputs[0]);
    const second = await reserve(f.inputs[1]);
    await db.update(s.agentRuns).set({ status: "cancelled", leaseOwner: null, leaseExpiresAt: null }).where(eq(s.agentRuns.id, f.runId));
    await db.update(s.researchPlanNodeRuns).set({ status: "cancelled", version: 2 }).where(eq(s.researchPlanNodeRuns.runId, f.runId));
    await db.update(s.agentRunSteps).set({ status: "cancelled" }).where(eq(s.agentRunSteps.id, first.stepId));
    await db.delete(s.projectMembers).where(eq(s.projectMembers.projectId, f.projectId));
    const beforeRun = await db.select().from(s.agentRuns).where(eq(s.agentRuns.id, f.runId));
    const beforeNodes = await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, f.runId));
    const beforeSecond = await step(second.stepId);
    await settle({ ...first, runId: f.runId, requestHash: f.inputs[0].requestHash, usage: receipt, latencyMs: 2_000 });
    assert.equal((await step(first.stepId)).status, "completed");
    assert.equal((await step(first.stepId)).latencyMs, 1_000, "known elapsed time is capped at its reservation");
    assert.deepEqual(await step(second.stepId), beforeSecond);
    assert.deepEqual(await db.select().from(s.agentRuns).where(eq(s.agentRuns.id, f.runId)), beforeRun);
    assert.deepEqual(await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, f.runId)), beforeNodes);
  });

  await t.test("unknown failure is irreversible and raw error text is never stored", async () => {
    const f = await fixture();
    const first = await reserve(f.inputs[0]);
    const identity = { ...first, runId: f.runId, requestHash: f.inputs[0].requestHash };
    const before = await read(f.runId);
    await settle({ ...identity, errorCategory: "secret upstream body https://provider.invalid", latencyMs: 1 });
    const stored = await step(first.stepId);
    assert.equal(stored.status, "failed");
    assert.equal(stored.errorCategory, "unknown");
    assert.equal(stored.latencyMs, null);
    await settle({ ...identity, errorCategory: "timeout" });
    assert.deepEqual(await step(first.stepId), stored);
    await assert.rejects(settle({ ...identity, usage: receipt }), category("conflict"));
    assert.deepEqual(await read(f.runId), before);
  });

  await t.test("invalid usage and wrong receipt identities never release an armed reservation", async () => {
    const f = await fixture();
    const first = await reserve(f.inputs[0]);
    const identity = { ...first, runId: f.runId, requestHash: f.inputs[0].requestHash };
    const before = await step(first.stepId);
    const invalid: unknown[] = [
      null, {}, { ...receipt, inputTokens: -1 }, { ...receipt, outputTokens: 1.5 },
      { ...receipt, costMicros: NaN }, { ...receipt, costMicros: Infinity }, { ...receipt, inputTokens: "30" },
      { ...receipt, reasoningTokens: 21 }, { ...receipt, costMicros: Number.MAX_SAFE_INTEGER + 1 },
      { ...receipt, reasoningText: "not allowed" }
    ];
    for (const usage of invalid) await assert.rejects(settle({ ...identity, usage: usage as typeof receipt }), category("conflict"));
    for (const usage of [{ ...receipt, inputTokens: 61 }, { ...receipt, outputTokens: 41 }, { ...receipt, costMicros: 101 }]) {
      await assert.rejects(settle({ ...identity, usage }), category("budget_exceeded"));
    }
    await assert.rejects(settle({ ...identity, usage: receipt, latencyMs: -1 }), category("conflict"));
    await assert.rejects(settle({ ...identity, requestHash: hash(), usage: receipt }), category("conflict"));
    await assert.rejects(settle({ ...identity, stepId: 2_147_483_647, usage: receipt }), category("conflict"));
    const other = await fixture();
    await assert.rejects(settle({ ...identity, runId: other.runId, usage: receipt }), category("conflict"));
    assert.deepEqual(await step(first.stepId), before);
  });

  await t.test("audit transaction rollback preserves the full charge and prevents redispatch", async (st) => {
    const f = await fixture();
    const first = await reserve(f.inputs[0]);
    const before = await step(first.stepId);
    const transaction = db.transaction.bind(db);
    const injected = st.mock.method(db, "transaction", (operation: Parameters<typeof db.transaction>[0]) =>
      transaction(async (tx) => {
        await operation(tx);
        throw new Error("injected_audit_commit_failure");
      }));
    await assert.rejects(settle({ ...first, runId: f.runId, requestHash: f.inputs[0].requestHash, usage: receipt }), /injected_audit_commit_failure/);
    injected.mock.restore();
    assert.deepEqual(await step(first.stepId), before);
    assert.equal((await read(f.runId)).unknownCalls, 1);
    await assert.rejects(reserve(f.inputs[0]), category("dispatch_unknown"));
  });

  await t.test("wall time is cumulative across unknown failures and capped actual receipts", async () => {
    const f = await fixture({ nodeWallMs: 1_000, limits: { maxWallTimeMs: 1_500 } });
    const input = { ...f.inputs[0], timeoutMs: 700 };
    const first = await reserve(input);
    await settle({ ...first, runId: f.runId, requestHash: input.requestHash, latencyMs: 1 });
    const next = await retry(input);
    await assert.rejects(reserve({ ...next, timeoutMs: 301 }), category("dispatch_unknown"));
    await assert.rejects(reserve({ ...f.inputs[1], timeoutMs: 801 }), category("budget_exceeded"));
    const second = await reserve({ ...f.inputs[1], timeoutMs: 800 });
    await settle({ ...second, runId: f.runId, requestHash: f.inputs[1].requestHash, usage: receipt, latencyMs: 2_000 });
    assert.equal((await read(f.runId)).activeWallTimeMs, 1_500);
    assert.equal((await read(f.runId)).byNode.analyze.activeWallTimeMs, 700);
    assert.equal((await read(f.runId)).byNode.draft.activeWallTimeMs, 800);
    await assert.rejects(reserve({ ...await retry(f.inputs[1]), timeoutMs: 1 }), category("budget_exceeded"));
  });

  await t.test("verified actual time allows only the remaining node and run allowance", async () => {
    const f = await fixture({ nodeWallMs: 1_000, limits: { maxWallTimeMs: 1_000 } });
    const first = await reserve(f.inputs[0]);
    await settle({ ...first, runId: f.runId, requestHash: f.inputs[0].requestHash, usage: receipt, latencyMs: 200 });
    const next = await retry(f.inputs[0]);
    await assert.rejects(reserve({ ...next, timeoutMs: 801 }), category("budget_exceeded"));
    await reserve({ ...next, timeoutMs: 800 });
    assert.equal((await read(f.runId)).activeWallTimeMs, 1_000);
  });

  await t.test("corrupted ledger fails closed for DTO, dispatch and settlement", async () => {
    const f = await fixture();
    const first = await reserve(f.inputs[0]);
    const original = await step(first.stepId);
    const args = original.args as Record<string, unknown>;
    const mutations: Partial<typeof s.agentRunSteps.$inferInsert>[] = [
      { args: null }, { args: { ...args, schemaVersion: 2 } }, { args: { ...args, runId: f.runId + 1 } },
      { args: { ...args, reserved: { inputTokens: -1, outputTokens: 40, costMicros: 100 } } },
      { args: { ...args, reservedWallTimeMs: "1000" } }, { args: { ...args, reservedWallTimeMs: 0 } },
      { result: null }, { actionHash: hash() }, { attempt: 2 }, { status: "completed" },
      { status: "completed", result: { schemaVersion: 1, accounting: "verified", usage: { ...receipt, costMicros: 101 } }, latencyMs: 10 },
      { status: "completed", result: { schemaVersion: 1, accounting: "verified", usage: receipt }, latencyMs: 1_001 },
      { result: { schemaVersion: 1, accounting: "unknown", body: "unexpected private field" } }
    ];
    for (const mutation of mutations) {
      await db.update(s.agentRunSteps).set(mutation).where(eq(s.agentRunSteps.id, first.stepId));
      await assert.rejects(read(f.runId), category("conflict"));
      await assert.rejects(read(f.runId, "draft"), category("conflict"), "node filter cannot hide a damaged record");
      await assert.rejects(reserve(f.inputs[1]), category("conflict"));
      await assert.rejects(settle({ ...first, runId: f.runId, requestHash: f.inputs[0].requestHash, usage: receipt }), category("conflict"));
      await db.update(s.agentRunSteps).set({
        args: original.args, result: original.result, status: original.status, attempt: original.attempt,
        actionHash: original.actionHash, latencyMs: original.latencyMs
      }).where(eq(s.agentRunSteps.id, first.stepId));
    }
    const second = await reserve(f.inputs[1]);
    await db.update(s.agentRunSteps).set({ args: { ...args, reserved: {
      inputTokens: Number.MAX_SAFE_INTEGER - 1, outputTokens: 0, costMicros: 100
    } } }).where(eq(s.agentRunSteps.id, first.stepId));
    await assert.rejects(read(f.runId), category("conflict"), "sum overflow must never round into an admissible budget");
    await db.update(s.agentRunSteps).set({ args: original.args }).where(eq(s.agentRunSteps.id, first.stepId));
    await db.update(s.agentRunSteps).set({ args: original.args, actionHash: original.actionHash })
      .where(and(eq(s.agentRunSteps.id, second.stepId), eq(s.agentRunSteps.runId, f.runId)));
    await assert.rejects(read(f.runId), category("conflict"), "duplicate execution identities are ledger corruption");
  });
});
