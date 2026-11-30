import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { validateResearchPlan } from "../src/lib/research-plan-contract.ts";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const branches = ["a", "b", "c"];
const forkKeys = ["a-retrieve", "b-retrieve", "c-retrieve"];
const branchKeys = branches.flatMap((branch) => [`${branch}-retrieve`, `${branch}-analyze`]);

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Parallel DAG barrier timed out")), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}

test("research Agent parallel DAG persistence", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL);
  const [{ appRouter }, store, loop, { db, pool }, schema, { eq, inArray }] = await Promise.all([
    import("../src/api/root.ts"), import("../src/lib/agent-run-store.ts"), import("../src/lib/agent-loop.ts"),
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const userId = 989_721;
  const marker = randomUUID();
  const projectIds: number[] = [];
  const priorPlannerMode = process.env.RESEARCH_PLANNER_MODE;
  process.env.RESEARCH_PLANNER_MODE = "deterministic";
  const caller = appRouter.createCaller({
    user: { id: userId, name: "Parallel DAG test", role: "user" }, authMethod: "local",
    requestId: `parallel-${marker}`, clientAddressHash: "agent-parallel-test"
  });

  // Same FK-safe cleanup order as research-agent-controls-security.integration.test.ts.
  t.after(async () => {
    try {
      const runs = await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns).where(eq(schema.agentRuns.userId, userId));
      const runIds = runs.map((row) => row.id);
      if (runIds.length) {
        await db.update(schema.agentRunResearchBindings).set({ outputProposalId: null }).where(inArray(schema.agentRunResearchBindings.runId, runIds));
        await db.delete(schema.agentRunCommands).where(inArray(schema.agentRunCommands.runId, runIds));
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
          const ids = plans.map((row) => row.id);
          await db.update(schema.researchPlans).set({ currentVersionId: null }).where(inArray(schema.researchPlans.id, ids));
          await db.delete(schema.researchPlanVersions).where(inArray(schema.researchPlanVersions.planId, ids));
          await db.delete(schema.researchPlans).where(inArray(schema.researchPlans.id, ids));
        }
        const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts).where(inArray(schema.researchManuscripts.projectId, projectIds));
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
      if (priorPlannerMode === undefined) delete process.env.RESEARCH_PLANNER_MODE;
      else process.env.RESEARCH_PLANNER_MODE = priorPlannerMode;
      try { await removeResearchTestUsers([userId]); } finally { await pool.end(); }
    }
  });
  await seedResearchTestUsers([{ id: userId }]);

  async function boundRun(label: string) {
    const project = await caller.researchProjects.create({ title: `${label}-${marker}` });
    projectIds.push(project.id);
    const created = await caller.researchManuscripts.create({ projectId: project.id, title: label, firstHeading: "Introduction" });
    const manuscript = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
    assert.ok(manuscript);
    const draft = await caller.researchPlans.create({
      projectId: project.id, manuscriptId: created.id, manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.currentRevision.id, requestKey: randomUUID(), title: label,
      objective: "Synthesize frozen research input and review the draft", constraints: [], sourceRequirements: []
    });
    const [version] = await db.select().from(schema.researchPlanVersions)
      .where(eq(schema.researchPlanVersions.publicId, draft.plan.currentVersion.id));
    assert.ok(version);
    const base = validateResearchPlan(version.planJson).plan;
    const node = (key: string, kind: "retrieve" | "analyze" | "draft" | "review", dependsOn: string[] = []) => ({
      key, title: key, kind, dependsOn, instructions: `Execute ${key} using frozen input`,
      requiresUserApproval: kind === "review", sourceRequirements: [],
      budget: { maxTokens: 1_000, maxWallTimeMs: 30_000, maxToolCalls: 1 }
    });
    const dag = validateResearchPlan({
      ...base, budget: { maxTokens: 8_000, maxCostMicros: 0, maxWallTimeMs: 240_000, maxToolCalls: 8, maxConcurrency: 2 },
      nodes: [
        ...branches.flatMap((branch) => [
          node(`${branch}-retrieve`, "retrieve"), node(`${branch}-analyze`, "analyze", [`${branch}-retrieve`])
        ]),
        node("join", "draft", branches.map((branch) => `${branch}-analyze`)), node("review", "review", ["join"])
      ]
    });
    // Fixture-only replacement while still draft; approve the actual DAG hash through the API.
    await db.update(schema.researchPlanVersions).set({
      planJson: dag.plan, contentHash: dag.contentHash, topologicalOrder: dag.topologicalOrder
    }).where(eq(schema.researchPlanVersions.id, version.id));
    await caller.researchPlans.decide({
      projectId: project.id, planId: draft.plan.id, planVersionId: version.publicId,
      contentHash: dag.contentHash, decision: "approve", decisionKey: randomUUID()
    });
    return store.startAgentRun({
      userId, requestKey: randomUUID(), sessionId: `${label}-${marker}`, goal: base.objective, plannedTools: [],
      researchContext: {
        projectId: project.id, manuscriptId: created.id, inputRevisionId: manuscript.currentRevision.id,
        sourceSnapshotIds: [], approvedPlan: { planId: version.planId, planVersionId: version.id, contentHash: dag.contentHash }
      }
    });
  }
  const nodes = (runId: number) => db.select().from(schema.researchPlanNodeRuns)
    .where(eq(schema.researchPlanNodeRuns.runId, runId)).orderBy(schema.researchPlanNodeRuns.ordinal);
  const audit = (action: string, targetId: string) => ({
    actorId: userId, actorRole: "user", action, targetType: "agent_run", targetId, outcome: "success"
  });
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

  await t.test("fork concurrency is exactly two; join waits for all branches; approval resumes to completion", async () => {
    const { row } = await boundRun("parallel-join");
    const started = gate();
    const release = gate();
    const visited: string[] = [];
    let active = 0;
    let peak = 0;
    let joinStatuses: string[] = [];
    const execution = loop.executeAgentRun(row.id, { owner: `parallel-${marker}`, leaseMs: 300_000,
      beforePlanNode: async (key) => {
        visited.push(key);
        active += 1;
        peak = Math.max(peak, active);
        try {
          assert.ok(active <= 2, "beforePlanNode concurrency must respect maxConcurrency=2");
          assert.ok((await nodes(row.id)).filter((item) => item.status === "running").length <= 2);
          if (forkKeys.includes(key) && visited.filter((item) => forkKeys.includes(item)).length <= 2) {
            if (active === 2) started.release();
            await bounded(release.promise);
          }
          if (key === "join") {
            joinStatuses = (await nodes(row.id)).filter((item) => branchKeys.includes(item.nodeKey)).map((item) => item.status);
            assert.deepEqual(joinStatuses, branchKeys.map(() => "succeeded"));
          }
        } finally { active -= 1; }
      }
    });
    try {
      await bounded(started.promise);
      assert.equal(active, 2);
      const held = await nodes(row.id);
      assert.equal(held.filter((item) => item.status === "running").length, 2);
      assert.equal(held.find((item) => item.nodeKey === "c-retrieve")?.attempt, 0);
    } finally { release.release(); await bounded(execution); }
    assert.equal(peak, 2);
    assert.deepEqual(joinStatuses, branchKeys.map(() => "succeeded"));
    assert.deepEqual([...visited].sort(), [...branchKeys, "join"].sort());
    const waiting = await store.findAgentRunById(row.id);
    const review = (await nodes(row.id)).find((item) => item.nodeKey === "review");
    assert.equal(waiting?.status, "waiting_for_user");
    assert.equal(review?.status, "waiting_for_user");
    assert.equal(review?.attempt, 0);
    assert.ok(waiting && review?.executionInputHash);
    await store.decideOwnedAgentNode({
      runPublicId: row.publicId, nodePublicId: review.publicId, userId, decision: "approve", requestKey: randomUUID(),
      expectedRunVersion: waiting.version, expectedNodeVersion: review.version, approvalHash: review.executionInputHash,
      auditRecord: audit("research_agent.node_approve", row.publicId)
    });
    await bounded(loop.executeAgentRun(row.id, { owner: `approved-${marker}` }));
    const completed = await store.findAgentRunById(row.id);
    assert.equal(completed?.status, "completed");
    assert.equal(completed?.currentStep, 8);
    assert.ok(completed?.answer);
    for (const item of await nodes(row.id)) {
      assert.equal(item.status, "succeeded");
      assert.equal(item.attempt, 1);
      assert.ok(item.outputHash);
    }
  });

  await t.test("a failed branch drains its sibling before finishing and releases no dependent work", async () => {
    const { row } = await boundRun("parallel-failure");
    const bothStarted = gate(), releaseFailure = gate(), releaseSibling = gate();
    const visited: string[] = [];
    let returned = false;
    const execution = loop.executeAgentRun(row.id, { owner: `failure-${marker}`, leaseMs: 300_000,
      beforePlanNode: async (key) => {
        visited.push(key);
        if (visited.length === 2) bothStarted.release();
        if (key === "a-retrieve") {
          await bounded(releaseFailure.promise);
          throw new Error("Injected branch failure");
        }
        await bounded(releaseSibling.promise);
      }
    }).then(() => { returned = true; });
    try {
      await bounded(bothStarted.promise);
      releaseFailure.release();
      await bounded((async () => {
        while (!(await nodes(row.id)).some((node) => node.status === "failed")) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      })());
      assert.equal(returned, false, "the worker must drain the in-flight sibling");
      assert.equal((await store.findAgentRunById(row.id))?.status, "running");
    } finally {
      releaseFailure.release(); releaseSibling.release();
      await bounded(execution);
    }
    assert.equal((await store.findAgentRunById(row.id))?.status, "failed");
    const after = await nodes(row.id);
    assert.equal(after.find((node) => node.nodeKey === "a-retrieve")?.status, "failed");
    assert.equal(after.find((node) => node.nodeKey === "b-retrieve")?.status, "succeeded");
    assert.ok(after.every((node) => node.status !== "running"));
    assert.deepEqual(visited.sort(), ["a-retrieve", "b-retrieve"]);
  });

  await t.test("an expired owner cannot finish the run before its successor claims it", async () => {
    const { row } = await boundRun("parallel-expired-lease");
    const owner = `expired-${marker}`;
    assert.equal(await store.claimAgentLease(row.id, owner, 60_000), true);
    await db.update(schema.agentRuns).set({ leaseExpiresAt: new Date(Date.now() - 5_000) })
      .where(eq(schema.agentRuns.id, row.id));
    const before = await footprint(row.id);
    assert.equal(await store.finishAgentRun({
      runId: row.id, owner, status: "failed", reason: "internal_error", answer: "Stale worker output",
      events: [{ type: "done", payload: { status: "failed" } }]
    }), false);
    assert.deepEqual(await footprint(row.id), before);
    assert.equal(await store.claimAgentLease(row.id, `successor-${marker}`, 60_000), true);
    await store.cancelOwnedAgentRun(row.publicId, userId);
  });

  await t.test("pause/resume fences stale parallel attempts; cancelled branches cannot write back", async () => {
    const { row } = await boundRun("parallel-pause");
    const oldStarted = gate(), oldRelease = gate(), newStarted = gate(), newRelease = gate();
    const oldKeys: string[] = [], newKeys: string[] = [];
    let resumedExecution: Promise<void> | undefined;
    const oldExecution = loop.executeAgentRun(row.id, { owner: `old-${marker}`, leaseMs: 300_000,
      beforePlanNode: async (key) => {
        oldKeys.push(key);
        if (oldKeys.length === 2) oldStarted.release();
        await bounded(oldRelease.promise);
        if (key === oldKeys[0]) throw new Error("Injected stale worker failure");
      }
    });
    try {
      await bounded(oldStarted.promise);
      const running = await store.findAgentRunById(row.id);
      assert.ok(running);
      assert.deepEqual([...oldKeys].sort(), ["a-retrieve", "b-retrieve"]);
      const paused = await store.pauseOwnedResearchAgentRun({
        runPublicId: row.publicId, userId, requestKey: randomUUID(), expectedRunVersion: running.version,
        auditRecord: audit("research_agent.run_pause", row.publicId)
      });
      assert.equal(paused.row.status, "paused");
      for (const item of (await nodes(row.id)).filter((item) => oldKeys.includes(item.nodeKey))) {
        assert.equal(item.status, "ready");
        assert.equal(item.attempt, 1);
        assert.equal(item.outputHash, null);
      }
      await store.resumeOwnedResearchAgentRun({
        runPublicId: row.publicId, userId, requestKey: randomUUID(), expectedRunVersion: paused.row.version,
        auditRecord: audit("research_agent.run_resume", row.publicId)
      });
      resumedExecution = loop.executeAgentRun(row.id, { owner: `new-${marker}`, leaseMs: 300_000,
        beforePlanNode: async (key) => {
          newKeys.push(key);
          if (newKeys.length === 2) newStarted.release();
          await bounded(newRelease.promise);
        }
      });
      await bounded(newStarted.promise);
      const newAttempt = await footprint(row.id);
      assert.deepEqual([...newKeys].sort(), ["a-retrieve", "b-retrieve"]);
      assert.equal(newAttempt.run.status, "running");
      assert.equal(newAttempt.run.leaseOwner, `new-${marker}`);
      for (const item of newAttempt.nodes.filter((item) => newKeys.includes(item.nodeKey))) {
        assert.equal(item.status, "running");
        assert.equal(item.attempt, 2);
      }
      oldRelease.release();
      await bounded(oldExecution);
      assert.deepEqual(await footprint(row.id), newAttempt, "stale success/failure must not mutate the new attempts or events");
      const cancelled = await store.cancelOwnedAgentRun(row.publicId, userId);
      assert.equal(cancelled.row?.status, "cancelled");
      const afterCancel = await footprint(row.id);
      assert.ok(afterCancel.nodes.every((item) => item.status === "cancelled"));
      newRelease.release();
      await bounded(resumedExecution);
      assert.deepEqual(await footprint(row.id), afterCancel, "in-flight parallel branches cannot write after cancellation");
      assert.equal(afterCancel.run.answer, null);
      assert.ok(afterCancel.nodes.every((item) => item.outputHash === null && item.outputContent === null));
      assert.ok(!afterCancel.events.some((item) => item.eventType === "replace"));
    } finally {
      oldRelease.release(); newRelease.release();
      await bounded(Promise.all([oldExecution, resumedExecution]));
    }
  });
});
