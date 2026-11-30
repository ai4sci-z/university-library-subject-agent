import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const hash = (value: string = randomUUID()) => createHash("sha256").update(value).digest("hex");
const receipt = { inputTokens: 30, outputTokens: 20, reasoningTokens: 5, costMicros: 40 };

test("research model reconciliation uses real MySQL transactions and API authorization", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const external = t.mock.method(globalThis, "fetch", async () => { throw new Error("External calls forbidden in reconciliation tests"); });
  const [{ appRouter }, { db, pool }, s, { and, eq, inArray, desc }, budget, plans, users] = await Promise.all([
    import("../src/api/root.ts"), import("../src/db/client.ts"), import("../src/db/schema.ts"),
    import("drizzle-orm"), import("../src/lib/research-node-budget-store.ts"),
    import("../src/lib/research-plan-contract.ts"), import("./fixtures/research-test-users.ts")
  ]);
  const actors = { owner: 989_781, editor: 989_782, collaborator: 989_783, outsider: 989_784, admin: 989_785 };
  const userIds = Object.values(actors);
  const projectIds: number[] = [];
  const runIds: number[] = [];
  const caller = (id: number | null) => appRouter.createCaller({
    user: id === null ? null : { id, name: "Synthetic reconciliation actor", role: id === actors.admin ? "admin" : "user" },
    authMethod: id === null ? null : "local", requestId: randomUUID(), clientAddressHash: "reconciliation-fixture"
  });
  const api = caller(actors.owner).agentRuns;
  type ReconcileInput = Parameters<typeof api.reconcileModelCall>[0];
  type ReserveInput = Parameters<typeof budget.reserveResearchNodeCall>[0];

  // Intercept only to observe locking and inject a real SQL error on the active transaction connection.
  let failInsert: "audit_logs" | "agent_run_events" | undefined;
  let injectedFailures = 0;
  let trace: string[] | undefined;
  const intercept = (query: (...args: any[]) => Promise<any>) => async (options: any, values: any) => {
    const sql = typeof options === "string" ? options : options.sql;
    trace?.push(sql);
    if (failInsert && new RegExp(`^insert into \\x60?${failInsert}\\x60?`, "i").test(sql)) {
      injectedFailures += 1;
      return query("select reconciliation_injected_missing_column from agent_runs limit 1");
    }
    return query(options, values);
  };
  t.mock.method(pool, "query", intercept(pool.query.bind(pool)));
  const acquire = pool.getConnection.bind(pool);
  const wrapped = new WeakSet<object>();
  t.mock.method(pool, "getConnection", async () => {
    const connection = await acquire();
    if (!wrapped.has(connection)) {
      wrapped.add(connection);
      t.mock.method(connection, "query", intercept(connection.query.bind(connection)));
    }
    return connection;
  });

  t.after(async () => {
    failInsert = undefined;
    trace = undefined;
    try {
      if (runIds.length) {
        await db.delete(s.agentRunCommands).where(inArray(s.agentRunCommands.runId, runIds));
        await db.delete(s.agentRunEvents).where(inArray(s.agentRunEvents.runId, runIds));
        await db.delete(s.agentRunSteps).where(inArray(s.agentRunSteps.runId, runIds));
        await db.delete(s.researchPlanNodeRuns).where(inArray(s.researchPlanNodeRuns.runId, runIds));
        await db.delete(s.agentRunResearchSources).where(inArray(s.agentRunResearchSources.runId, runIds));
        await db.delete(s.agentRunResearchBindings).where(inArray(s.agentRunResearchBindings.runId, runIds));
        await db.delete(s.agentRuns).where(inArray(s.agentRuns.id, runIds));
      }
      for (const projectId of projectIds) {
        await db.update(s.researchPlans).set({ currentVersionId: null }).where(eq(s.researchPlans.projectId, projectId));
        const versions = await db.select().from(s.researchPlanVersions)
          .where(eq(s.researchPlanVersions.projectId, projectId)).orderBy(desc(s.researchPlanVersions.versionNo));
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
      const residual = await db.select({ id: s.agentRuns.id }).from(s.agentRuns).where(inArray(s.agentRuns.userId, userIds));
      assert.equal(residual.length, 0);
      t.diagnostic("Synthetic fixtures removed; migrated MySQL on 3307 remains running for browser acceptance");
    } finally {
      await pool.end();
    }
    assert.equal(external.mock.callCount(), 0, "reconciliation must never call a model or public HTTP endpoint");
  });
  await users.seedResearchTestUsers(userIds.map((id) => ({ id })));
  await db.update(s.users).set({ role: "admin" }).where(eq(s.users.id, actors.admin));

  async function fixture(options: {
    actorId?: number; status?: "paused" | "failed" | "cancelled"; calls?: number;
    nodeTokens?: number; nodeWallMs?: number; timeoutMs?: number;
    limits?: Partial<{ maxTokens: number; maxCostMicros: number; maxWallTimeMs: number }>;
  } = {}) {
    const actorId = options.actorId ?? actors.owner;
    const projectId = Number((await db.insert(s.researchProjects).values({ ownerId: actors.owner, title: "Reconciliation fixture" }))[0].insertId);
    projectIds.push(projectId);
    await db.insert(s.projectMembers).values([
      { projectId, userId: actors.owner, role: "owner" },
      { projectId, userId: actors.editor, role: "editor" },
      { projectId, userId: actors.collaborator, role: "editor" }
    ]);
    const manuscriptId = Number((await db.insert(s.researchManuscripts).values({
      projectId, title: "Reconciliation manuscript", createdBy: actorId
    }))[0].insertId);
    const inputRevisionId = Number((await db.insert(s.manuscriptRevisions).values({
      projectId, manuscriptId, revisionNo: 1, contentHash: hash(), idempotencyKey: randomUUID(), createdBy: actorId
    }))[0].insertId);
    const nodeTokens = options.nodeTokens ?? 500;
    const nodeWallMs = options.nodeWallMs ?? 5_000;
    const plan = plans.validateResearchPlan({
      schemaVersion: 1, objective: "Reconcile synthetic unknown model calls", constraints: [], sourceRequirements: [],
      deliverables: [{ key: "text", title: "Text", kind: "chat_text", description: "Synthetic output" }],
      budget: { maxTokens: nodeTokens * 2, maxCostMicros: 10_000, maxWallTimeMs: nodeWallMs * 2, maxToolCalls: 2, maxConcurrency: 2 },
      successCriteria: ["Preserve accounting"],
      nodes: ["analyze", "draft"].map((key) => ({
        key, title: key, kind: key, instructions: "Synthetic fixture", dependsOn: [], sourceRequirements: [],
        budget: { maxTokens: nodeTokens, maxWallTimeMs: nodeWallMs, maxToolCalls: 1 }
      }))
    });
    const planId = Number((await db.insert(s.researchPlans).values({
      publicId: randomUUID(), projectId, manuscriptId, inputRevisionId, title: "Reconciliation plan", objective: plan.plan.objective,
      constraints: [], requestedDeliverable: {}, requestKey: randomUUID(), requestHash: hash(), createdBy: actorId
    }))[0].insertId);
    const versionValues = { projectId, planId, status: "approved" as const, modelAlias: "fixture",
      modelMode: "user" as const, promptVersion: "fixture-v1", schemaContractVersion: "research-plan-v1", createdBy: actorId };
    const planVersionId = Number((await db.insert(s.researchPlanVersions).values({
      ...versionValues, publicId: randomUUID(), versionNo: 1, contentHash: plan.contentHash,
      planJson: plan.plan, topologicalOrder: plan.topologicalOrder, requestKey: randomUUID(), requestHash: hash()
    }))[0].insertId);
    await db.update(s.researchPlans).set({ currentVersionId: planVersionId }).where(eq(s.researchPlans.id, planId));
    const owner = `fixture-${randomUUID()}`;
    const limits = { maxTokens: nodeTokens * 2, maxCostMicros: 10_000, maxWallTimeMs: nodeWallMs * 2, ...options.limits };
    const publicId = randomUUID();
    const runId = Number((await db.insert(s.agentRuns).values({
      publicId, userId: actorId, sessionId: randomUUID(), requestKey: randomUUID(), goal: "Synthetic reconciliation",
      status: "running", version: 7, leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + 600_000),
      state: { schemaVersion: 1, researchExecution: { mode: "model", config: { modelAlias: "fixture" }, limits } }
    }))[0].insertId);
    runIds.push(runId);
    await db.insert(s.agentRunResearchBindings).values({
      runId, projectId, manuscriptId, inputRevisionId, planId, planVersionId, planContentHash: plan.contentHash
    });
    const inputs: ReserveInput[] = [];
    for (const [ordinal, spec] of plan.plan.nodes.entries()) {
      const executionInputHash = hash();
      const nodeRunId = Number((await db.insert(s.researchPlanNodeRuns).values({
        publicId: randomUUID(), projectId, runId, planId, planVersionId, nodeKey: spec.key, ordinal, kind: spec.kind,
        status: "running", version: 1, attempt: 1, dependencyKeys: [], nodeSpecHash: plans.researchPlanNodeSpecHash(spec),
        executionInputHash, maxTokens: nodeTokens, maxWallTimeMs: nodeWallMs, maxToolCalls: 1
      }))[0].insertId);
      inputs.push({ projectId, runId, planVersionId, nodeRunId, nodeVersion: 1, executionInputHash, owner,
        modelAlias: "fixture-model", promptVersion: "fixture-v1", requestHash: hash(),
        reserved: { inputTokens: 60, outputTokens: 40, costMicros: 100 }, limits, nodeMaxTokens: nodeTokens, timeoutMs: options.timeoutMs ?? 1_000 });
    }
    const calls: { stepId: number; input: ReserveInput }[] = [];
    const count = options.calls ?? 2;
    for (let i = 0; i < count; i += 1) {
      const input = { ...inputs[i % 2], nodeVersion: Math.floor(i / 2) + 1, requestHash: hash() };
      await db.update(s.researchPlanNodeRuns).set({ version: input.nodeVersion }).where(eq(s.researchPlanNodeRuns.id, input.nodeRunId));
      const call = await budget.reserveResearchNodeCall(input);
      calls.push({ ...call, input });
      if (i < count - 2) {
        await budget.settleResearchNodeCall({ ...call, runId, requestHash: input.requestHash, usage: receipt, latencyMs: 200 });
      } else {
        await budget.settleResearchNodeCall({ ...call, runId, requestHash: input.requestHash, errorCategory: "timeout" });
        await db.update(s.agentRunSteps).set({ status: i % 2 ? "cancelled" : "failed" })
          .where(eq(s.agentRunSteps.id, call.stepId));
      }
      await db.update(s.agentRunSteps).set({ startedAt: new Date(Date.now() - 120_000) }).where(eq(s.agentRunSteps.id, call.stepId));
    }
    await db.update(s.agentRuns).set({ status: options.status ?? "paused", leaseOwner: null, leaseExpiresAt: null })
      .where(eq(s.agentRuns.id, runId));
    await db.update(s.researchPlanNodeRuns).set({ status: "failed", completedAt: new Date() }).where(eq(s.researchPlanNodeRuns.runId, runId));
    return { actorId, projectId, manuscriptId, inputRevisionId, runId, publicId, planId, planVersionId, plan, versionValues, inputs, calls };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function run(f: Fixture) {
    const [row] = await db.select().from(s.agentRuns).where(eq(s.agentRuns.id, f.runId));
    assert.ok(row);
    return row;
  }
  async function step(id: number) {
    const [row] = await db.select().from(s.agentRunSteps).where(eq(s.agentRunSteps.id, id));
    assert.ok(row);
    return row;
  }
  const request = (f: Fixture, overrides: Partial<ReconcileInput> = {}): ReconcileInput => ({
    id: f.publicId, callId: f.calls[0].stepId, expectedRunVersion: 7, requestKey: randomUUID(),
    decision: "receipt", reference: `SYNTHETIC_PRIVATE_REFERENCE_${randomUUID()}`, confirmReviewed: true, usage: receipt, ...overrides
  });
  const expectCode = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });
  const budgetError = (category: string) => (error: unknown) => error instanceof budget.ResearchNodeBudgetError && error.category === category;
  async function footprint(f: Fixture) {
    const [row, steps, nodes, bindings, commands, events, audits, proposals, revisions, sections] = await Promise.all([
      run(f), db.select().from(s.agentRunSteps).where(eq(s.agentRunSteps.runId, f.runId)).orderBy(s.agentRunSteps.id),
      db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, f.runId)).orderBy(s.researchPlanNodeRuns.id),
      db.select().from(s.agentRunResearchBindings).where(eq(s.agentRunResearchBindings.runId, f.runId)),
      db.select().from(s.agentRunCommands).where(eq(s.agentRunCommands.runId, f.runId)).orderBy(s.agentRunCommands.id),
      db.select().from(s.agentRunEvents).where(eq(s.agentRunEvents.runId, f.runId)).orderBy(s.agentRunEvents.id),
      db.select().from(s.auditLogs).where(inArray(s.auditLogs.actorId, userIds)).orderBy(s.auditLogs.id),
      db.select().from(s.manuscriptProposals).where(eq(s.manuscriptProposals.projectId, f.projectId)),
      db.select().from(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.projectId, f.projectId)),
      db.select().from(s.manuscriptSections).where(eq(s.manuscriptSections.projectId, f.projectId))
    ]);
    return { row, steps, nodes, bindings, commands, events, audits, proposals, revisions, sections };
  }
  async function denied(f: Fixture, operation: () => Promise<unknown>, code: string) {
    const before = await footprint(f);
    await expectCode(operation(), code);
    assert.deepEqual(await footprint(f), before, `${code} must have no database side effects`);
  }
  async function restart(f: Fixture, index = 0) {
    const input = { ...f.calls[index].input, nodeVersion: f.calls[index].input.nodeVersion + 1, requestHash: hash() };
    await db.update(s.agentRuns).set({ status: "running", leaseOwner: input.owner, leaseExpiresAt: new Date(Date.now() + 600_000) })
      .where(eq(s.agentRuns.id, f.runId));
    await db.update(s.researchPlanNodeRuns).set({ status: "running", version: input.nodeVersion })
      .where(eq(s.researchPlanNodeRuns.id, input.nodeRunId));
    return input;
  }

  await t.test("modelCalls paginates real calls, omits internals and validates cursor limits", async () => {
    const f = await fixture({ calls: 22, nodeTokens: 10_000, nodeWallMs: 100_000 });
    await db.insert(s.agentRunSteps).values({ runId: f.runId, ordinal: 23, kind: "tool", status: "completed", startedAt: new Date() });
    const before = await footprint(f);
    const first = await caller(actors.owner).agentRuns.modelCalls({ id: f.publicId });
    assert.equal(first.items.length, 20);
    assert.equal(first.runVersion, 7);
    assert.equal(first.nextCursor, first.items.at(-1)!.id);
    assert.deepEqual(first.items.map((item) => item.id), f.calls.slice(0, 20).map((call) => call.stepId));
    const last = await api.modelCalls({ id: f.publicId, afterId: first.nextCursor!, limit: 50 });
    assert.deepEqual(last.items.map((item) => item.id), f.calls.slice(20).map((call) => call.stepId));
    assert.ok(last.nextCursor == null);
    for (const item of [...first.items, ...last.items]) {
      assert.deepEqual(Object.keys(item).sort(), ["id", "nodeKey", "modelAlias", "status", "accounting", "startedAt", "reserved", "usage", "reconciliation", "canReconcile", "purpose", "generationId"].sort());
      assert.equal(item.purpose, "node");
      assert.equal(item.generationId, null);
      assert.equal(item.modelAlias, "fixture-model");
      assert.equal(item.reconciliation, null);
      assert.deepEqual(item.reserved, { inputTokens: 60, outputTokens: 40, costMicros: 100 });
      assert.equal(item.canReconcile, item.accounting === "unknown");
      assert.deepEqual(item.usage, item.accounting === "verified" ? receipt : null);
      assert.ok(Number.isFinite(new Date(item.startedAt).getTime()));
    }
    for (const input of [{ id: f.publicId, limit: 51 }, { id: f.publicId, afterId: -1 }, { id: "bad-id" }]) {
      await expectCode(api.modelCalls(input), "BAD_REQUEST");
    }
    await expectCode(api.reconcileModelCall(request(f)), "CONFLICT");
    assert.deepEqual(await footprint(f), before);
  });

  await t.test("anonymous, cross-run, nonmember, collaborator and admin access is denied without writes", async () => {
    const f = await fixture({ actorId: actors.editor });
    const own = caller(actors.editor).agentRuns;
    const other = await fixture({ actorId: actors.editor });
    for (const [actor, code] of [[null, "UNAUTHORIZED"], [actors.owner, "NOT_FOUND"], [actors.collaborator, "NOT_FOUND"],
      [actors.outsider, "NOT_FOUND"], [actors.admin, "NOT_FOUND"]] as const) {
      await denied(f, () => caller(actor).agentRuns.modelCalls({ id: f.publicId }), code);
      await denied(f, () => caller(actor).agentRuns.reconcileModelCall(request(f)), code);
    }
    const foreignBefore = await footprint(other);
    await denied(f, () => own.reconcileModelCall(request(f, { callId: other.calls[0].stepId })), "NOT_FOUND");
    assert.deepEqual(await footprint(other), foreignBefore);
    await denied(f, () => own.reconcileModelCall(request(f, { id: randomUUID() })), "NOT_FOUND");
    await db.update(s.projectMembers).set({ role: "viewer" }).where(and(eq(s.projectMembers.projectId, f.projectId), eq(s.projectMembers.userId, actors.editor)));
    assert.ok((await own.modelCalls({ id: f.publicId })).items.every((item) => !item.canReconcile));
    await denied(f, () => own.reconcileModelCall(request(f)), "FORBIDDEN");
    await db.update(s.projectMembers).set({ role: "unknown-role" }).where(and(eq(s.projectMembers.projectId, f.projectId), eq(s.projectMembers.userId, actors.editor)));
    await denied(f, () => own.modelCalls({ id: f.publicId }), "NOT_FOUND");
    await denied(f, () => own.reconcileModelCall(request(f)), "NOT_FOUND");
    await db.delete(s.projectMembers).where(and(eq(s.projectMembers.projectId, f.projectId), eq(s.projectMembers.userId, actors.editor)));
    await denied(f, () => own.modelCalls({ id: f.publicId }), "NOT_FOUND");
    await denied(f, () => own.reconcileModelCall(request(f)), "NOT_FOUND");
  });

  await t.test("receipt reconciliation keeps failed output state, conserves wall time and hashes the reference", async () => {
    const f = await fixture();
    const input = request(f);
    const before = await footprint(f);
    trace = [];
    let result: Awaited<ReturnType<typeof api.reconcileModelCall>>;
    let statements: string[];
    try { result = await caller(actors.owner).agentRuns.reconcileModelCall(input); statements = trace; } finally { trace = undefined; }
    assert.equal(result.idempotent, false);
    assert.equal(result.run.id, f.publicId);
    assert.equal(result.run.version, 8);
    assert.equal(result.run.status, "paused");
    const locks = statements.filter((sql) => /for update/i.test(sql));
    const tables = ["research_projects", "project_members", "agent_runs", "agent_run_research_bindings", "agent_run_steps"];
    const positions = tables.map((table) => locks.findIndex((sql) => sql.includes(`from \`${table}\``)));
    assert.ok(positions.every((position, i) => position >= 0 && (i === 0 || position > positions[i - 1])), "project -> member -> run -> binding -> steps lock order");
    const after = await footprint(f);
    assert.equal(after.row.version, 8);
    assert.equal(after.row.leaseOwner, null);
    assert.equal(after.row.leaseExpiresAt, null);
    for (const key of ["nodes", "bindings", "commands", "proposals", "revisions", "sections"] as const) assert.deepEqual(after[key], before[key]);
    assert.deepEqual(after.row.state, before.row.state);
    assert.equal(after.row.answer, null);
    const reconciled = await step(input.callId);
    assert.equal(reconciled.status, "failed");
    assert.equal(reconciled.latencyMs, 1_000);
    assert.deepEqual(reconciled.args, before.steps[0].args);
    assert.equal(reconciled.startedAt.getTime(), before.steps[0].startedAt.getTime());
    const stored = reconciled.result as { schemaVersion: number; accounting: string; usage: typeof receipt;
      reconciliation: { referenceHash: string; requestKey: string; actorId: number; confirmedAt: string; decision: string } };
    assert.equal(stored.schemaVersion, 2);
    assert.equal(stored.accounting, "reconciled");
    assert.deepEqual(stored.usage, receipt);
    assert.match(stored.reconciliation.referenceHash, /^[0-9a-f]{64}$/);
    assert.equal(stored.reconciliation.requestKey, input.requestKey);
    assert.equal(stored.reconciliation.actorId, actors.owner);
    assert.equal(stored.reconciliation.decision, "receipt");
    assert.ok(Number.isFinite(Date.parse(stored.reconciliation.confirmedAt)));
    assert.equal(after.audits.length, before.audits.length + 1);
    assert.equal(after.events.length, before.events.length + 1);
    assert.equal(after.events[0].eventType, "status");
    assert.ok(!JSON.stringify(after).includes(input.reference), "reference body must not persist anywhere");
    const listing = await api.modelCalls({ id: f.publicId });
    const item = listing.items.find((value) => value.id === input.callId)!;
    assert.equal(listing.runVersion, 8);
    assert.equal(item.accounting, "reconciled");
    assert.equal(item.canReconcile, false);
    assert.deepEqual(item.usage, receipt);
    assert.deepEqual(item.reconciliation, { decision: "receipt", confirmedAt: stored.reconciliation.confirmedAt });
    assert.doesNotMatch(JSON.stringify({ listing, result, events: after.events.map((event) => event.payload) }),
      /SYNTHETIC_PRIVATE_REFERENCE_|requestHash|leaseOwner|executionInputHash|checkpoint|apiKey/);
    const usage = await budget.getResearchNodeBudgetUsage(f.runId);
    assert.equal(usage.inputTokens, 90);
    assert.equal(usage.outputTokens, 60);
    assert.equal(usage.costMicros, 140);
    assert.equal(usage.unknownCalls, 1);
    assert.equal(usage.activeWallTimeMs, 2_000);
  });

  await t.test("editor-owned cancelled run may confirm reservation without fabricating completion", async () => {
    const f = await fixture({ actorId: actors.editor, status: "cancelled" });
    const input = request(f, { callId: f.calls[1].stepId, decision: "reservation", usage: undefined });
    const own = caller(actors.editor).agentRuns;
    assert.equal((await own.reconcileModelCall(input)).run.status, "cancelled");
    const row = await step(input.callId);
    assert.equal(row.status, "cancelled");
    assert.equal(row.latencyMs, 1_000);
    assert.deepEqual((row.result as { usage: unknown }).usage, { ...f.inputs[1].reserved, reasoningTokens: 0 });
    const usage = await budget.getResearchNodeBudgetUsage(f.runId);
    assert.equal(usage.inputTokens + usage.outputTokens, 200);
    assert.equal(usage.costMicros, 200);
    assert.equal(usage.unknownCalls, 1);
    assert.equal(usage.activeWallTimeMs, 2_000);
  });

  await t.test("invalid receipt/reservation payloads and unreviewed requests are rejected atomically", async () => {
    const f = await fixture();
    const good = request(f);
    const invalid: unknown[] = [
      { ...good, usage: undefined }, { ...good, decision: "reservation" }, { ...good, confirmReviewed: false },
      { ...good, reference: "ab" }, { ...good, reference: "x".repeat(161) },
      { ...good, usage: { ...receipt, reasoningTokens: receipt.outputTokens + 1 } },
      { ...good, usage: { ...receipt, costMicros: -1 } }, { ...good, role: "owner", status: "completed" }
    ];
    const before = await footprint(f);
    for (const input of invalid) await expectCode(api.reconcileModelCall(input as ReconcileInput), "BAD_REQUEST");
    assert.deepEqual(await footprint(f), before);
  });

  await t.test("run lifecycle, both lease fields, original request window and archive fence reconciliation", async () => {
    const f = await fixture({ timeoutMs: 60_000, nodeWallMs: 90_000 });
    for (const status of ["pending", "running", "waiting", "waiting_for_user", "completed", "partial"] as const) {
      await db.update(s.agentRuns).set({ status }).where(eq(s.agentRuns.id, f.runId));
      assert.ok((await api.modelCalls({ id: f.publicId })).items.every((item) => !item.canReconcile));
      await denied(f, () => api.reconcileModelCall(request(f)), "CONFLICT");
    }
    await db.update(s.agentRuns).set({ status: "paused" }).where(eq(s.agentRuns.id, f.runId));
    for (const lease of [
      { leaseOwner: "expired-owner", leaseExpiresAt: new Date(Date.now() - 60_000) },
      { leaseOwner: "owner-only", leaseExpiresAt: null },
      { leaseOwner: null, leaseExpiresAt: new Date(Date.now() - 60_000) }
    ]) {
      await db.update(s.agentRuns).set(lease).where(eq(s.agentRuns.id, f.runId));
      await denied(f, () => api.reconcileModelCall(request(f)), "CONFLICT");
    }
    await db.update(s.agentRuns).set({ leaseOwner: null, leaseExpiresAt: null }).where(eq(s.agentRuns.id, f.runId));
    const original = await step(f.calls[0].stepId);
    await db.update(s.agentRunSteps).set({ startedAt: new Date(Date.now() - 5_000), completedAt: new Date(Date.now() - 60_000) })
      .where(eq(s.agentRunSteps.id, original.id));
    assert.equal((await api.modelCalls({ id: f.publicId })).items[0].canReconcile, false);
    await denied(f, () => api.reconcileModelCall(request(f)), "CONFLICT");
    await db.update(s.agentRunSteps).set({ startedAt: original.startedAt, completedAt: new Date(Date.now() + 60_000) })
      .where(eq(s.agentRunSteps.id, original.id));
    assert.equal((await api.modelCalls({ id: f.publicId })).items[0].canReconcile, true, "window uses original dispatch time, not completion time");
    await db.update(s.researchProjects).set({ status: "archived" }).where(eq(s.researchProjects.id, f.projectId));
    await denied(f, () => api.reconcileModelCall(request(f)), "CONFLICT");
  });

  await t.test("normalized same-key replay is idempotent; changed payload, repeated call and stale version conflict", async () => {
    const f = await fixture({ status: "failed" });
    const input = request(f, { reference: "  \uff33YNTHETIC_REFERENCE_REPLAY  " });
    await api.reconcileModelCall(input);
    const after = await footprint(f);
    const replay = await api.reconcileModelCall({ ...input, reference: "SYNTHETIC_REFERENCE_REPLAY",
      usage: { costMicros: receipt.costMicros, reasoningTokens: receipt.reasoningTokens,
        outputTokens: receipt.outputTokens, inputTokens: receipt.inputTokens } });
    assert.equal(replay.idempotent, true);
    assert.equal(replay.run.version, 8);
    assert.deepEqual(await footprint(f), after);
    for (const change of [
      { reference: "DIFFERENT_REFERENCE" }, { usage: { ...receipt, costMicros: 41 } },
      { callId: f.calls[1].stepId }, { expectedRunVersion: 8 }
    ]) await denied(f, () => api.reconcileModelCall({ ...input, ...change }), "CONFLICT");
    await denied(f, () => api.reconcileModelCall({ ...input, requestKey: randomUUID(), expectedRunVersion: 8 }), "CONFLICT");
    await denied(f, () => api.reconcileModelCall(request(f, { callId: f.calls[1].stepId })), "CONFLICT");
    await api.reconcileModelCall(request(f, { callId: f.calls[1].stepId, expectedRunVersion: 8 }));
    assert.equal((await run(f)).version, 9);
  });

  await t.test("DATETIME precision safety margin prevents reconciliation one millisecond early", async (st) => {
    const f = await fixture();
    const original = await step(f.calls[0].stepId);
    const deadline = original.startedAt.getTime() + f.calls[0].input.timeoutMs + 1_000;
    const clock = st.mock.method(Date, "now", () => deadline - 1);
    assert.equal((await api.modelCalls({ id: f.publicId })).items[0].canReconcile, false);
    await denied(f, () => api.reconcileModelCall(request(f)), "CONFLICT");
    clock.mock.mockImplementation(() => deadline);
    assert.equal((await api.modelCalls({ id: f.publicId })).items[0].canReconcile, true);
    await api.reconcileModelCall(request(f));
    assert.equal((await run(f)).version, 8);
  });

  await t.test("ACL and archive checks precede successful request replay", async () => {
    const f = await fixture({ actorId: actors.editor });
    const own = caller(actors.editor).agentRuns;
    const input = request(f);
    await own.reconcileModelCall(input);
    await db.update(s.projectMembers).set({ role: "viewer" }).where(and(eq(s.projectMembers.projectId, f.projectId), eq(s.projectMembers.userId, actors.editor)));
    await denied(f, () => own.reconcileModelCall(input), "FORBIDDEN");
    await db.delete(s.projectMembers).where(and(eq(s.projectMembers.projectId, f.projectId), eq(s.projectMembers.userId, actors.editor)));
    await denied(f, () => own.reconcileModelCall(input), "NOT_FOUND");
    await db.insert(s.projectMembers).values({ projectId: f.projectId, userId: actors.editor, role: "editor" });
    await db.update(s.researchProjects).set({ status: "archived" }).where(eq(s.researchProjects.id, f.projectId));
    await denied(f, () => own.reconcileModelCall(input), "CONFLICT");
  });

  await t.test("concurrent same-key requests commit once; two keys and two calls share the run CAS", async () => {
    const f = await fixture();
    const input = request(f);
    const before = await footprint(f);
    const replayResults = await Promise.all(Array.from({ length: 4 }, () => api.reconcileModelCall(input)));
    assert.equal(replayResults.filter((value) => !value.idempotent).length, 1);
    const after = await footprint(f);
    assert.equal(after.row.version, 8);
    assert.equal(after.audits.length, before.audits.length + 1);
    assert.equal(after.events.length, before.events.length + 1);
    for (const sameCall of [true, false]) {
      const race = await fixture();
      const baseline = await footprint(race);
      const results = await Promise.allSettled([
        api.reconcileModelCall(request(race)),
        api.reconcileModelCall(request(race, { callId: race.calls[sameCall ? 0 : 1].stepId }))
      ]);
      assert.equal(results.filter((value) => value.status === "fulfilled").length, 1);
      const failure = results.find((value) => value.status === "rejected");
      assert.ok(failure?.status === "rejected");
      assert.equal(failure.reason.code, "CONFLICT");
      const settled = await footprint(race);
      assert.equal(settled.row.version, 8);
      assert.equal(settled.audits.length, baseline.audits.length + 1);
      assert.equal(settled.events.length, baseline.events.length + 1);
      assert.equal((await budget.getResearchNodeBudgetUsage(race.runId)).unknownCalls, 1);
    }
  });

  for (const table of ["audit_logs", "agent_run_events"] as const) {
    await t.test(`${table} SQL failure rolls back the receipt, run CAS and all transactional side effects`, async () => {
      const f = await fixture();
      const input = request(f);
      const before = await footprint(f);
      const failures = injectedFailures;
      failInsert = table;
      try { await expectCode(api.reconcileModelCall(input), "INTERNAL_SERVER_ERROR"); } finally { failInsert = undefined; }
      assert.equal(injectedFailures, failures + 1, "operation reaches the real failing SQL insert once");
      assert.deepEqual(await footprint(f), before);
      const retried = await api.reconcileModelCall(input);
      assert.equal(retried.idempotent, false, "rollback leaves no replay record");
      assert.equal(retried.run.version, 8);
    });
  }

  await t.test("late settlement cannot replace either human accounting decision", async () => {
    for (const decision of ["receipt", "reservation"] as const) {
      const f = await fixture();
      const input = request(f, { decision, usage: decision === "receipt" ? receipt : undefined });
      await api.reconcileModelCall(input);
      const before = await footprint(f);
      const settleInput = { runId: f.runId, stepId: input.callId, requestHash: f.calls[0].input.requestHash };
      await assert.rejects(budget.settleResearchNodeCall({ ...settleInput, usage: receipt, latencyMs: 10 }), budgetError("conflict"));
      await budget.settleResearchNodeCall({ ...settleInput, errorCategory: "cancelled" });
      assert.deepEqual(await footprint(f), before);
    }
  });

  await t.test("any remaining unknown blocks resume and retry without commands or attempt consumption", async () => {
    const f = await fixture();
    const [target] = await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.id, f.inputs[0].nodeRunId));
    for (const version of [7, 8]) {
      if (version === 8) await api.reconcileModelCall(request(f));
      await denied(f, () => api.resume({ id: f.publicId, expectedRunVersion: version, requestKey: randomUUID() }), "CONFLICT");
      await denied(f, () => api.retryFromNode({ id: f.publicId, expectedRunVersion: version, requestKey: randomUUID(),
        nodeId: target.publicId, expectedNodeVersion: target.version }), "CONFLICT");
    }
    assert.equal((await budget.getResearchNodeBudgetUsage(f.runId, "analyze")).unknownCalls, 0);
    assert.equal((await budget.getResearchNodeBudgetUsage(f.runId, "draft")).unknownCalls, 1);
  });

  await t.test("an exact abandoned running attempt is repaired atomically and becomes manually retryable", async () => {
    const f = await fixture({ status: "failed" });
    const targetId = f.inputs[0].nodeRunId;
    await db.update(s.researchPlanNodeRuns).set({ status: "running", completedAt: null }).where(eq(s.researchPlanNodeRuns.id, targetId));
    await db.update(s.agentRunSteps).set({ status: "running", completedAt: null }).where(eq(s.agentRunSteps.id, f.calls[0].stepId));
    const before = await footprint(f);
    const input = request(f);
    failInsert = "agent_run_events";
    try { await expectCode(api.reconcileModelCall(input), "INTERNAL_SERVER_ERROR"); } finally { failInsert = undefined; }
    assert.deepEqual(await footprint(f), before, "node repair also rolls back if the transaction event fails");
    await api.reconcileModelCall(input);
    const [repaired] = await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.id, targetId));
    assert.equal(repaired.status, "failed");
    assert.equal(repaired.version, 2);
    assert.equal(repaired.attempt, before.nodes[0].attempt);
    assert.equal(repaired.maxAttempts, before.nodes[0].maxAttempts);
    assert.equal(repaired.outputContent, null);
    assert.equal(repaired.outputHash, null);
    assert.equal((await step(input.callId)).status, "failed");
    assert.equal((await run(f)).status, "failed");
    assert.equal((await footprint(f)).commands.length, 0, "reconciliation itself never schedules retry");
    await api.reconcileModelCall(request(f, { callId: f.calls[1].stepId, expectedRunVersion: 8 }));
    const beforeRetry = await budget.getResearchNodeBudgetUsage(f.runId);
    // The control store proves readiness without the API's fire-and-forget executor kick.
    const { retryOwnedResearchAgentNode } = await import("../src/lib/agent-run-store.ts");
    const manual = await retryOwnedResearchAgentNode({
      runPublicId: f.publicId, nodePublicId: repaired.publicId, userId: actors.owner,
      expectedRunVersion: 9, expectedNodeVersion: repaired.version, requestKey: randomUUID(),
      auditRecord: { actorId: actors.owner, actorRole: "user", action: "research_agent.node_retry",
        targetType: "research_plan_node_run", targetId: repaired.publicId, outcome: "success" }
    });
    assert.equal(manual.row.status, "pending");
    const [ready] = await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.id, targetId));
    assert.equal(ready.status, "ready");
    assert.equal(ready.version, 3);
    assert.equal(ready.attempt, repaired.attempt);
    assert.deepEqual(await budget.getResearchNodeBudgetUsage(f.runId), beforeRetry, "manual retry cannot reset ledger charges");
  });

  await t.test("ready, superseded and changed running attempts remain untouched by historical reconciliation", async () => {
    for (const update of [
      { status: "ready" as const, version: 2 }, { status: "superseded" as const },
      { status: "running" as const, version: 2 }, { status: "running" as const, executionInputHash: hash() }
    ]) {
      const f = await fixture();
      await db.update(s.researchPlanNodeRuns).set(update).where(eq(s.researchPlanNodeRuns.id, f.inputs[0].nodeRunId));
      const before = await footprint(f);
      await api.reconcileModelCall(request(f));
      assert.deepEqual((await footprint(f)).nodes, before.nodes);
      assert.equal((await step(f.calls[0].stepId)).status, "failed");
    }
  });

  await t.test("actual over-reservation receipts are charged and block subsequent token or cost dispatch", async () => {
    for (const usage of [
      { inputTokens: 2_000, outputTokens: 1_000, reasoningTokens: 10, costMicros: 50 },
      { ...receipt, costMicros: 20_000 },
      { ...receipt, inputTokens: 61 }, { ...receipt, outputTokens: 41 }, { ...receipt, costMicros: 101 }
    ]) {
      const f = await fixture();
      await api.reconcileModelCall(request(f, { usage }));
      const totals = await budget.getResearchNodeBudgetUsage(f.runId);
      assert.equal(totals.inputTokens, usage.inputTokens + 60);
      assert.equal(totals.outputTokens, usage.outputTokens + 40);
      assert.equal(totals.costMicros, usage.costMicros + 100);
      assert.equal(totals.unknownCalls, 1);
      assert.equal(totals.activeWallTimeMs, 2_000);
      await api.reconcileModelCall(request(f, { callId: f.calls[1].stepId, expectedRunVersion: 8 }));
      assert.equal((await budget.getResearchNodeBudgetUsage(f.runId)).unknownCalls, 0);
      const [target] = await db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.id, f.inputs[1].nodeRunId));
      await denied(f, () => api.resume({ id: f.publicId, expectedRunVersion: 9, requestKey: randomUUID() }), "CONFLICT");
      await denied(f, () => api.retryFromNode({ id: f.publicId, expectedRunVersion: 9, requestKey: randomUUID(),
        nodeId: target.publicId, expectedNodeVersion: target.version }), "CONFLICT");
      // Even a different, fully reconciled node with spare global budget cannot dispatch after an overrun.
      const next = await restart(f, 1);
      const before = await footprint(f);
      await assert.rejects(budget.reserveResearchNodeCall({ ...next, reserved: { inputTokens: 1, outputTokens: 0, costMicros: 0 } }), budgetError("budget_exceeded"));
      assert.deepEqual(await footprint(f), before);
    }
  });

  await t.test("reconciliation carries node charges across plan versions and permits only remaining budget", async () => {
    for (const decision of ["receipt", "reservation"] as const) {
      const f = await fixture();
      await api.reconcileModelCall(request(f, { decision, usage: decision === "receipt" ? receipt : undefined }));
      const nextPlan = plans.validateResearchPlan({ ...f.plan.plan, constraints: ["Second synthetic plan version"] });
      const planVersionId = Number((await db.insert(s.researchPlanVersions).values({
        ...f.versionValues, publicId: randomUUID(), versionNo: 2, parentVersionId: f.planVersionId,
        contentHash: nextPlan.contentHash, planJson: nextPlan.plan, topologicalOrder: nextPlan.topologicalOrder,
        requestKey: randomUUID(), requestHash: hash()
      }))[0].insertId);
      await db.update(s.agentRunResearchBindings).set({ planVersionId, planContentHash: nextPlan.contentHash })
        .where(eq(s.agentRunResearchBindings.runId, f.runId));
      await db.update(s.researchPlans).set({ currentVersionId: planVersionId }).where(eq(s.researchPlans.id, f.planId));
      const input = await restart(f);
      await db.update(s.researchPlanNodeRuns).set({ status: "superseded" }).where(eq(s.researchPlanNodeRuns.id, input.nodeRunId));
      const nodeRunId = Number((await db.insert(s.researchPlanNodeRuns).values({
        publicId: randomUUID(), projectId: f.projectId, runId: f.runId, planId: f.planId, planVersionId,
        nodeKey: "analyze", ordinal: 0, kind: "analyze", status: "running", version: 1, attempt: 1,
        dependencyKeys: [], nodeSpecHash: plans.researchPlanNodeSpecHash(nextPlan.plan.nodes[0]),
        executionInputHash: input.executionInputHash, maxTokens: 500, maxWallTimeMs: 5_000, maxToolCalls: 1
      }))[0].insertId);
      const next = { ...input, nodeRunId, planVersionId, nodeVersion: 1 };
      const charged = decision === "receipt" ? 50 : 100;
      await assert.rejects(budget.reserveResearchNodeCall({ ...next, reserved: { inputTokens: 501 - charged, outputTokens: 0, costMicros: 1 } }), budgetError("budget_exceeded"));
      await budget.reserveResearchNodeCall({ ...next, reserved: { inputTokens: 500 - charged, outputTokens: 0, costMicros: 1 } });
      const node = await budget.getResearchNodeBudgetUsage(f.runId, "analyze");
      assert.equal(node.inputTokens + node.outputTokens, 500);
      assert.equal(node.activeWallTimeMs, 2_000);
      assert.equal(node.unknownCalls, 1);
      const total = await budget.getResearchNodeBudgetUsage(f.runId);
      assert.equal(total.inputTokens + total.outputTokens, 600);
      assert.equal(total.activeWallTimeMs, 3_000);
      assert.equal(total.unknownCalls, 2);
    }
  });

  await t.test("reconciliation preserves reserved wall-time exhaustion even when the receipt is small", async () => {
    const f = await fixture({ nodeWallMs: 1_000 });
    await api.reconcileModelCall(request(f, { usage: { inputTokens: 1, outputTokens: 0, reasoningTokens: 0, costMicros: 0 } }));
    const next = await restart(f);
    const before = await footprint(f);
    await assert.rejects(budget.reserveResearchNodeCall({ ...next, timeoutMs: 1, reserved: { inputTokens: 1, outputTokens: 0, costMicros: 0 } }), budgetError("budget_exceeded"));
    assert.deepEqual(await footprint(f), before);
    assert.equal((await budget.getResearchNodeBudgetUsage(f.runId, "analyze")).activeWallTimeMs, 1_000);
  });
});
