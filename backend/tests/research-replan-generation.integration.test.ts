import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const hash = (value = randomUUID()) => createHash("sha256").update(value).digest("hex");
const normalizedOutputHash = (value: string) => hash(JSON.stringify(value.normalize("NFC").replace(/\s+/g, " ").trim()));
const modelEnvironment = {
  RESEARCH_PLANNER_MODE: "deterministic", RESEARCH_EXECUTOR_MODE: "model", RESEARCH_EXECUTOR_MODEL_ID: "customer-openai",
  RESEARCH_EXECUTOR_INPUT_MICROS_PER_MILLION: "0", RESEARCH_EXECUTOR_OUTPUT_MICROS_PER_MILLION: "1000000",
  RESEARCH_EXECUTOR_MAX_OUTPUT_TOKENS: "512", RESEARCH_EXECUTOR_TIMEOUT_MS: "30000",
  CUSTOM_LLM_BASE_URL: "http://127.0.0.1:1/replan-generation-fixture/v1", CUSTOM_LLM_MODEL: "generation-fixture",
  CUSTOM_LLM_API_KEY: "fake-key-generation-fixture", CUSTOM_LLM_TRANSPORT: "openai_chat_completions", CUSTOM_LLM_REASONING: "false",
  DEEPSEEK_USER_SCOPE_SECRET: "fake-secret-generation-fixture-isolation"
};
const proposal = { schemaVersion: 1 as const, actions: ["Clarify the scope"], checkpoints: ["Preserve source attribution"], evidenceKeys: [] };
const receipt = { inputTokens: 30, outputTokens: 20, reasoningTokens: 5, costMicros: 20 };
function gate() { let release!: () => void; const promise = new Promise<void>((resolve) => { release = resolve; }); return { promise, release }; }
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Fixture barrier timed out")), 10_000); })]); }
  finally { clearTimeout(timer); }
}

