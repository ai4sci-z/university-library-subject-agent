import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const hash = (text: string = randomUUID()) => createHash("sha256").update(text).digest("hex");
const required = ["root", "analyze", "review"];

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Approval test barrier timed out")), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}

test("research approval policy and execution gates use real API/MySQL", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const environment = { RESEARCH_PLANNER_MODE: "deterministic", RESEARCH_EXECUTOR_MODE: "deterministic" };
  const priorEnvironment = new Map(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  const external = t.mock.method(globalThis, "fetch", async () => { throw new Error("Approval tests forbid model and public HTTP calls"); });
  const [{ appRouter }, store, loop, { db, pool }, s, { and, eq, inArray, desc }, contract, users] = await Promise.all([
    import("../src/api/root.ts"), import("../src/lib/agent-run-store.ts"), import("../src/lib/agent-loop.ts"),
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm"),
    import("../src/lib/research-plan-contract.ts"), import("./fixtures/research-test-users.ts")
  ]);
  const actors = { owner: 989_881, editor: 989_882, viewer: 989_883, outsider: 989_884, admin: 989_885, reviewer: 989_886 };
  const userIds = Object.values(actors);
  const projectIds: number[] = [];
  const runIds: number[] = [];
  const caller = (id: number | null) => appRouter.createCaller({
    user: id === null ? null : { id, name: "Synthetic approval actor", role: id === actors.admin ? "admin" : "user" },
    authMethod: id === null ? null : "local", requestId: randomUUID(), clientAddressHash: "approval-fixture"
  });
  const owner = caller(actors.owner);
  const editor = caller(actors.editor);
  type PolicyInput = Parameters<typeof owner.researchPlans.setApprovalPolicy>[0];
  type PlanView = Awaited<ReturnType<typeof owner.researchPlans.byId>>["plan"];
  type RunView = Awaited<ReturnType<typeof owner.agentRuns.status>>["run"];

  let rejectAudit = false;
  let injectedFailures = 0;
  let trace: string[] | undefined;
  let beforeQuery: ((sql: string) => Promise<void>) | undefined;
  let afterQuery: ((sql: string) => Promise<void>) | undefined;
  const intercept = (query: (...args: any[]) => Promise<any>) => async (options: any, values: any) => {
    const sql = typeof options === "string" ? options : options.sql;
    trace?.push(sql);
    await beforeQuery?.(sql);
    if (rejectAudit && /^insert into `?audit_logs`?/i.test(sql)) {
      injectedFailures += 1;
      // Cause a real MySQL error on the same connection after the policy writes.
      return query("select approval_injected_missing_column from research_plans limit 1");
    }
    const result = await query(options, values);
    await afterQuery?.(sql);
    return result;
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
    rejectAudit = false;
    trace = undefined;
    beforeQuery = undefined;
    afterQuery = undefined;
    try {
      if (runIds.length) {
        await db.update(s.agentRunResearchBindings).set({ outputProposalId: null }).where(inArray(s.agentRunResearchBindings.runId, runIds));
        await db.delete(s.agentRunCommands).where(inArray(s.agentRunCommands.runId, runIds));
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
        const revisions = await db.select().from(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.projectId, projectId))
          .orderBy(desc(s.manuscriptRevisions.revisionNo));
        for (const revision of revisions) await db.delete(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.id, revision.id));
        await db.delete(s.researchManuscripts).where(eq(s.researchManuscripts.projectId, projectId));
        await db.delete(s.sourceSnapshots).where(eq(s.sourceSnapshots.projectId, projectId));
        await db.delete(s.researchSources).where(eq(s.researchSources.projectId, projectId));
        await db.delete(s.projectMembers).where(eq(s.projectMembers.projectId, projectId));
        await db.delete(s.researchProjects).where(eq(s.researchProjects.id, projectId));
      }
      await db.delete(s.auditLogs).where(inArray(s.auditLogs.actorId, userIds));
      await users.removeResearchTestUsers(userIds);
      assert.equal((await db.select().from(s.agentRuns).where(inArray(s.agentRuns.userId, userIds))).length, 0);
      t.diagnostic("Approval fixtures removed; 3307 migrated MySQL retained for browser acceptance");
    } finally {
      for (const [key, value] of priorEnvironment) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await pool.end();
    }
    assert.equal(external.mock.callCount(), 0, "no model or public network requests");
  });
  await users.seedResearchTestUsers(userIds.map((id) => ({ id })));
  await db.update(s.users).set({ role: "admin" }).where(eq(s.users.id, actors.admin));

  async function fixture() {
    const project = await owner.researchProjects.create({ title: `Approval fixture ${randomUUID()}` });
    projectIds.push(project.id);
    await db.insert(s.projectMembers).values([
      { projectId: project.id, userId: actors.editor, role: "editor" },
      { projectId: project.id, userId: actors.viewer, role: "viewer" },
      { projectId: project.id, userId: actors.reviewer, role: "reviewer" }
    ]);
    const manuscript = await owner.researchManuscripts.create({ projectId: project.id, title: "Synthetic frozen manuscript", firstHeading: "Baseline" });
    const initial = await owner.researchManuscripts.byId({ projectId: project.id, manuscriptId: manuscript.id });
    assert.ok(initial);
    const revision = await owner.researchManuscripts.commitRevision({
      projectId: project.id, manuscriptId: manuscript.id, manuscriptVersion: initial.version,
      baseRevisionId: initial.currentRevision.id, idempotencyKey: randomUUID(),
      sections: [{ sectionKey: "baseline", heading: "Baseline", level: 1,
        content: `SYNTHETIC_FROZEN_BASELINE ${"Reviewable local evidence. ".repeat(260)} SYNTHETIC_TAIL` }]
    });
    const sourceIds: number[] = [];
    const sourceSnapshotIds: number[] = [];
    for (let i = 0; i < 2; i += 1) {
      const sourceId = Number((await db.insert(s.researchSources).values({
        projectId: project.id, canonicalType: "manual", canonicalKey: randomUUID(), title: `Synthetic source ${i}`,
        provider: "fixture", createdBy: actors.owner
      }))[0].insertId);
      sourceIds.push(sourceId);
      sourceSnapshotIds.push(Number((await db.insert(s.sourceSnapshots).values({
        projectId: project.id, sourceId, contentHash: hash(), provider: "fixture", rawPayload: { synthetic: true },
        retrievedAt: new Date(), parserVersion: "fixture-v1"
      }))[0].insertId));
    }
    const created = await owner.researchPlans.create({
      projectId: project.id, manuscriptId: manuscript.id, manuscriptVersion: revision.version,
      inputRevisionId: revision.revisionId, requestKey: randomUUID(), title: "Synthetic approval policy",
      objective: "Synthesize frozen local evidence", constraints: ["Synthetic fixture only"], sourceRequirements: ["Frozen metadata"]
    });
    const [version] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.publicId, created.plan.currentVersion.id));
    assert.ok(version);
    const base = contract.validateResearchPlan(version.planJson).plan;
    const node = (key: string, kind: "retrieve" | "analyze" | "draft" | "review", dependsOn: string[] = []) => ({
      key, title: `Synthetic ${key} title`, kind, dependsOn, instructions: `Execute ${key} from frozen input. ${"Scope restriction. ".repeat(40)}`,
      requiresUserApproval: kind === "review", sourceRequirements: ["Frozen evidence"],
      budget: { maxTokens: 4_000, maxWallTimeMs: 30_000, maxToolCalls: 1 }
    });
    const dag = contract.validateResearchPlan({
      ...base, budget: { maxTokens: 16_000, maxCostMicros: 0, maxWallTimeMs: 120_000, maxToolCalls: 4, maxConcurrency: 2 },
      nodes: [node("root", "retrieve"), node("analyze", "analyze", ["root"]), node("draft", "draft", ["root"]),
        node("review", "review", ["analyze", "draft"])]
    });
    // Only fixture setup replaces the initial draft; production mutations use the real API below.
    await db.update(s.researchPlanVersions).set({ planJson: dag.plan, contentHash: dag.contentHash, topologicalOrder: dag.topologicalOrder,
      modelAlias: "synthetic-origin-model", modelMode: "thinking_json", promptVersion: "synthetic-origin-v1" })
      .where(eq(s.researchPlanVersions.id, version.id));
    const current = await owner.researchPlans.byId({ projectId: project.id, planId: created.plan.id });
    return { projectId: project.id, manuscriptId: manuscript.id, revisionId: revision.revisionId, sourceIds, sourceSnapshotIds,
      planId: version.planId, view: current.plan, dag };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const policy = (f: Fixture, view = f.view, keys = required): PolicyInput => ({
    projectId: f.projectId, planId: view.id, expectedPlanVersion: view.version,
    parentVersionId: view.currentVersion.id, parentContentHash: view.currentVersion.contentHash,
    requestKey: randomUUID(), requiredNodeKeys: [...keys]
  });
  const expectCode = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });
  async function footprint(f: Fixture) {
    const [plan, versions, manuscripts, revisions, sections, audits] = await Promise.all([
      db.select().from(s.researchPlans).where(eq(s.researchPlans.id, f.planId)),
      db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.planId, f.planId)).orderBy(s.researchPlanVersions.versionNo),
      db.select().from(s.researchManuscripts).where(eq(s.researchManuscripts.projectId, f.projectId)),
      db.select().from(s.manuscriptRevisions).where(eq(s.manuscriptRevisions.projectId, f.projectId)).orderBy(s.manuscriptRevisions.id),
      db.select().from(s.manuscriptSections).where(eq(s.manuscriptSections.projectId, f.projectId)).orderBy(s.manuscriptSections.id),
      db.select().from(s.auditLogs).where(inArray(s.auditLogs.actorId, userIds)).orderBy(s.auditLogs.id)
    ]);
    return { plan, versions, manuscripts, revisions, sections, audits };
  }
  async function denied(f: Fixture, operation: () => Promise<unknown>, code: string) {
    const before = await footprint(f);
    await expectCode(operation(), code);
    assert.deepEqual(await footprint(f), before, `${code} must leave policy, content and audits untouched`);
  }
  const approvePlan = (f: Fixture, view: PlanView) => owner.researchPlans.decide({
    projectId: f.projectId, planId: view.id, planVersionId: view.currentVersion.id,
    contentHash: view.currentVersion.contentHash, decision: "approve", decisionKey: randomUUID()
  });
  const audit = (action: string, targetId: string) => ({
    actorId: actors.owner, actorRole: "user", action, targetType: "agent_run", targetId, outcome: "success"
  });
  const viewRun = async (id: string) => (await owner.agentRuns.status({ id })).run;
  const nodeRows = (runId: number) => db.select().from(s.researchPlanNodeRuns).where(eq(s.researchPlanNodeRuns.runId, runId))
    .orderBy(s.researchPlanNodeRuns.ordinal);
  async function executionFootprint(runId: number) {
    return {
      run: await store.findAgentRunById(runId), nodes: await nodeRows(runId),
      commands: await db.select().from(s.agentRunCommands).where(eq(s.agentRunCommands.runId, runId)).orderBy(s.agentRunCommands.id),
      steps: await db.select().from(s.agentRunSteps).where(eq(s.agentRunSteps.runId, runId)).orderBy(s.agentRunSteps.id),
      events: await db.select().from(s.agentRunEvents).where(eq(s.agentRunEvents.runId, runId)).orderBy(s.agentRunEvents.id)
    };
  }
  async function boundRun() {
    const f = await fixture();
    const changed = await owner.researchPlans.setApprovalPolicy(policy(f));
    await approvePlan(f, changed.plan);
    const [version] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.publicId, changed.plan.currentVersion.id));
    const started = await store.startAgentRun({
      userId: actors.owner, requestKey: randomUUID(), sessionId: randomUUID(), goal: changed.plan.objective, plannedTools: [],
      researchContext: { projectId: f.projectId, manuscriptId: f.manuscriptId, inputRevisionId: f.revisionId,
        sourceSnapshotIds: f.sourceSnapshotIds, approvedPlan: { planId: f.planId, planVersionId: version.id, contentHash: version.contentHash } }
    });
    runIds.push(started.row.id);
    return { ...f, row: started.row };
  }
  const waiting = (view: RunView, key: string) => {
    assert.equal(view.status, "waiting_for_user");
    const node = view.planNodes.find((item) => item.key === key);
    assert.ok(node?.approvalContext, `${key} must expose a reviewable approval context`);
    assert.equal(node.status, "waiting_for_user");
    assert.equal(node.attempt, 0);
    assert.equal(node.outputHash, null);
    assert.match(node.approvalContext.approvalHash, /^[0-9a-f]{64}$/);
    return node as typeof node & { approvalContext: NonNullable<typeof node.approvalContext> };
  };
  const nodeDecision = (view: RunView, key: string, decision: "approve" | "reject" = "approve") => {
    const node = waiting(view, key);
    return { runPublicId: view.id, nodePublicId: node.id, userId: actors.owner, decision, requestKey: randomUUID(),
      expectedRunVersion: view.version, expectedNodeVersion: node.version, approvalHash: node.approvalContext.approvalHash,
      reason: decision === "reject" ? "Synthetic review rejected" : undefined,
      auditRecord: audit(`research_agent.node_${decision}`, node.id) };
  };

  await t.test("policy creates an immutable draft changing only approval flags and preserving provenance and lineage", async () => {
    const f = await fixture();
    const caller = owner;
    const before = await footprint(f);
    trace = [];
    let statements: string[];
    let result: Awaited<ReturnType<typeof owner.researchPlans.setApprovalPolicy>>;
    try { result = await caller.researchPlans.setApprovalPolicy(policy(f)); statements = trace; } finally { trace = undefined; }
    assert.equal(result.created, true);
    assert.equal(result.plan.version, f.view.version + 1);
    assert.equal(result.plan.currentVersion.status, "draft");
    const next = contract.validateResearchPlan(result.plan.currentVersion.plan);
    assert.deepEqual(next.plan, { ...f.dag.plan, nodes: f.dag.plan.nodes.map((node) => ({ ...node, requiresUserApproval: required.includes(node.key) })) });
    assert.deepEqual(result.plan.currentVersion.topologicalOrder, f.dag.topologicalOrder);
    assert.equal(result.plan.currentVersion.contentHash, next.contentHash);
    assert.notEqual(next.contentHash, f.view.currentVersion.contentHash);
    const after = await footprint(f);
    assert.equal(after.versions.length, 2);
    assert.deepEqual(after.versions[0], before.versions[0], "old draft is immutable including its status and timestamps");
    const version = after.versions[1];
    assert.equal(version.parentVersionId, before.versions[0].id);
    assert.equal(version.planId, f.planId);
    assert.equal(version.projectId, f.projectId);
    assert.equal(version.modelAlias, before.versions[0].modelAlias);
    assert.equal(version.promptVersion, before.versions[0].promptVersion);
    assert.equal(version.schemaContractVersion, before.versions[0].schemaContractVersion);
    assert.equal(version.modelMode, "user");
    assert.deepEqual({ ...after.plan[0], currentVersionId: before.plan[0].currentVersionId,
      version: before.plan[0].version, updatedAt: before.plan[0].updatedAt }, before.plan[0]);
    for (const key of ["manuscripts", "revisions", "sections"] as const) assert.deepEqual(after[key], before[key]);
    assert.equal(after.audits.length, before.audits.length + 1);
    const locks = statements.filter((sql) => /for update/i.test(sql));
    const positions = ["research_projects", "project_members", "research_plans", "research_plan_versions"]
      .map((table) => locks.findIndex((sql) => sql.includes(`from \`${table}\``)));
    assert.ok(positions.every((position, i) => position >= 0 && (i === 0 || position > positions[i - 1])), "project -> member -> plan -> version locks");
    const nextPolicy = await owner.researchPlans.setApprovalPolicy(policy(f, result.plan, ["review"]));
    assert.deepEqual(contract.validateResearchPlan(nextPolicy.plan.currentVersion.plan).plan, f.dag.plan, "optional gates can be removed");
    const unchanged = await owner.researchPlans.setApprovalPolicy(policy(f, nextPolicy.plan, ["review"]));
    assert.equal(unchanged.created, true, "API permits an explicit unchanged policy to create another draft");
    assert.equal(unchanged.plan.currentVersion.contentHash, nextPolicy.plan.currentVersion.contentHash);
  });

  await t.test("canonical keys replay once; changed payload and same-key cross-actor requests conflict", async () => {
    const f = await fixture();
    const input = policy(f);
    const first = await editor.researchPlans.setApprovalPolicy(input);
    const before = await footprint(f);
    const replay = await editor.researchPlans.setApprovalPolicy({ ...input, requiredNodeKeys: [...required].reverse() });
    assert.equal(replay.created, false);
    assert.equal(replay.plan.currentVersion.id, first.plan.currentVersion.id);
    assert.deepEqual(await footprint(f), before);
    assert.equal(before.versions[1].createdBy, actors.editor);
    await denied(f, () => owner.researchPlans.setApprovalPolicy(input), "CONFLICT");
    await denied(f, () => editor.researchPlans.setApprovalPolicy({ ...input, requiredNodeKeys: ["review"] }), "CONFLICT");
    await denied(f, () => editor.researchPlans.setApprovalPolicy({ ...input, expectedPlanVersion: first.plan.version }), "CONFLICT");
  });

  await t.test("invalid keys, terminal review removal, mass assignment and stale identity are rejected without writes", async () => {
    const f = await fixture();
    for (const requiredNodeKeys of [["root", "review", "unknown"], ["review", "review"], ["root", "analyze"], []]) {
      await denied(f, () => owner.researchPlans.setApprovalPolicy({ ...policy(f), requiredNodeKeys }), "BAD_REQUEST");
    }
    await denied(f, () => owner.researchPlans.setApprovalPolicy({ ...policy(f), budget: { maxTokens: 1 }, status: "approved" } as PolicyInput), "BAD_REQUEST");
    for (const change of [{ expectedPlanVersion: f.view.version + 1 }, { parentVersionId: randomUUID() }, { parentContentHash: "0".repeat(64) }]) {
      await denied(f, () => owner.researchPlans.setApprovalPolicy({ ...policy(f), ...change }), "CONFLICT");
    }
    await owner.researchPlans.setApprovalPolicy(policy(f));
    await denied(f, () => owner.researchPlans.setApprovalPolicy(policy(f)), "CONFLICT");
  });

  await t.test("only active current drafts accept policy changes", async () => {
    const f = await fixture();
    const versionId = (await footprint(f)).versions[0].id;
    for (const status of ["approved", "rejected", "superseded", "revoked"] as const) {
      await db.update(s.researchPlanVersions).set({ status }).where(eq(s.researchPlanVersions.id, versionId));
      await denied(f, () => owner.researchPlans.setApprovalPolicy(policy(f)), "CONFLICT");
    }
    await db.update(s.researchPlanVersions).set({ status: "draft" }).where(eq(s.researchPlanVersions.id, versionId));
    await db.update(s.researchPlans).set({ status: "archived" }).where(eq(s.researchPlans.id, f.planId));
    await denied(f, () => owner.researchPlans.setApprovalPolicy(policy(f)), "CONFLICT");
  });

  await t.test("anonymous, roles and cross-project identities cannot write or replay an authorized result", async () => {
    const f = await fixture();
    const foreign = await fixture();
    for (const [actor, code] of [[null, "UNAUTHORIZED"], [actors.viewer, "FORBIDDEN"], [actors.reviewer, "FORBIDDEN"],
      [actors.outsider, "NOT_FOUND"], [actors.admin, "NOT_FOUND"]] as const) {
      await denied(f, () => caller(actor).researchPlans.setApprovalPolicy(policy(f)), code);
    }
    const foreignBefore = await footprint(foreign);
    await denied(f, () => owner.researchPlans.setApprovalPolicy({ ...policy(f), planId: foreign.view.id }), "NOT_FOUND");
    assert.deepEqual(await footprint(foreign), foreignBefore);
    const input = policy(f);
    await editor.researchPlans.setApprovalPolicy(input);
    const member = and(eq(s.projectMembers.projectId, f.projectId), eq(s.projectMembers.userId, actors.editor));
    await db.update(s.projectMembers).set({ role: "viewer" }).where(member);
    await denied(f, () => editor.researchPlans.setApprovalPolicy(input), "FORBIDDEN");
    await db.delete(s.projectMembers).where(member);
    await denied(f, () => editor.researchPlans.setApprovalPolicy(input), "NOT_FOUND");
    await db.insert(s.projectMembers).values({ projectId: f.projectId, userId: actors.editor, role: "editor" });
    await db.update(s.researchProjects).set({ status: "archived" }).where(eq(s.researchProjects.id, f.projectId));
    await denied(f, () => editor.researchPlans.setApprovalPolicy(input), "CONFLICT");
  });

  await t.test("membership and archive are rechecked under the project lock after preflight authorization", async () => {
    for (const change of ["viewer", "remove", "archive"] as const) {
      const f = await fixture();
      const reached = gate();
      const release = gate();
      beforeQuery = async (sql) => {
        if (!sql.includes("from `research_projects`") || !/for update/i.test(sql)) return;
        beforeQuery = undefined;
        reached.release();
        await bounded(release.promise);
      };
      const result = expectCode(editor.researchPlans.setApprovalPolicy(policy(f)), change === "viewer" ? "FORBIDDEN" : change === "remove" ? "NOT_FOUND" : "CONFLICT");
      try {
        await bounded(reached.promise);
        const member = and(eq(s.projectMembers.projectId, f.projectId), eq(s.projectMembers.userId, actors.editor));
        if (change === "viewer") await db.update(s.projectMembers).set({ role: "viewer" }).where(member);
        else if (change === "remove") await db.delete(s.projectMembers).where(member);
        else await db.update(s.researchProjects).set({ status: "archived" }).where(eq(s.researchProjects.id, f.projectId));
        const before = await footprint(f);
        release.release();
        await bounded(result);
        assert.deepEqual(await footprint(f), before);
      } finally { beforeQuery = undefined; release.release(); await result; }
    }
  });

  await t.test("concurrent same-key requests create one version; different keys share a single CAS winner", async () => {
    const f = await fixture();
    const input = policy(f);
    const before = await footprint(f);
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => owner.researchPlans.setApprovalPolicy({
      ...input, requiredNodeKeys: i % 2 ? [...required].reverse() : required
    })));
    assert.equal(results.filter((result) => result.created).length, 1);
    assert.equal(new Set(results.map((result) => result.plan.currentVersion.id)).size, 1);
    const after = await footprint(f);
    assert.equal(after.versions.length, before.versions.length + 1);
    assert.equal(after.audits.length, before.audits.length + 1);
    const current = results[0].plan;
    const races = await Promise.allSettled([
      owner.researchPlans.setApprovalPolicy(policy(f, current, ["review"])),
      editor.researchPlans.setApprovalPolicy(policy(f, current, ["root", "review"]))
    ]);
    assert.equal(races.filter((result) => result.status === "fulfilled").length, 1);
    const failure = races.find((result) => result.status === "rejected");
    assert.ok(failure?.status === "rejected");
    assert.equal(failure.reason.code, "CONFLICT");
    const final = await footprint(f);
    assert.equal(final.plan[0].version, current.version + 1);
    assert.equal(final.versions.length, after.versions.length + 1);
    assert.equal(final.audits.length, after.audits.length + 1);
  });

  await t.test("a stale decide already holding an outside read cannot approve the old draft after policy moves the head", async () => {
    const f = await fixture();
    const read = gate();
    const release = gate();
    afterQuery = async (sql) => {
      if (!sql.includes("from `research_plans` inner join `research_plan_versions`")) return;
      afterQuery = undefined;
      read.release();
      await bounded(release.promise);
    };
    const decision = expectCode(approvePlan(f, f.view), "CONFLICT");
    try {
      await bounded(read.promise);
      const changed = await owner.researchPlans.setApprovalPolicy(policy(f));
      const before = await footprint(f);
      release.release();
      await bounded(decision);
      assert.deepEqual(await footprint(f), before);
      assert.ok(before.versions.every((version) => version.status === "draft" && version.decisionKey === null));
      await approvePlan(f, changed.plan);
    } finally { afterQuery = undefined; release.release(); await decision; }
  });

  await t.test("audit insert failure rolls back head, new version and request key atomically", async () => {
    const f = await fixture();
    const before = await footprint(f);
    const input = policy(f);
    const failures = injectedFailures;
    rejectAudit = true;
    try { await expectCode(owner.researchPlans.setApprovalPolicy(input), "INTERNAL_SERVER_ERROR"); } finally { rejectAudit = false; }
    assert.equal(injectedFailures, failures + 1);
    assert.deepEqual(await footprint(f), before);
    assert.equal((await owner.researchPlans.setApprovalPolicy(input)).created, true);
  });

  await t.test("root, analyze and review approval gates run only after each decision and expose all bounded frozen inputs", async () => {
    const f = await boundRun();
    const visited: string[] = [];
    const execute = () => bounded(loop.executeAgentRun(f.row.id, { beforePlanNode: async (key) => { visited.push(key); } }));
    await execute();
    const rootView = await viewRun(f.row.publicId);
    const root = waiting(rootView, "root");
    assert.equal(visited.length, 0);
    assert.ok((await nodeRows(f.row.id)).every((node) => node.attempt === 0 && node.outputContent === null && node.outputHash === null));
    assert.equal((await executionFootprint(f.row.id)).steps.length, 0);
    assert.equal(rootView.answer, null);
    const context = root.approvalContext;
    assert.equal(context.nodeTitle, f.dag.plan.nodes[0].title);
    assert.equal(context.nodeKind, "retrieve");
    assert.equal(context.instruction, f.dag.plan.nodes[0].instructions.slice(0, 500));
    assert.deepEqual(context.inputs, []);
    assert.deepEqual(context.frozenInput, { revisionId: f.revisionId, sourceSnapshotCount: 2 });
    for (const field of ["upstreamTitle", "upstreamOutputHash", "approvalHash", "preview"] as const) assert.ok(field in context);
    assert.equal(context.upstreamOutputHash, null);
    const held = await executionFootprint(f.row.id);
    await execute();
    assert.deepEqual(await executionFootprint(f.row.id), held, "waiting roots cannot be claimed automatically");

    const approval = nodeDecision(rootView, "root");
    const first = await store.decideOwnedAgentNode(approval);
    assert.equal(first.idempotent, false);
    assert.equal((await store.decideOwnedAgentNode(approval)).idempotent, true);
    assert.equal(visited.length, 0, "decision persists permission without executing it");
    await execute();
    const analysisView = await viewRun(f.row.publicId);
    const analysis = waiting(analysisView, "analyze");
    assert.equal(visited.includes("analyze"), false);
    assert.equal(visited.includes("review"), false);
    assert.deepEqual(analysis.approvalContext.inputs.map((item) => item.nodeKey), ["root"]);
    assert.equal(analysisView.answer, null);
    await store.decideOwnedAgentNode(nodeDecision(analysisView, "analyze"));
    await execute();
    const reviewView = await viewRun(f.row.publicId);
    const review = waiting(reviewView, "review");
    assert.equal(visited.includes("review"), false);
    const rows = await nodeRows(f.row.id);
    assert.deepEqual(review.approvalContext.inputs.map((item) => item.nodeKey), ["analyze", "draft"]);
    for (const input of review.approvalContext.inputs) {
      const upstream = rows.find((node) => node.nodeKey === input.nodeKey)!;
      assert.equal(upstream.status, "succeeded");
      assert.equal(input.title, f.dag.plan.nodes.find((node) => node.key === input.nodeKey)!.title);
      assert.equal(input.outputHash, upstream.outputHash);
      assert.equal(input.preview, upstream.outputContent!.slice(0, 2_000));
      assert.equal(input.truncated, upstream.outputContent!.length > 2_000);
    }
    assert.equal(review.approvalContext.inputs.find((item) => item.nodeKey === "draft")!.truncated, true);
    assert.ok(review.approvalContext.inputs.reduce((sum, item) => sum + item.preview.length, 0) <= 6_000);
    assert.equal(review.approvalContext.preview, review.approvalContext.inputs.at(-1)!.preview);
    assert.deepEqual(review.approvalContext.frozenInput, context.frozenInput);
    assert.equal(reviewView.answer, null);
    assert.ok(rows.find((node) => node.nodeKey === "review")!.outputContent === null);
    assert.doesNotMatch(JSON.stringify(review.approvalContext), /SYNTHETIC_TAIL|requestHash|leaseOwner|checkpoint|apiKey/);
    await store.decideOwnedAgentNode(nodeDecision(reviewView, "review"));
    await execute();
    const completed = await viewRun(f.row.publicId);
    assert.equal(completed.status, "completed");
    assert.ok(completed.answer);
    assert.deepEqual([...visited].sort(), ["analyze", "draft", "review", "root"]);
    assert.ok(completed.planNodes.every((node) => node.attempt === 1 && node.status === "succeeded" && node.approvalContext === null));
    assert.equal(external.mock.callCount(), 0);
    assert.equal((await executionFootprint(f.row.id)).steps.filter((step) => step.kind === "research_model").length, 0);
  });

  await t.test("approval DTO uses frozen inputs and hides mismatched hashes and nodes without approval enabled", async () => {
    const f = await boundRun();
    await bounded(loop.executeAgentRun(f.row.id));
    const root = waiting(await viewRun(f.row.publicId), "root");
    const manuscript = await owner.researchManuscripts.byId({ projectId: f.projectId, manuscriptId: f.manuscriptId });
    assert.ok(manuscript);
    const newer = await owner.researchManuscripts.commitRevision({
      projectId: f.projectId, manuscriptId: f.manuscriptId, manuscriptVersion: manuscript.version,
      baseRevisionId: manuscript.currentRevision.id, idempotencyKey: randomUUID(),
      sections: [{ sectionKey: "baseline", heading: "Later baseline", content: "SYNTHETIC_NEW_HEAD_NOT_FROZEN" }]
    });
    assert.notEqual(newer.revisionId, f.revisionId);
    await db.insert(s.sourceSnapshots).values({ projectId: f.projectId, sourceId: f.sourceIds[0], contentHash: hash(),
      provider: "fixture", rawPayload: { laterSnapshot: true }, retrievedAt: new Date(), parserVersion: "fixture-v1" });
    assert.deepEqual(waiting(await viewRun(f.row.publicId), "root").approvalContext, root.approvalContext,
      "a later manuscript head and source snapshot must not alter frozen approval inputs");
    const rows = await nodeRows(f.row.id);
    const rootRow = rows.find((node) => node.nodeKey === "root")!;
    await db.update(s.researchPlanNodeRuns).set({ nodeSpecHash: hash() }).where(eq(s.researchPlanNodeRuns.id, rootRow.id));
    assert.equal((await viewRun(f.row.publicId)).planNodes.find((node) => node.key === "root")!.approvalContext, null);
    await db.update(s.researchPlanNodeRuns).set({ nodeSpecHash: rootRow.nodeSpecHash }).where(eq(s.researchPlanNodeRuns.id, rootRow.id));
    const [binding] = await db.select().from(s.agentRunResearchBindings).where(eq(s.agentRunResearchBindings.runId, f.row.id));
    const [version] = await db.select().from(s.researchPlanVersions).where(eq(s.researchPlanVersions.id, binding.planVersionId!));
    const originalPlan = contract.validateResearchPlan(version.planJson).plan;
    await db.update(s.researchPlanVersions).set({ planJson: { ...originalPlan, objective: "Synthetic corrupt version content" } })
      .where(eq(s.researchPlanVersions.id, version.id));
    assert.equal((await viewRun(f.row.publicId)).planNodes.find((node) => node.key === "root")!.approvalContext, null);
    await db.update(s.researchPlanVersions).set({ planJson: version.planJson }).where(eq(s.researchPlanVersions.id, version.id));
    const draft = rows.find((node) => node.nodeKey === "draft")!;
    await db.update(s.researchPlanNodeRuns).set({ status: "waiting_for_user", waitingReason: "node_approval", executionInputHash: hash() })
      .where(eq(s.researchPlanNodeRuns.id, draft.id));
    const beforeRead = await executionFootprint(f.row.id);
    const visible = await viewRun(f.row.publicId);
    assert.equal(visible.planNodes.find((node) => node.key === "draft")!.approvalContext, null,
      "a forged waiting state cannot expose a gate disabled in the frozen spec");
    assert.deepEqual(waiting(visible, "root").approvalContext, root.approvalContext);
    assert.deepEqual(await executionFootprint(f.row.id), beforeRead);
  });

  await t.test("pause/resume retains the approval gate and old node hashes cannot authorize a later gate", async () => {
    const f = await boundRun();
    await bounded(loop.executeAgentRun(f.row.id));
    const rootView = await viewRun(f.row.publicId);
    const root = waiting(rootView, "root");
    const paused = await store.pauseOwnedResearchAgentRun({ runPublicId: f.row.publicId, userId: actors.owner,
      expectedRunVersion: rootView.version, requestKey: randomUUID(), auditRecord: audit("research_agent.run_pause", f.row.publicId) });
    assert.equal(paused.row.status, "paused");
    assert.deepEqual((await viewRun(f.row.publicId)).planNodes.find((node) => node.key === "root")!.approvalContext, root.approvalContext);
    const resumed = await store.resumeOwnedResearchAgentRun({ runPublicId: f.row.publicId, userId: actors.owner,
      expectedRunVersion: paused.row.version, requestKey: randomUUID(), auditRecord: audit("research_agent.run_resume", f.row.publicId) });
    assert.equal(resumed.row.status, "waiting_for_user");
    const held = await executionFootprint(f.row.id);
    await bounded(loop.executeAgentRun(f.row.id));
    assert.deepEqual(await executionFootprint(f.row.id), held);
    await expectCode(store.decideOwnedAgentNode(nodeDecision(rootView, "root")), "CONFLICT");
    const resumedView = await viewRun(f.row.publicId);
    await store.decideOwnedAgentNode(nodeDecision(resumedView, "root"));
    await bounded(loop.executeAgentRun(f.row.id));
    const analysis = await viewRun(f.row.publicId);
    const target = waiting(analysis, "analyze");
    assert.notEqual(target.approvalContext.approvalHash, root.approvalContext.approvalHash);
    const before = await executionFootprint(f.row.id);
    await expectCode(owner.agentRuns.decideNode({ id: f.row.publicId, nodeId: target.id, decision: "approve", requestKey: randomUUID(),
      expectedRunVersion: analysis.version, expectedNodeVersion: target.version, approvalHash: root.approvalContext.approvalHash }), "CONFLICT");
    assert.deepEqual(await executionFootprint(f.row.id), before);

    await store.decideOwnedAgentNode(nodeDecision(analysis, "analyze"));
    const upstream = (await nodeRows(f.row.id)).find((node) => node.nodeKey === "root")!;
    const replacement = `${upstream.outputContent}\nSynthetic upstream checkpoint changed before dispatch.`;
    await db.update(s.researchPlanNodeRuns).set({ outputContent: replacement, outputHash: hash(JSON.stringify(replacement)) })
      .where(eq(s.researchPlanNodeRuns.id, upstream.id));
    await bounded(loop.executeAgentRun(f.row.id));
    const refreshed = await viewRun(f.row.publicId);
    const sameNode = waiting(refreshed, "analyze");
    assert.equal(sameNode.id, target.id);
    assert.notEqual(sameNode.approvalContext.approvalHash, target.approvalContext.approvalHash);
    const beforeLateDecision = await executionFootprint(f.row.id);
    await expectCode(owner.agentRuns.decideNode({ id: f.row.publicId, nodeId: sameNode.id, decision: "approve", requestKey: randomUUID(),
      expectedRunVersion: refreshed.version, expectedNodeVersion: sameNode.version,
      approvalHash: target.approvalContext.approvalHash }), "CONFLICT");
    assert.deepEqual(await executionFootprint(f.row.id), beforeLateDecision,
      "the same node's old approval hash cannot approve changed inputs even with fresh CAS versions");
  });

  await t.test("rejecting root via the real API prevents every node from executing", async () => {
    const f = await boundRun();
    await bounded(loop.executeAgentRun(f.row.id));
    const view = await viewRun(f.row.publicId);
    const root = waiting(view, "root");
    await owner.agentRuns.decideNode({ id: view.id, nodeId: root.id, decision: "reject", requestKey: randomUUID(),
      expectedRunVersion: view.version, expectedNodeVersion: root.version, approvalHash: root.approvalContext.approvalHash,
      reason: "Synthetic review denied" });
    const before = await executionFootprint(f.row.id);
    await bounded(loop.executeAgentRun(f.row.id));
    const after = await executionFootprint(f.row.id);
    assert.deepEqual(after, before);
    assert.equal(after.run!.status, "cancelled");
    assert.equal(after.run!.answer, null);
    assert.ok(after.nodes.every((node) => node.attempt === 0 && node.outputContent === null && node.outputHash === null));
    assert.equal(after.steps.length, 0);
    assert.equal((await viewRun(view.id)).planNodes.every((node) => node.approvalContext === null), true);
  });
});