test("replan generation persists one dispatch, independent leases and mixed budgets on real MySQL", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const priorEnvironment = new Map(Object.keys(modelEnvironment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, modelEnvironment);
  let respond: (() => Promise<Response>) | null = null;
  let externalCalls = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    externalCalls += 1;
    assert.equal(input instanceof Request ? input.url : String(input), `${modelEnvironment.CUSTOM_LLM_BASE_URL}/chat/completions`);
    assert.ok(respond, "Only the explicitly controlled API worker may execute a model request");
    return respond();
  });
  const [{ db, pool }, s, { eq, inArray, desc }, store, budgets, contracts, models, runStore, replans, reconciliation, users, { appRouter }, worker] = await Promise.all([
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"),
    import("../src/lib/research-replan-generation-store.ts"), import("../src/lib/research-node-budget-store.ts"),
    import("../src/lib/research-plan-contract.ts"), import("../src/lib/research-node-model.ts"), import("../src/lib/agent-run-store.ts"),
    import("../src/lib/research-agent-replan-store.ts"), import("../src/lib/research-node-reconciliation-store.ts"),
    import("./fixtures/research-test-users.ts"), import("../src/api/root.ts"), import("../src/lib/research-replan-generation-worker.ts")
  ]);
  const compiler = await import("../src/lib/research-replan-generation-contract.ts");
  const actorId = 989_831, outsiderId = 989_832;
  const projectIds: number[] = [], runIds: number[] = [], runPublicIds: string[] = [];
  const caller = (id: number | null) => appRouter.createCaller({ user: id === null ? null : { id, name: "Generation fixture", role: "user" },
    authMethod: id === null ? null : "local", requestId: randomUUID(), clientAddressHash: "generation-fixture" });
  const api = caller(actorId).agentRuns;
  const audit = () => ({ actorId, action: "research_agent.generation_fixture", targetType: "agent_run", outcome: "success" });
  let failQuery: RegExp | null = null;
  const acquire = pool.getConnection.bind(pool), wrapped = new WeakSet<object>();
  t.mock.method(pool, "getConnection", async () => {
    const connection = await acquire();
    if (!wrapped.has(connection)) {
      wrapped.add(connection);
      const query = connection.query.bind(connection);
      t.mock.method(connection, "query", async (options: any, values: any) => {
        const statement = typeof options === "string" ? options : options.sql;
        if (failQuery?.test(statement)) return query("select generation_fixture_missing_column from agent_runs limit 1");
        return query(options, values);
      });
    }
    return connection;
  });
  await users.seedResearchTestUsers([{ id: actorId }, { id: outsiderId }]);
  t.after(async () => {
    failQuery = null;
    try {
      // No worker remains in flight when cleanup starts; only this test's recorded identities are removed.
      if (runIds.length) {
        await db.delete(s.researchReplanGenerationJobs).where(inArray(s.researchReplanGenerationJobs.runId, runIds));
        await db.delete(s.agentRunCommands).where(inArray(s.agentRunCommands.runId, runIds));
        await db.delete(s.agentRunReplanNodes).where(inArray(s.agentRunReplanNodes.runId, runIds));
        await db.delete(s.agentRunReplans).where(inArray(s.agentRunReplans.runId, runIds));
        await db.update(s.researchPlanNodeRuns).set({ reusedFromNodeRunId: null }).where(inArray(s.researchPlanNodeRuns.runId, runIds));
        await db.delete(s.researchPlanNodeRuns).where(inArray(s.researchPlanNodeRuns.runId, runIds));
        await db.delete(s.agentRunEvents).where(inArray(s.agentRunEvents.runId, runIds));
        await db.delete(s.agentRunSteps).where(inArray(s.agentRunSteps.runId, runIds));
        await db.delete(s.agentRunResearchSources).where(inArray(s.agentRunResearchSources.runId, runIds));
        await db.delete(s.agentRunResearchBindings).where(inArray(s.agentRunResearchBindings.runId, runIds));
        await db.delete(s.agentRuns).where(inArray(s.agentRuns.id, runIds));
      }
      for (const projectId of projectIds) {
        await db.delete(s.researchContextPacketItems).where(eq(s.researchContextPacketItems.projectId, projectId));
        await db.delete(s.researchContextPackets).where(eq(s.researchContextPackets.projectId, projectId));
        await db.delete(s.researchCorpusSourceHeads).where(eq(s.researchCorpusSourceHeads.projectId, projectId));
        await db.delete(s.researchSourceChunks).where(eq(s.researchSourceChunks.projectId, projectId));
        await db.delete(s.researchIngestionJobs).where(eq(s.researchIngestionJobs.projectId, projectId));
        await db.delete(s.researchCorpusSources).where(eq(s.researchCorpusSources.projectId, projectId));
        await db.update(s.researchPlans).set({ currentVersionId: null }).where(eq(s.researchPlans.projectId, projectId));
        for (const row of await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.projectId, projectId)).orderBy(desc(s.researchPlanVersions.versionNo))) {
          await db.delete(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, row.id));
        }
        await db.delete(s.researchPlans).where(eq(s.researchPlans.projectId, projectId));
        await db.update(s.researchManuscripts).set({ currentRevisionId: null }).where(eq(s.researchManuscripts.projectId, projectId));
        await db.delete(s.manuscriptSections).where(eq(s.manuscriptSections.projectId, projectId));
        await db.delete(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.projectId, projectId));
        await db.delete(s.researchManuscripts).where(eq(s.researchManuscripts.projectId, projectId));
        await db.delete(s.sourceSnapshots).where(eq(s.sourceSnapshots.projectId, projectId));
        await db.delete(s.researchSourceObjects).where(eq(s.researchSourceObjects.projectId, projectId));
        await db.delete(s.researchParserVersions).where(eq(s.researchParserVersions.projectId, projectId));
        await db.delete(s.researchCorpora).where(eq(s.researchCorpora.projectId, projectId));
        await db.delete(s.researchSources).where(eq(s.researchSources.projectId, projectId));
        await db.delete(s.projectMembers).where(eq(s.projectMembers.projectId, projectId));
        await db.delete(s.researchProjects).where(eq(s.researchProjects.id, projectId));
      }
      await db.delete(s.auditLogs).where(inArray(s.auditLogs.actorId, [actorId, outsiderId]));
      if (runPublicIds.length) await db.delete(s.auditLogs).where(inArray(s.auditLogs.targetId, runPublicIds));
      await users.removeResearchTestUsers([actorId, outsiderId]);
      assert.equal((await db.select().from(s.agentRuns).where(eq(s.agentRuns.userId, actorId))).length, 0);
      t.diagnostic(`Own fixtures removed; ${externalCalls} controlled transport requests, no external network or daily3306 access`);
    } finally {
      await pool.end();
      for (const [key, value] of priorEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  });

  async function fixture(options: { unrelatedDraft?: boolean; intermediateReview?: boolean } = {}) {
    const projectId = Number((await db.insert(s.researchProjects).values({ ownerId: actorId, title: "Generation fixture" }))[0].insertId);
    projectIds.push(projectId);
    await db.insert(s.projectMembers).values({ projectId, userId: actorId, role: "owner" });
    const manuscriptId = Number((await db.insert(s.researchManuscripts).values({ projectId, title: "Frozen manuscript", createdBy: actorId }))[0].insertId);
    const revisionId = Number((await db.insert(s.manuscriptRevisions).values({ projectId, manuscriptId, revisionNo: 1,
      contentHash: hash("Frozen section"), idempotencyKey: randomUUID(), createdBy: actorId }))[0].insertId);
    await db.update(s.researchManuscripts).set({ currentRevisionId: revisionId }).where(eq(s.researchManuscripts.id, manuscriptId));
    await db.insert(s.manuscriptSections).values({ projectId, manuscriptId, revisionId, sectionKey: "intro", heading: "Introduction",
      content: "Frozen section", contentHash: hash("Frozen section"), sortOrder: 0 });
    const plannedNodes = ["analyze", "draft", "review"].map((key, index, keys) => ({ key, kind: key, title: key, instructions: `Complete ${key}`,
      dependsOn: index === 0 ? [] : [keys[index - 1]], requiresUserApproval: key === "review", sourceRequirements: [],
      budget: { maxTokens: 16000, maxWallTimeMs: 90000, maxToolCalls: 2 } }));
    if (options.unrelatedDraft) plannedNodes.push({ ...plannedNodes[1], key: "unrelated_draft", title: "Unrelated draft" });
    if (options.intermediateReview) plannedNodes.push({ ...plannedNodes[1], key: "export", kind: "export", dependsOn: ["review"], title: "Export" });
    const plan = contracts.validateResearchPlan({ schemaVersion: 1, objective: "Improve the existing synthetic draft", constraints: [],
      deliverables: [{ key: "text", title: "Text", kind: "chat_text", description: "Synthetic draft" }], sourceRequirements: [], successCriteria: ["Preserve attribution"],
      budget: { maxTokens: 64000, maxCostMicros: 1000000, maxWallTimeMs: 360000, maxToolCalls: plannedNodes.length * 2, maxConcurrency: 1 },
      nodes: plannedNodes });
    const planId = Number((await db.insert(s.researchPlans).values({ publicId: randomUUID(), projectId, manuscriptId, inputRevisionId: revisionId,
      title: "Generation fixture plan", objective: plan.plan.objective, constraints: [], requestedDeliverable: {}, createdBy: actorId,
      requestKey: randomUUID(), requestHash: hash() }))[0].insertId);
    const versionPublicId = randomUUID();
    const versionId = Number((await db.insert(s.researchPlanVersions).values({ publicId: versionPublicId, projectId, planId, versionNo: 1,
      status: "approved", contentHash: plan.contentHash, planJson: plan.plan, topologicalOrder: plan.topologicalOrder,
      modelAlias: "fixture", promptVersion: "fixture-v1", schemaContractVersion: "research-plan-v1", requestKey: randomUUID(), requestHash: hash(), createdBy: actorId }))[0].insertId);
    await db.update(s.researchPlans).set({ currentVersionId: versionId }).where(eq(s.researchPlans.id, planId));
    const config = models.bindResearchNodeExecutorConfig(models.loadResearchNodeExecutorConfig());
    const execution = { mode: "model" as const, config, limits: { maxTokens: 64000, maxCostMicros: 1000000, maxWallTimeMs: 360000 },
      confirmation: { configHash: runStore.getResearchExecutionPreview().confirmationHash!, confirmedBy: actorId, confirmedAt: new Date().toISOString() } };
    const publicId = randomUUID();
    runPublicIds.push(publicId);
    const runId = Number((await db.insert(s.agentRuns).values({ publicId, userId: actorId, sessionId: randomUUID(), requestKey: randomUUID(),
      goal: plan.plan.objective, status: "paused", version: 5, state: { ...runStore.initialAgentState([]), researchExecution: execution } }))[0].insertId);
    runIds.push(runId);
    await db.insert(s.agentRunResearchBindings).values({ runId, projectId, manuscriptId, inputRevisionId: revisionId,
      planId, planVersionId: versionId, planContentHash: plan.contentHash });
    const basis = contracts.researchPlanExecutionBasisHashes(plan.plan);
    for (const [ordinal, node] of plan.plan.nodes.entries()) {
      const content = `${node.key} frozen output`;
      await db.insert(s.researchPlanNodeRuns).values({ publicId: randomUUID(), projectId, runId, planId, planVersionId: versionId,
        nodeKey: node.key, ordinal, kind: node.kind, status: node.kind === "review" ? "waiting_for_user" : "succeeded",
        version: 2, attempt: node.kind === "review" ? 0 : 1, dependencyKeys: node.dependsOn,
        nodeSpecHash: contracts.researchPlanNodeSpecHash(node), executionBasisHash: basis[node.key], executionInputHash: hash(),
        maxTokens: node.budget.maxTokens, maxWallTimeMs: node.budget.maxWallTimeMs, maxToolCalls: node.budget.maxToolCalls,
        waitingReason: node.kind === "review" ? "node_approval" : null, outputKind: node.kind === "review" ? null : "text",
        outputContent: node.kind === "review" ? null : content, outputHash: node.kind === "review" ? null : normalizedOutputHash(content) });
    }
    const sourceId = Number((await db.insert(s.researchSources).values({ projectId, canonicalType: "local", canonicalKey: randomUUID(),
      title: "Frozen metadata", provider: "fixture", createdBy: actorId }))[0].insertId);
    const snapshotId = Number((await db.insert(s.sourceSnapshots).values({ projectId, sourceId, contentHash: hash(), provider: "fixture",
      rawPayload: {}, retrievedAt: new Date(), parserVersion: "fixture-v1" }))[0].insertId);
    await db.insert(s.agentRunResearchSources).values({ projectId, runId, sourceSnapshotId: snapshotId });
    const nodes = await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, runId));
    const draft = nodes.find((node) => node.nodeKey === "draft")!;
    const input = { id: publicId, nodeId: draft.publicId, expectedRunVersion: 5, expectedNodeVersion: 2,
      expectedPlanVersionId: versionPublicId, expectedPlanContentHash: plan.contentHash, expectedDraftOutputHash: draft.outputHash!,
      feedback: "Please clarify the scope", requestKey: randomUUID() };
    return { projectId, manuscriptId, revisionId, planId, versionId, runId, publicId, nodes, draft, plan, input, sourceId, snapshotId, execution };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function attachEvidence(f: Fixture) {
    const content = "Full evidence with exact  spacing.\nSecond paragraph.";
    const projectId = f.projectId;
    const corpusId = Number((await db.insert(s.researchCorpora).values({ publicId: randomUUID(), projectId, name: "Evidence corpus", createdBy: actorId }))[0].insertId);
    const objectId = Number((await db.insert(s.researchSourceObjects).values({ publicId: randomUUID(), projectId, sha256: hash(content), byteSize: Buffer.byteLength(content),
      storageProvider: "local", storageBucket: "generation-fixture", storageKey: `private/${randomUUID()}`, originalFilename: "fixture.txt", mediaType: "text/plain", detectedFormat: "text", createdBy: actorId }))[0].insertId);
    await db.update(s.sourceSnapshots).set({ objectId }).where(eq(s.sourceSnapshots.id, f.snapshotId));
    const parserVersionId = Number((await db.insert(s.researchParserVersions).values({ publicId: randomUUID(), projectId, parserName: "generation-fixture", parserVersion: "v1",
      artifactDigest: hash(), configHash: hash(), supportedFormats: ["text/plain"], createdBy: actorId }))[0].insertId);
    const corpusSourceId = Number((await db.insert(s.researchCorpusSources).values({ publicId: randomUUID(), projectId, corpusId, sourceId: f.sourceId,
      snapshotId: f.snapshotId, objectId, status: "ready", createdBy: actorId }))[0].insertId);
    const lineage = { projectId, corpusId, corpusSourceId, snapshotId: f.snapshotId, parserVersionId, createdBy: actorId };
    const ingestionJobId = Number((await db.insert(s.researchIngestionJobs).values({ ...lineage, publicId: randomUUID(), requestKey: randomUUID(), inputHash: hash(),
      status: "completed", phase: "finalize", completedAt: new Date() }))[0].insertId);
    const chunkId = Number((await db.insert(s.researchSourceChunks).values({ ...lineage, publicId: randomUUID(), ingestionJobId,
      chunkKey: hash(), ordinal: 0, strategy: "fixture", strategyVersion: "v1", sectionPath: ["Evidence"], content, contentHash: hash(content), status: "active" }))[0].insertId);
    await db.insert(s.researchCorpusSourceHeads).values({ projectId, corpusSourceId, snapshotId: f.snapshotId, ingestionJobId, generation: 1, activatedAt: new Date() });
    const packetHash = hash();
    const packetId = Number((await db.insert(s.researchContextPackets).values({ publicId: randomUUID(), projectId, planId: f.planId,
      planVersionId: f.versionId, planContentHash: f.plan.contentHash, requestKey: randomUUID(), corpusScope: [corpusId],
      queryText: "Frozen evidence", queryHash: hash(), policyVersion: "fixture-v1", tokenizerVersion: "fixture-v1", maxTokens: 1000,
      usedTokens: 20, candidateCount: 1, selectedCount: 1, eligibleSourceCount: 1, selectedSourceCount: 1,
      packetHash, status: "ready", completedAt: new Date(), createdBy: actorId }))[0].insertId);
    await db.insert(s.researchContextPacketItems).values({ projectId, packetId, corpusSourceId, snapshotId: f.snapshotId,
      ingestionJobId, ordinal: 0, itemKind: "chunk", chunkId, decision: "selected", reason: "selected_direct", estimatedTokens: 20, itemHash: hash(content) });
    await db.update(s.agentRunResearchBindings).set({ contextPacketId: packetId, contextPacketHash: packetHash }).where(eq(s.agentRunResearchBindings.runId, f.runId));
    return { packetId, packetHash, chunkId, content, objectId, corpusSourceId, lineage };
  }
  const readJob = async (f: Fixture) => (await db.select().from(s.researchReplanGenerationJobs).where(eq(s.researchReplanGenerationJobs.runId, f.runId)))[0]!;
  const readRun = async (f: Fixture) => (await db.select().from(s.agentRuns).where(eq(s.agentRuns.id, f.runId)))[0]!;
  const prepared = () => ({ modelAlias: "customer-openai", promptVersion: "research-replan-generation-json.v1" as const,
    requestHash: hash(), reserved: { inputTokens: 100, outputTokens: 100, costMicros: 100 }, timeoutMs: 1000,
    execute: async () => { throw new Error("Store must not execute model methods"); } });
  async function begun(f: Fixture) {
    await store.createOrReuseGeneration(f.input, actorId, audit());
    const claim = await store.claimNextGeneration("fixture-worker", 60000);
    assert.ok(claim); assert.equal(claim.lease.generationId, (await readJob(f)).id);
    return claim;
  }
  async function received(f: Fixture) {
    const claim = await begun(f), loaded = await store.loadGenerationInput(claim.lease);
    const armed = await store.armGenerationCall(claim.lease, prepared());
    const compilation = compiler.compileReworkProposal(proposal, loaded.frozen);
    assert.equal(compilation.ok, true);
    assert.equal(await store.recordGenerationReceipt({ armed, usage: receipt, latencyMs: 25, compilation }), "received");
    return { claim, loaded, armed, compilation };
  }
  async function expire(f: Fixture) { await db.update(s.researchReplanGenerationJobs).set({ leaseExpiresAt: new Date(Date.now() - 2000) }).where(eq(s.researchReplanGenerationJobs.runId, f.runId)); }
  const conflicts = (error: unknown) => !!error && typeof error === "object" && ["CONFLICT", "BAD_REQUEST", "FORBIDDEN", "NOT_FOUND", "UNAUTHORIZED"].includes(String((error as { code?: unknown }).code));

  await t.test("migration has 62 entries, 107 tables and rejects illegal job shape and foreign identities", async () => {
    const [tables] = await pool.query<any[]>("select count(*) as n from information_schema.tables where table_schema=database()");
    const [migrations] = await pool.query<any[]>("select count(*) as n from __drizzle_migrations");
    assert.equal(Number(tables[0].n), 107); assert.equal(Number(migrations[0].n), 62);
    const f = await fixture(); await store.createOrReuseGeneration(f.input, actorId, audit());
    const job = await readJob(f);
    for (const patch of [{ status: "running" }, { dispatchState: "armed" }, { status: "ready", completedAt: new Date() }, { maxAttempts: 4 }, { targetNodeRunId: 2147483647 }]) {
      await assert.rejects(db.update(s.researchReplanGenerationJobs).set(patch as never).where(eq(s.researchReplanGenerationJobs.id, job.id)));
    }
    await store.cancelGeneration({ id: f.publicId, generationId: job.publicId, expectedRunVersion: 6, expectedGenerationVersion: 1, requestKey: randomUUID() }, actorId, audit());
  });

  await t.test("two creates, two workers and two arm calls yield one job, one lease and one reservation", async () => {
    const f = await fixture();
    const results = await Promise.all([store.createOrReuseGeneration(f.input, actorId, audit()), store.createOrReuseGeneration(f.input, actorId, audit())]);
    assert.equal(results.filter((result) => result.idempotent).length, 1); assert.equal(results[0].job.id, results[1].job.id);
    await assert.rejects(store.createOrReuseGeneration({ ...f.input, feedback: "Changed same key" }, actorId, audit()), conflicts);
    const claims = await Promise.all([store.claimNextGeneration("worker-a", 60000), store.claimNextGeneration("worker-b", 60000)]);
    const live = claims.filter((claim) => claim !== null); assert.equal(live.length, 1);
    const arms = await Promise.allSettled([store.armGenerationCall(live[0].lease, prepared()), store.armGenerationCall(live[0].lease, prepared())]);
    assert.equal(arms.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal((await db.select().from(s.agentRunSteps).where(eq(s.agentRunSteps.runId, f.runId))).length, 1);
    const run = await readRun(f); assert.equal(run.status, "paused"); assert.equal(run.leaseOwner, null); assert.equal(run.currentStep, 0);
    assert.deepEqual(await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, f.runId)), f.nodes);
    const usage = await budgets.getResearchNodeBudgetUsage(f.runId); assert.equal(usage.inputTokens, 100); assert.deepEqual(usage.byNode, {});
    await store.failGeneration({ lease: live[0].lease, category: "timeout" });
  });

  await t.test("expired unarmed lease is fenced even when owner is reused; attempt cap prevents infinite recovery", async () => {
    const f = await fixture(), first = await begun(f); await expire(f);
    assert.equal(await store.renewGenerationLease(first.lease, 60000), false);
    const second = await store.claimNextGeneration(first.lease.owner, 60000); assert.ok(second);
    assert.equal(second.lease.leaseEpoch, first.lease.leaseEpoch + 1);
    await assert.rejects(store.armGenerationCall(first.lease, prepared()));
    await expire(f); const third = await store.claimNextGeneration(first.lease.owner, 60000); assert.ok(third);
    await expire(f); assert.equal(await store.claimNextGeneration("last-worker", 60000), null);
    assert.equal((await readJob(f)).status, "failed");
    assert.equal((await budgets.getResearchNodeBudgetUsage(f.runId)).inputTokens, 0);
  });

  await t.test("armed crash retains full reservation, blocks every node, waits for fencing and reconciles without editing draft", async () => {
    const f = await fixture(), claim = await begun(f), armed = await store.armGenerationCall(claim.lease, prepared());
    await db.update(s.agentRunSteps).set({ startedAt: new Date(Date.now() - 10000) }).where(eq(s.agentRunSteps.id, armed.stepId));
    let calls = await api.modelCalls({ id: f.publicId });
    assert.equal(calls.items[0].purpose, "replan_generation"); assert.equal(calls.items[0].nodeKey, "draft"); assert.equal(calls.items[0].canReconcile, false);
    await assert.rejects(db.transaction((tx) => reconciliation.assertResearchCallsReconciled(tx, f.runId, "unrelated")), conflicts);
    await expire(f); assert.equal(await store.claimNextGeneration("replacement-worker", 60000), null);
    calls = await api.modelCalls({ id: f.publicId }); assert.equal(calls.items[0].canReconcile, true);
    await assert.rejects(store.createOrReuseGeneration({ ...f.input, expectedRunVersion: 6, requestKey: randomUUID() }, actorId, audit()), conflicts);
    const request = { id: f.publicId, callId: armed.stepId, expectedRunVersion: 6, requestKey: randomUUID(), decision: "receipt" as const,
      reference: "Synthetic billing receipt", confirmReviewed: true as const, usage: receipt };
    assert.equal((await api.reconcileModelCall(request)).idempotent, false);
    assert.equal((await api.reconcileModelCall(request)).idempotent, true);
    assert.equal((await budgets.getResearchNodeBudgetUsage(f.runId)).inputTokens, 30);
    assert.equal((await budgets.getResearchNodeBudgetUsage(f.runId)).activeWallTimeMs, 1000);
    assert.deepEqual(await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, f.runId)), f.nodes);
    await assert.rejects(budgets.settleResearchNodeCall({ runId: f.runId, stepId: armed.stepId, requestHash: armed.requestHash, usage: receipt }));
  });

  await t.test("bad JSON records trustworthy usage and terminates without preview", async () => {
    const f = await fixture(), claim = await begun(f), armed = await store.armGenerationCall(claim.lease, prepared());
    assert.equal(await store.recordGenerationReceipt({ armed, usage: receipt, latencyMs: 25, compilation: { ok: false, category: "invalid_json" } }), "failed");
    const job = await readJob(f); assert.equal(job.dispatchState, "received"); assert.equal(job.compiledResult, null); assert.equal(job.errorCategory, "invalid_json");
    const used = await budgets.getResearchNodeBudgetUsage(f.runId); assert.equal(used.inputTokens, 30); assert.equal(used.unknownCalls, 0);
    assert.equal(await store.claimNextGeneration("no-resend", 60000), null);
  });

  await t.test("received crash resumes preview only and approval keeps run paused while rerunning draft descendants", async () => {
    const f = await fixture(), data = await received(f); await expire(f);
    const resumed = await store.claimNextGeneration("preview-worker", 60000); assert.ok(resumed); assert.equal(resumed.dispatchState, "received");
    await assert.rejects(store.armGenerationCall(resumed.lease, prepared()), conflicts);
    const preview = await replans.completeGenerationPreview(resumed.lease);
    const job = await readJob(f); assert.equal(job.status, "ready"); assert.equal(job.publicId, preview.generationId);
    await assert.rejects(db.transaction((tx) => store.assertNoActiveGeneration(tx, f.runId)), conflicts);
    const [replan] = await db.select().from(s.agentRunReplans).where(eq(s.agentRunReplans.id, job.outputReplanId!));
    await db.transaction((tx) => store.assertGenerationForReplanApproval(tx, replan!.id));
    const response = await api.decideReplan({ id: f.publicId, replanId: replan!.publicId, expectedRunVersion: 6,
      expectedReplanVersion: 1, previewHash: replan!.impactHash, decision: "approve", requestKey: randomUUID() });
    assert.ok(response); assert.equal((await readRun(f)).status, "paused");
    assert.equal(await store.generatedReplanVisible(db, replan!.id), true, "normal approved head change retains historical visibility");
    await db.transaction((tx) => store.assertNoActiveGeneration(tx, f.runId));
    const nodes = await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, f.runId));
    assert.ok(nodes.some((node) => node.nodeKey === "analyze" && node.reusedFromNodeRunId === f.nodes[0].id));
    assert.ok(nodes.some((node) => node.nodeKey === "draft" && node.planVersionId !== f.versionId && node.outputContent === null));
    assert.equal((await budgets.getResearchNodeBudgetUsage(f.runId)).inputTokens, data.armed ? 30 : 0);
    await db.update(s.researchSources).set({ archivedAt: new Date() }).where(eq(s.researchSources.id, f.sourceId));
    assert.equal(await store.generatedReplanVisible(db, replan!.id), false);
    assert.equal((await api.replanGenerations({ id: f.publicId })).items[0].result, null);
  });

  await t.test("raw draft whitespace and raw candidate drift block publication despite canonical hashes", async () => {
    const f = await fixture(), data = await received(f);
    await db.update(s.researchPlanNodeRuns).set({ outputContent: f.draft.outputContent + "  " }).where(eq(s.researchPlanNodeRuns.id, f.draft.id));
    await assert.rejects(replans.completeGenerationPreview(data.claim.lease));
    assert.equal(await store.renewGenerationLease(data.claim.lease, 60000), false); assert.equal((await readJob(f)).status, "stale");
    const g = await fixture(), second = await received(g); await replans.completeGenerationPreview(second.claim.lease);
    const [replan] = await db.select().from(s.agentRunReplans).where(eq(s.agentRunReplans.runId, g.runId));
    const [candidate] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, replan!.candidatePlanVersionId));
    const changed = structuredClone(candidate!.planJson) as typeof g.plan.plan; changed.objective += " ";
    await db.update(s.researchPlanVersions).set({ planJson: changed }).where(eq(s.researchPlanVersions.id, candidate!.id));
    await assert.rejects(db.transaction((tx) => store.assertGenerationForReplanApproval(tx, replan!.id)), conflicts);
    await api.decideReplan({ id: g.publicId, replanId: replan!.publicId, expectedRunVersion: 6,
      expectedReplanVersion: 1, previewHash: replan!.impactHash, decision: "reject", reason: "Synthetic rejection", requestKey: randomUUID() });
  });

  await t.test("source withdrawal and membership revocation fence jobs and hide derived text", async () => {
    for (const kind of ["source", "member"] as const) {
      const f = await fixture(), data = await received(f);
      if (kind === "source") await db.update(s.researchSources).set({ archivedAt: new Date() }).where(eq(s.researchSources.id, f.sourceId));
      else await db.delete(s.projectMembers).where(eq(s.projectMembers.projectId, f.projectId));
      assert.equal(await store.renewGenerationLease(data.claim.lease, 60000), false); assert.equal((await readJob(f)).status, "stale");
      await assert.rejects(replans.completeGenerationPreview(data.claim.lease));
      if (kind === "source") assert.equal((await store.listOwnedGenerations({ id: f.publicId }, actorId)).items[0].feedback, null);
      else await assert.rejects(store.listOwnedGenerations({ id: f.publicId }, actorId), conflicts);
    }
  });

  await t.test("mixed v1/v2 ledger totals conserve run budget and generation never charges draft bucket", async () => {
    const f = await fixture(), data = await received(f);
    const node = f.nodes[0];
    await db.insert(s.agentRunSteps).values({ runId: f.runId, ordinal: 2, attempt: 1, kind: "research_model", status: "completed", actionName: "research_model",
      actionHash: hash("legacy request"), startedAt: new Date(), completedAt: new Date(), latencyMs: 10,
      args: { schemaVersion: 1, projectId: f.projectId, runId: f.runId, planVersionId: f.versionId, nodeRunId: node.id,
        nodeKey: node.nodeKey, nodeVersion: node.version, executionInputHash: node.executionInputHash, owner: "old-worker", modelAlias: "fixture",
        promptVersion: "fixture-v1", requestHash: hash("legacy request"), reserved: { inputTokens: 100, outputTokens: 100, costMicros: 100 }, reservedWallTimeMs: 1000 },
      result: { schemaVersion: 1, accounting: "verified", usage: receipt } });
    const used = await budgets.getResearchNodeBudgetUsage(f.runId);
    assert.equal(used.inputTokens, 60); assert.equal(used.outputTokens, 40); assert.equal(used.activeWallTimeMs, 35);
    assert.equal(used.byNode.analyze.inputTokens, 30); assert.equal(used.byNode.draft, undefined);
    assert.equal((await budgets.getResearchNodeBudgetUsage(f.runId, "draft")).inputTokens, 0);
    const rows = await db.select().from(s.agentRunSteps).where(eq(s.agentRunSteps.runId, f.runId));
    const generation = rows.find((row) => row.id === data.armed.stepId)!;
    assert.throws(() => budgets.readResearchNodeBudgetLedger([...rows, { ...generation, id: 2147483000, ordinal: 3,
      actionHash: hash("second"), args: { ...(generation.args as object), leaseEpoch: 999, requestHash: hash("second") } }], f.runId));
    await store.cancelGeneration({ id: f.publicId, generationId: (await readJob(f)).publicId, expectedRunVersion: 6,
      expectedGenerationVersion: (await readJob(f)).version, requestKey: randomUUID() }, actorId, audit());
  });

  await t.test("DTO offers only drafts upstream of a waiting terminal review; intermediate review is excluded", async () => {
    const f = await fixture({ unrelatedDraft: true });
    const shown = (await api.status({ id: f.publicId })).run.replanGeneration;
    assert.equal(shown.available, true); assert.deepEqual(shown.candidates.map((node) => node.key), ["draft"]);
    const other = f.nodes.find((node) => node.nodeKey === "unrelated_draft")!;
    await assert.rejects(store.createOrReuseGeneration({ ...f.input, nodeId: other.publicId, expectedDraftOutputHash: other.outputHash! }, actorId, audit()));
    const g = await fixture({ intermediateReview: true });
    const excluded = (await api.status({ id: g.publicId })).run.replanGeneration;
    assert.equal(excluded.available, false); assert.deepEqual(excluded.candidates, []);
    await assert.rejects(store.createOrReuseGeneration(g.input, actorId, audit()));
  });

  await t.test("inherited packet uses original plan identity and current source/chunk checks fence changed evidence", async () => {
    const f = await fixture(), evidence = await attachEvidence(f);
    const [old] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, f.versionId));
    const nextPublicId = randomUUID();
    const nextId = Number((await db.insert(s.researchPlanVersions).values({ ...old!, id: undefined, publicId: nextPublicId,
      versionNo: 2, parentVersionId: f.versionId, requestKey: randomUUID(), requestHash: hash() }))[0].insertId);
    await db.update(s.researchPlans).set({ currentVersionId: nextId }).where(eq(s.researchPlans.id, f.planId));
    await db.update(s.agentRunResearchBindings).set({ planVersionId: nextId }).where(eq(s.agentRunResearchBindings.runId, f.runId));
    await db.update(s.researchPlanNodeRuns).set({ planVersionId: nextId }).where(eq(s.researchPlanNodeRuns.runId, f.runId));
    f.input.expectedPlanVersionId = nextPublicId;
    const claim = await begun(f), loaded = await store.loadGenerationInput(claim.lease);
    assert.equal(loaded.frozen.binding.planVersionId, nextId); assert.equal(loaded.frozen.contextEvidence[0].content, evidence.content);
    assert.equal(loaded.frozen.contextEvidence[0].evidenceKey, `evidence-1-${hash(evidence.content)}`);
    const armed = await store.armGenerationCall(claim.lease, prepared());
    const compilation = compiler.compileReworkProposal({ ...proposal, evidenceKeys: [loaded.frozen.contextEvidence[0].evidenceKey] }, loaded.frozen);
    assert.equal(await store.recordGenerationReceipt({ armed, usage: receipt, latencyMs: 25, compilation }), "received");
    await db.update(s.researchSourceChunks).set({ content: evidence.content + " " }).where(eq(s.researchSourceChunks.id, evidence.chunkId));
    await assert.rejects(replans.completeGenerationPreview(claim.lease));
    assert.equal(await store.renewGenerationLease(claim.lease, 60000), false);
    const g = await fixture(), second = await attachEvidence(g), data = await received(g);
    await replans.completeGenerationPreview(data.claim.lease);
    const job = await readJob(g);
    await db.delete(s.researchContextPacketItems).where(eq(s.researchContextPacketItems.packetId, second.packetId));
    assert.equal(await store.generatedReplanVisible(db, job.outputReplanId!), false);
    assert.equal((await api.replanGenerations({ id: g.publicId })).items[0].result, null);
  });

  await t.test("approved generated constraints and manual descendants cannot leak or restart after source withdrawal", async () => {
    for (const manual of [false, true]) {
      const f = await fixture(), data = await received(f);
      await replans.completeGenerationPreview(data.claim.lease);
      const generated = (await api.replans({ id: f.publicId })).items[0];
      await api.decideReplan({ id: f.publicId, replanId: generated.id, expectedRunVersion: (await readRun(f)).version,
        expectedReplanVersion: generated.version, previewHash: generated.previewHash, decision: "approve", requestKey: randomUUID() });
      if (manual) {
        const binding = (await db.select().from(s.agentRunResearchBindings).where(eq(s.agentRunResearchBindings.runId, f.runId)))[0]!;
        const nodes = await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, f.runId));
        const node = nodes.find((row) => row.planVersionId === binding.planVersionId && row.nodeKey === "draft")!;
        const added = await api.proposeReplan({ id: f.publicId, nodeId: node.publicId, expectedRunVersion: (await readRun(f)).version,
          expectedNodeVersion: node.version, constraint: "Preserve chronology", requestKey: randomUUID() });
        await api.decideReplan({ id: f.publicId, replanId: added.replan.id, expectedRunVersion: (await readRun(f)).version,
          expectedReplanVersion: added.replan.version, previewHash: added.replan.previewHash, decision: "approve", requestKey: randomUUID() });
      }
      const [plan] = await db.select().from(s.researchPlans).where(eq(s.researchPlans.id, f.planId));
      const [version] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, plan!.currentVersionId!));
      assert.ok((await caller(actorId).researchPlans.byId({ projectId: f.projectId, planId: plan!.publicId })).plan);
      await db.update(s.researchSources).set({ archivedAt: new Date() }).where(eq(s.researchSources.id, f.sourceId));
      await assert.rejects(caller(actorId).researchPlans.byId({ projectId: f.projectId, planId: plan!.publicId }), conflicts);
      assert.deepEqual((await caller(actorId).researchPlans.list({ projectId: f.projectId })).items, []);
      const run = await readRun(f);
      await assert.rejects(api.resume({ id: f.publicId, expectedRunVersion: run.version, requestKey: randomUUID() }), conflicts);
      await assert.rejects(caller(actorId).researchPlans.startRun({ projectId: f.projectId, planId: plan!.publicId,
        planVersionId: version!.publicId, contentHash: version!.contentHash, sessionId: randomUUID(), requestKey: randomUUID(),
        executionConfirmation: runStore.getResearchExecutionPreview().confirmationHash!, sourceSnapshotIds: [] }), conflicts);
      const state = await api.status({ id: f.publicId });
      assert.equal(state.run.answer, null); assert.equal(state.run.replanGeneration.available, false);
      assert.equal(JSON.stringify(state).includes("Please clarify the scope"), false);
      assert.equal(JSON.stringify(await api.events({ id: f.publicId })).includes("Please clarify the scope"), false);
      const nodes = await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, f.runId));
      const draft = nodes.find((row) => row.planVersionId === version!.id && row.nodeKey === "draft")!;
      await assert.rejects(store.createOrReuseGeneration({ ...f.input, nodeId: draft.publicId, expectedNodeVersion: draft.version,
        expectedRunVersion: run.version, expectedPlanVersionId: version!.publicId, expectedPlanContentHash: version!.contentHash,
        requestKey: randomUUID() }, actorId, audit()), conflicts);
      const callsBefore = externalCalls;
      await db.update(s.agentRuns).set({ status: "pending" }).where(eq(s.agentRuns.id, f.runId));
      const { executeAgentRun } = await import("../src/lib/agent-loop.ts");
      await executeAgentRun(f.runId);
      const stopped = await readRun(f);
      assert.equal(stopped.status, "cancelled");
      assert.equal(stopped.errorCategory, "research_context_invalidated");
      assert.equal(stopped.leaseOwner, null);
      assert.equal(externalCalls, callsBefore, "Revoked inherited instructions cannot dispatch another model request");
    }
  });

  await t.test("missing frozen source bindings hide both history DTOs while harmless title edits stay visible", async () => {
    const f = await fixture(), data = await received(f);
    await replans.completeGenerationPreview(data.claim.lease);
    const job = await readJob(f);
    await db.update(s.researchSources).set({ title: "Updated catalog title" }).where(eq(s.researchSources.id, f.sourceId));
    assert.equal(await store.generatedReplanVisible(db, job.outputReplanId!), true);
    await db.delete(s.agentRunResearchSources).where(eq(s.agentRunResearchSources.runId, f.runId));
    assert.equal(await store.generatedReplanVisible(db, job.outputReplanId!), false);
    const generations = await api.replanGenerations({ id: f.publicId });
    assert.equal(generations.items[0].feedback, null); assert.equal(generations.items[0].result, null);
    assert.equal((await api.replans({ id: f.publicId })).items[0].constraint, "");
  });

  await t.test("create audit failure and receipt checkpoint failure roll back all writes, preserving dispatch uncertainty", async () => {
    const f = await fixture();
    failQuery = /^insert into `?audit_logs`?/i;
    await assert.rejects(store.createOrReuseGeneration(f.input, actorId, audit()));
    failQuery = null;
    assert.equal(await readJob(f), undefined); assert.equal((await readRun(f)).version, 5);
    const claim = await begun(f), loaded = await store.loadGenerationInput(claim.lease), armed = await store.armGenerationCall(claim.lease, prepared());
    failQuery = /^update `?research_replan_generation_jobs`?/i;
    await assert.rejects(store.recordGenerationReceipt({ armed, usage: receipt, latencyMs: 25,
      compilation: compiler.compileReworkProposal(proposal, loaded.frozen) }));
    failQuery = null;
    assert.equal((await readJob(f)).dispatchState, "armed"); assert.equal((await budgets.getResearchNodeBudgetUsage(f.runId)).unknownCalls, 1);
    await expire(f); await store.claimNextGeneration("after-receipt-failure", 60000);
    assert.equal((await readJob(f)).status, "failed");
  });

  await t.test("trusted late receipt after lease expiry can account but cannot publish or restart", async () => {
    const f = await fixture(), claim = await begun(f), loaded = await store.loadGenerationInput(claim.lease), armed = await store.armGenerationCall(claim.lease, prepared());
    await expire(f);
    assert.equal(await store.recordGenerationReceipt({ armed, usage: receipt, latencyMs: 25,
      compilation: compiler.compileReworkProposal(proposal, loaded.frozen) }), "lease_lost");
    assert.equal((await readJob(f)).status, "failed"); assert.equal((await readJob(f)).compiledResult, null);
    assert.equal((await budgets.getResearchNodeBudgetUsage(f.runId)).unknownCalls, 0);
    assert.equal(await store.claimNextGeneration("late-receipt-worker", 60000), null);
  });

  await t.test("run token, cost and time limits are checked atomically before arming without charging node quotas", async () => {
    for (const limits of [{ maxTokens: 150 }, { maxCostMicros: 50 }, { maxWallTimeMs: 500 }]) {
      const f = await fixture();
      await db.update(s.agentRuns).set({ state: { ...runStore.initialAgentState([]), researchExecution: {
        ...f.execution, limits: { ...f.execution.limits, ...limits } } } }).where(eq(s.agentRuns.id, f.runId));
      const claim = await begun(f);
      await assert.rejects(store.armGenerationCall(claim.lease, prepared()), (error: unknown) => error instanceof budgets.ResearchNodeBudgetError && error.category === "budget_exceeded");
      assert.equal((await readJob(f)).dispatchState, "unarmed"); assert.equal((await budgets.getResearchNodeBudgetUsage(f.runId)).inputTokens, 0);
      await store.failGeneration({ lease: claim.lease, category: "budget_exceeded" });
    }
  });

  await t.test("over-reservation manual accounting is retained and damaged v2 linkage blocks every later path", async () => {
    const f = await fixture(), claim = await begun(f), armed = await store.armGenerationCall(claim.lease, prepared());
    await store.failGeneration({ lease: claim.lease, category: "timeout" });
    await db.update(s.agentRunSteps).set({ startedAt: new Date(Date.now() - 10000) }).where(eq(s.agentRunSteps.id, armed.stepId));
    await api.reconcileModelCall({ id: f.publicId, callId: armed.stepId, expectedRunVersion: 6, requestKey: randomUUID(), decision: "receipt",
      reference: "Synthetic overage receipt", confirmReviewed: true, usage: { ...receipt, costMicros: 1000 } });
    assert.equal((await budgets.getResearchNodeBudgetUsage(f.runId)).costMicros, 1000);
    await assert.rejects(store.createOrReuseGeneration({ ...f.input, expectedRunVersion: 7, requestKey: randomUUID() }, actorId, audit()), conflicts);
    await assert.rejects(db.transaction((tx) => reconciliation.assertResearchCallsReconciled(tx, f.runId, "draft")), conflicts);
    const [row] = await db.select().from(s.agentRunSteps).where(eq(s.agentRunSteps.id, armed.stepId));
    await db.update(s.agentRunSteps).set({ args: { ...(row!.args as object), inputHash: hash("corrupt-link") } }).where(eq(s.agentRunSteps.id, armed.stepId));
    await assert.rejects(budgets.getResearchNodeBudgetUsage(f.runId));
    await assert.rejects(api.modelCalls({ id: f.publicId, afterId: armed.stepId }), conflicts);
    await assert.rejects(db.transaction((tx) => reconciliation.assertResearchCallsReconciled(tx, f.runId)), conflicts);
  });

  await t.test("frozen run, manuscript, node, permission and model mode boundaries are enforced", async () => {
    for (const change of ["running", "review", "member", "manuscript", "mode"] as const) {
      const f = await fixture();
      if (change === "running") await db.update(s.agentRuns).set({ status: "running" }).where(eq(s.agentRuns.id, f.runId));
      if (change === "review") await db.update(s.researchPlanNodeRuns).set({ status: "ready" }).where(eq(s.researchPlanNodeRuns.id, f.nodes[2].id));
      if (change === "member") await db.update(s.projectMembers).set({ role: "reviewer" }).where(eq(s.projectMembers.projectId, f.projectId));
      if (change === "manuscript") await db.update(s.researchManuscripts).set({ archivedAt: new Date() }).where(eq(s.researchManuscripts.id, f.manuscriptId));
      if (change === "mode") await db.update(s.agentRuns).set({ state: { ...runStore.initialAgentState([]), researchExecution: {
        ...f.execution, mode: "deterministic", config: { ...f.execution.config, mode: "deterministic" } } } }).where(eq(s.agentRuns.id, f.runId));
      await assert.rejects(store.createOrReuseGeneration(f.input, actorId, audit()));
      assert.equal(await readJob(f), undefined); assert.equal((await readRun(f)).version, 5);
    }
  });

  await t.test("API agentRuns.generateReplan / agentRuns.replanGenerations / agentRuns.cancelReplanGeneration enforce ACL and cancellation", async () => {
    const f = await fixture();
    for (const id of [null, outsiderId]) {
      await assert.rejects(caller(id).agentRuns.generateReplan(f.input), conflicts);
      await assert.rejects(caller(id).agentRuns.replanGenerations({ id: f.publicId }), conflicts);
    }
    const entered = gate(), release = gate();
    respond = async () => {
      entered.release(); await bounded(release.promise);
      return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(proposal) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 } });
    };
    try {
      const created = await api.generateReplan(f.input); assert.equal(created.idempotent, false);
      await bounded(entered.promise);
      const listed = await api.replanGenerations({ id: f.publicId }); assert.equal(listed.items.length, 1);
      const job = listed.items[0]; assert.equal(job.status, "running");
      const input = { id: f.publicId, generationId: job.id, expectedRunVersion: 6, expectedGenerationVersion: job.version, requestKey: randomUUID() };
      await assert.rejects(caller(outsiderId).agentRuns.cancelReplanGeneration(input), conflicts);
      const cancelled = await api.cancelReplanGeneration(input); assert.equal(cancelled.job.status, "cancelled");
      assert.equal((await api.cancelReplanGeneration(input)).idempotent, true);
      release.release(); await bounded(worker.kickReplanGeneration());
      const final = await api.replanGenerations({ id: f.publicId }); assert.equal(final.items[0].result, null); assert.equal(final.items[0].accounting, "unknown");
      assert.equal((await readRun(f)).status, "paused");
    } finally { release.release(); await bounded(worker.kickReplanGeneration()); respond = null; }
  });
});
