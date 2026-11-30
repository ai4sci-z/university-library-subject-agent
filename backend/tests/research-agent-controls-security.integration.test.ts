import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("科研 Agent pause/resume/retryNode 对象授权、幂等、CAS、血缘与竞态保持 fail-closed", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "Agent 控制安全测试只能运行在隔离库");
  const [{ appRouter }, store, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"), import("../src/lib/agent-run-store.ts"),
    import("../src/db/client.ts"), import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const users = {
    owner: 989_701,
    creator: 989_702,
    collaborator: 989_703,
    outsider: 989_704,
    adminOutside: 989_705,
    ownerB: 989_706
  } as const;
  const userIds = Object.values(users);
  const projectIds: number[] = [];
  const priorPlannerMode = process.env.RESEARCH_PLANNER_MODE;
  process.env.RESEARCH_PLANNER_MODE = "deterministic";

  const context = (id: number, role: "user" | "admin" = "user") => ({
    user: { id, name: `Agent 控制测试 ${id}`, role },
    authMethod: "local" as const,
    requestId: `agent-control-${marker}-${id}`,
    clientAddressHash: "agent-control-security-test"
  });
  const owner = appRouter.createCaller(context(users.owner));
  const creator = appRouter.createCaller(context(users.creator));
  const collaborator = appRouter.createCaller(context(users.collaborator));

  t.after(async () => {
    try {
      const runs = await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns)
        .where(drizzle.inArray(schema.agentRuns.userId, userIds));
      const runIds = runs.map((row) => row.id);
      if (runIds.length) {
        await db.update(schema.agentRunResearchBindings).set({ outputProposalId: null })
          .where(drizzle.inArray(schema.agentRunResearchBindings.runId, runIds));
        await db.delete(schema.agentRunCommands).where(drizzle.inArray(schema.agentRunCommands.runId, runIds));
        await db.delete(schema.researchPlanNodeRuns).where(drizzle.inArray(schema.researchPlanNodeRuns.runId, runIds));
        await db.delete(schema.agentRunResearchSources).where(drizzle.inArray(schema.agentRunResearchSources.runId, runIds));
        await db.delete(schema.agentRunResearchBindings).where(drizzle.inArray(schema.agentRunResearchBindings.runId, runIds));
        await db.delete(schema.agentRunEvents).where(drizzle.inArray(schema.agentRunEvents.runId, runIds));
        await db.delete(schema.agentRunSteps).where(drizzle.inArray(schema.agentRunSteps.runId, runIds));
        await db.delete(schema.agentRuns).where(drizzle.inArray(schema.agentRuns.id, runIds));
      }
      if (projectIds.length) {
        const plans = await db.select({ id: schema.researchPlans.id }).from(schema.researchPlans)
          .where(drizzle.inArray(schema.researchPlans.projectId, projectIds));
        if (plans.length) {
          const planIds = plans.map((row) => row.id);
          await db.update(schema.researchPlans).set({ currentVersionId: null })
            .where(drizzle.inArray(schema.researchPlans.id, planIds));
          await db.delete(schema.researchPlanVersions).where(drizzle.inArray(schema.researchPlanVersions.planId, planIds));
          await db.delete(schema.researchPlans).where(drizzle.inArray(schema.researchPlans.id, planIds));
        }
        const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts)
          .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        for (const manuscript of manuscripts) {
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null })
            .where(drizzle.eq(schema.researchManuscripts.id, manuscript.id));
          await db.delete(schema.manuscriptSections).where(drizzle.eq(schema.manuscriptSections.manuscriptId, manuscript.id));
          await db.delete(schema.manuscriptProposals).where(drizzle.eq(schema.manuscriptProposals.manuscriptId, manuscript.id));
          await db.delete(schema.manuscriptRevisions).where(drizzle.eq(schema.manuscriptRevisions.manuscriptId, manuscript.id));
        }
        await db.delete(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
    } finally {
      if (priorPlannerMode === undefined) delete process.env.RESEARCH_PLANNER_MODE;
      else process.env.RESEARCH_PLANNER_MODE = priorPlannerMode;
      await removeResearchTestUsers(userIds);
      await pool.end();
    }
  });

  await seedResearchTestUsers(userIds.map((id) => ({ id })));
  await db.update(schema.users).set({ role: "admin" }).where(drizzle.eq(schema.users.id, users.adminOutside));

  const projectA = await owner.researchProjects.create({ title: `Agent 控制甲-${marker}` });
  projectIds.push(projectA.id);
  await db.insert(schema.projectMembers).values([
    { projectId: projectA.id, userId: users.creator, role: "editor" },
    { projectId: projectA.id, userId: users.collaborator, role: "editor" }
  ]);
  const [creatorMember] = await db.select().from(schema.projectMembers).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, projectA.id),
    drizzle.eq(schema.projectMembers.userId, users.creator)
  ));
  assert.ok(creatorMember);

  async function approvedPlan(caller: typeof owner, projectId: number, label: string) {
    const manuscriptCreated = await caller.researchManuscripts.create({
      projectId, title: `${label}控制论文`, firstHeading: "引言"
    });
    const manuscript = await caller.researchManuscripts.byId({ projectId, manuscriptId: manuscriptCreated.id });
    assert.ok(manuscript);
    const draft = await caller.researchPlans.create({
      projectId, manuscriptId: manuscriptCreated.id, manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.currentRevision.id, requestKey: randomUUID(),
      title: `${label}控制计划`, objective: "根据冻结论文形成结构化研究文本并进行质量复核",
      constraints: [], sourceRequirements: []
    });
    await caller.researchPlans.decide({
      projectId, planId: draft.plan.id, planVersionId: draft.plan.currentVersion.id,
      contentHash: draft.plan.currentVersion.contentHash, decision: "approve", decisionKey: randomUUID()
    });
    const [lineage] = await db.select({
      planId: schema.researchPlans.id,
      planVersionId: schema.researchPlanVersions.id,
      contentHash: schema.researchPlanVersions.contentHash
    }).from(schema.researchPlans).innerJoin(schema.researchPlanVersions,
      drizzle.eq(schema.researchPlanVersions.id, schema.researchPlans.currentVersionId))
      .where(drizzle.eq(schema.researchPlans.publicId, draft.plan.id));
    assert.ok(lineage);
    return { manuscriptId: manuscriptCreated.id, revisionId: manuscript.currentRevision.id, lineage };
  }

  const planA = await approvedPlan(creator, projectA.id, "甲");
  async function boundRun(userId: number, projectId: number, plan: typeof planA, label: string) {
    return store.startAgentRun({
      userId, requestKey: randomUUID(), sessionId: `control-${label}-${marker}`,
      goal: `${label}控制任务`, plannedTools: [],
      researchContext: {
        projectId, manuscriptId: plan.manuscriptId, inputRevisionId: plan.revisionId,
        sourceSnapshotIds: [], approvedPlan: plan.lineage
      }
    });
  }

  const audit = (actorId: number, action: string, targetId: string) => ({
    actorId, actorRole: "user", action, targetType: "agent_run", targetId,
    afterValue: { reasonProvided: true, reasonHash: "f".repeat(64) }, outcome: "success"
  });
  const expectCode = async (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });
  async function runRow(id: number) {
    const [row] = await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, id));
    assert.ok(row);
    return row;
  }
  async function footprint(runId: number, projectId: number, manuscriptId: number) {
    const [run, nodes, commands, events, audits, proposals, revisions] = await Promise.all([
      db.select({ status: schema.agentRuns.status, phase: schema.agentRuns.phase, version: schema.agentRuns.version,
        answer: schema.agentRuns.answer, pauseReason: schema.agentRuns.pauseReason,
        leaseOwner: schema.agentRuns.leaseOwner }).from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, runId)),
      db.select({ id: schema.researchPlanNodeRuns.id, status: schema.researchPlanNodeRuns.status,
        version: schema.researchPlanNodeRuns.version, attempt: schema.researchPlanNodeRuns.attempt,
        maxAttempts: schema.researchPlanNodeRuns.maxAttempts, outputHash: schema.researchPlanNodeRuns.outputHash,
        errorCategory: schema.researchPlanNodeRuns.errorCategory }).from(schema.researchPlanNodeRuns)
        .where(drizzle.eq(schema.researchPlanNodeRuns.runId, runId)).orderBy(schema.researchPlanNodeRuns.ordinal),
      db.select({ count: drizzle.count() }).from(schema.agentRunCommands).where(drizzle.eq(schema.agentRunCommands.runId, runId)),
      db.select({ count: drizzle.count() }).from(schema.agentRunEvents).where(drizzle.eq(schema.agentRunEvents.runId, runId)),
      db.select({ count: drizzle.count() }).from(schema.auditLogs).where(drizzle.eq(schema.auditLogs.targetId, (await runRow(runId)).publicId)),
      db.select({ count: drizzle.count() }).from(schema.manuscriptProposals).where(drizzle.and(
        drizzle.eq(schema.manuscriptProposals.projectId, projectId), drizzle.eq(schema.manuscriptProposals.manuscriptId, manuscriptId))),
      db.select({ count: drizzle.count() }).from(schema.manuscriptRevisions).where(drizzle.and(
        drizzle.eq(schema.manuscriptRevisions.projectId, projectId), drizzle.eq(schema.manuscriptRevisions.manuscriptId, manuscriptId)))
    ]);
    return { run, nodes, commands, events, audits, proposals, revisions };
  }

  const versionZeroRun = await boundRun(users.creator, projectA.id, planA, "version-zero");
  assert.equal(versionZeroRun.row.version, 0);
  const versionZeroPaused = await store.pauseOwnedResearchAgentRun({
    runPublicId: versionZeroRun.row.publicId, userId: users.creator, requestKey: randomUUID(), expectedRunVersion: 0,
    auditRecord: audit(users.creator, "research_agent.run_pause", versionZeroRun.row.publicId)
  });
  assert.equal(versionZeroPaused.row.status, "paused", "新建科研 run 的 version=0 必须可被显式暂停");

  const approvalRun = await boundRun(users.creator, projectA.id, planA, "waiting-approval");
  const [approvalNode] = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, approvalRun.row.id))
    .orderBy(schema.researchPlanNodeRuns.ordinal).limit(1);
  assert.ok(approvalNode);
  await db.update(schema.researchPlanNodeRuns).set({
    status: "waiting_for_user", waitingReason: "node_approval", waitingPayload: { safe: true }, version: 9
  }).where(drizzle.eq(schema.researchPlanNodeRuns.id, approvalNode.id));
  await db.update(schema.agentRuns).set({
    status: "waiting_for_user", phase: "approval", version: 9
  }).where(drizzle.eq(schema.agentRuns.id, approvalRun.row.id));
  const approvalPaused = await store.pauseOwnedResearchAgentRun({
    runPublicId: approvalRun.row.publicId, userId: users.creator, requestKey: randomUUID(), expectedRunVersion: 9,
    auditRecord: audit(users.creator, "research_agent.run_pause", approvalRun.row.publicId)
  });
  const [approvalNodeWhilePaused] = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.id, approvalNode.id));
  assert.equal(approvalNodeWhilePaused.status, "waiting_for_user");
  assert.equal(approvalNodeWhilePaused.waitingReason, "node_approval");
  const approvalResumed = await store.resumeOwnedResearchAgentRun({
    runPublicId: approvalRun.row.publicId, userId: users.creator, requestKey: randomUUID(),
    expectedRunVersion: approvalPaused.row.version,
    auditRecord: audit(users.creator, "research_agent.run_resume", approvalRun.row.publicId)
  });
  assert.equal(approvalResumed.row.status, "waiting_for_user",
    "人工审批节点暂停后恢复仍须等待用户，不能绕过 human gate");

  const primary = await boundRun(users.creator, projectA.id, planA, "primary");
  const primaryNodes = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, primary.row.id)).orderBy(schema.researchPlanNodeRuns.ordinal);
  const runningNode = primaryNodes[0]!;
  const checkpointSentinel = { cursor: 2, privateEvidence: `CHECKPOINT_${marker}` };
  await db.update(schema.agentRuns).set({ status: "running", phase: "executing", leaseOwner: "security-worker", version: 5 })
    .where(drizzle.eq(schema.agentRuns.id, primary.row.id));
  await db.update(schema.researchPlanNodeRuns).set({
    status: "running", attempt: 2, maxAttempts: 2, checkpoint: checkpointSentinel,
    checkpointVersion: 3, version: 5, startedAt: new Date()
  }).where(drizzle.eq(schema.researchPlanNodeRuns.id, runningNode.id));
  const [runningNodeBeforePause] = await db.select({ startedAt: schema.researchPlanNodeRuns.startedAt })
    .from(schema.researchPlanNodeRuns).where(drizzle.eq(schema.researchPlanNodeRuns.id, runningNode.id));
  assert.ok(runningNodeBeforePause?.startedAt);

  const reasonSentinel = `PAUSE_REASON_PRIVATE_${marker}`;
  const pauseInput = {
    runPublicId: primary.row.publicId, userId: users.creator, requestKey: randomUUID(),
    expectedRunVersion: 5, reason: reasonSentinel,
    auditRecord: audit(users.creator, "research_agent.run_pause", primary.row.publicId)
  };
  const paused = await store.pauseOwnedResearchAgentRun(pauseInput);
  assert.equal(paused.row.status, "paused");
  const [pausedNode] = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.id, runningNode.id));
  assert.equal(pausedNode.status, "ready");
  assert.equal(pausedNode.attempt, 2, "pause 不得回退已发生的执行次数");
  assert.equal(pausedNode.maxAttempts, 3, "pause 必须补偿恢复所需的一次 claim，不能消耗剩余失败重试额度");
  assert.deepEqual(pausedNode.checkpoint, checkpointSentinel, "pause 必须保留可恢复检查点");
  assert.equal(pausedNode.startedAt?.getTime(), runningNodeBeforePause.startedAt.getTime(),
    "pause 必须保留首次启动时间作为执行审计证据");
  const [pauseCommand] = await db.select().from(schema.agentRunCommands)
    .where(drizzle.eq(schema.agentRunCommands.publicId, paused.commandId));
  assert.equal(pauseCommand.reason, reasonSentinel, "原因正文只允许存在于受控 command 内部记录");
  const publicSideEffects = JSON.stringify({
    events: await db.select().from(schema.agentRunEvents).where(drizzle.eq(schema.agentRunEvents.runId, primary.row.id)),
    audits: await db.select().from(schema.auditLogs).where(drizzle.eq(schema.auditLogs.targetId, primary.row.publicId))
  });
  assert.doesNotMatch(publicSideEffects, new RegExp(reasonSentinel));
  assert.doesNotMatch(publicSideEffects, /CHECKPOINT_|requestHash|leaseOwner|safeResult/);

  const replay = await store.pauseOwnedResearchAgentRun(pauseInput);
  assert.equal(replay.commandId, paused.commandId);
  assert.equal(replay.idempotent, true);
  const afterReplay = await footprint(primary.row.id, projectA.id, planA.manuscriptId);
  await expectCode(store.pauseOwnedResearchAgentRun({ ...pauseInput, reason: `${reasonSentinel}-changed` }), "CONFLICT");
  assert.deepEqual(await footprint(primary.row.id, projectA.id, planA.manuscriptId), afterReplay,
    "同 key 异 payload 必须零副作用");
  await expectCode(store.pauseOwnedResearchAgentRun({ ...pauseInput, requestKey: randomUUID() }), "CONFLICT");
  assert.deepEqual(await footprint(primary.row.id, projectA.id, planA.manuscriptId), afterReplay,
    "新 key 的陈旧 CAS 必须零副作用");

  const resumed = await store.resumeOwnedResearchAgentRun({
    runPublicId: primary.row.publicId, userId: users.creator, requestKey: randomUUID(),
    expectedRunVersion: paused.row.version,
    auditRecord: audit(users.creator, "research_agent.run_resume", primary.row.publicId)
  });
  assert.equal(resumed.row.status, "pending");
  assert.equal(resumed.row.pauseReason, null);

  const concurrentPause = {
    ...pauseInput, requestKey: randomUUID(), expectedRunVersion: resumed.row.version, reason: "并发暂停"
  };
  const concurrentResults = await Promise.all(Array.from({ length: 20 }, () =>
    store.pauseOwnedResearchAgentRun(concurrentPause)));
  assert.equal(new Set(concurrentResults.map((item) => item.commandId)).size, 1);
  assert.equal(concurrentResults.filter((item) => !item.idempotent).length, 1);
  assert.equal((await db.select({ count: drizzle.count() }).from(schema.agentRunCommands).where(drizzle.and(
    drizzle.eq(schema.agentRunCommands.runId, primary.row.id),
    drizzle.eq(schema.agentRunCommands.requestKey, concurrentPause.requestKey))))[0]?.count, 1);

  const foreign = await boundRun(users.creator, projectA.id, planA, "same-project-foreign-node");
  const [foreignNode] = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, foreign.row.id)).orderBy(schema.researchPlanNodeRuns.ordinal).limit(1);
  assert.ok(foreignNode);
  const retryRun = await boundRun(users.creator, projectA.id, planA, "retry");
  const retryNodes = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, retryRun.row.id)).orderBy(schema.researchPlanNodeRuns.ordinal);
  assert.ok(retryNodes.length >= 3);
  const [upstream, target, ...downstream] = retryNodes;
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  await db.update(schema.researchPlanNodeRuns).set({
    status: "succeeded", outputContent: "UPSTREAM_PRESERVED", outputHash: hash("UPSTREAM_PRESERVED"),
    outputKind: "text", completedAt: new Date(), version: 4
  }).where(drizzle.eq(schema.researchPlanNodeRuns.id, upstream!.id));
  await db.update(schema.researchPlanNodeRuns).set({
    status: "failed", retryable: true, checkpoint: { private: `TARGET_CHECKPOINT_${marker}` },
    outputContent: `TARGET_OUTPUT_${marker}`, outputHash: hash(`TARGET_OUTPUT_${marker}`),
    errorCategory: "fixture", errorSummary: `TARGET_ERROR_${marker}`, completedAt: new Date(), version: 7
  }).where(drizzle.eq(schema.researchPlanNodeRuns.id, target!.id));
  for (const node of downstream) {
    await db.update(schema.researchPlanNodeRuns).set({
      status: "succeeded", checkpoint: { private: `DOWNSTREAM_CHECKPOINT_${marker}` },
      outputContent: `DOWNSTREAM_OUTPUT_${marker}`, outputHash: hash(`DOWNSTREAM_OUTPUT_${marker}`),
      outputKind: "text", completedAt: new Date(), version: 6
    }).where(drizzle.eq(schema.researchPlanNodeRuns.id, node.id));
  }
  await db.update(schema.agentRuns).set({
    status: "failed", phase: "failed", answer: `OLD_ANSWER_${marker}`,
    terminationReason: "error", errorCategory: "fixture", completedAt: new Date(), version: 11
  }).where(drizzle.eq(schema.agentRuns.id, retryRun.row.id));

  const retryInput = {
    runPublicId: retryRun.row.publicId, nodePublicId: target!.publicId, userId: users.creator,
    requestKey: randomUUID(), expectedRunVersion: 11, expectedNodeVersion: 7,
    reason: `RETRY_REASON_PRIVATE_${marker}`,
    auditRecord: audit(users.creator, "research_agent.node_retry", target!.publicId)
  };
  const beforeRetryDenials = await footprint(retryRun.row.id, projectA.id, planA.manuscriptId);
  await expectCode(store.retryOwnedResearchAgentNode({ ...retryInput, nodePublicId: foreignNode.publicId, requestKey: randomUUID() }), "NOT_FOUND");
  await expectCode(store.retryOwnedResearchAgentNode({ ...retryInput, expectedNodeVersion: 999, requestKey: randomUUID() }), "CONFLICT");
  assert.deepEqual(await footprint(retryRun.row.id, projectA.id, planA.manuscriptId), beforeRetryDenials,
    "错 run 节点与陈旧节点 CAS 必须零副作用");

  const retried = await store.retryOwnedResearchAgentNode(retryInput);
  assert.equal(retried.row.status, "pending");
  assert.equal(retried.row.answer, null);
  const resetNodes = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, retryRun.row.id)).orderBy(schema.researchPlanNodeRuns.ordinal);
  assert.equal(resetNodes[0]!.outputContent, "UPSTREAM_PRESERVED", "成功上游不得被重试失效");
  assert.equal(resetNodes[1]!.status, "ready");
  for (const node of resetNodes.slice(1)) {
    assert.equal(node.outputContent, null);
    assert.equal(node.outputHash, null);
    assert.equal(node.checkpoint, null);
    assert.equal(node.errorCategory, null);
  }
  for (const node of resetNodes.slice(2)) assert.equal(node.status, "pending");
  const retriedReplay = await store.retryOwnedResearchAgentNode(retryInput);
  assert.equal(retriedReplay.commandId, retried.commandId);
  assert.equal(retriedReplay.idempotent, true);

  const [retryConcurrentTarget] = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.id, target!.id));
  assert.ok(retryConcurrentTarget);
  await db.update(schema.researchPlanNodeRuns).set({
    status: "failed", retryable: true, errorCategory: "fixture", completedAt: new Date(), version: 20
  }).where(drizzle.eq(schema.researchPlanNodeRuns.id, target!.id));
  await db.update(schema.agentRuns).set({
    status: "failed", phase: "failed", completedAt: new Date(), version: 30
  }).where(drizzle.eq(schema.agentRuns.id, retryRun.row.id));
  const concurrentRetryInput = {
    ...retryInput, requestKey: randomUUID(), expectedRunVersion: 30, expectedNodeVersion: 20,
    reason: "并发节点重试"
  };
  const concurrentRetryResults = await Promise.all(Array.from({ length: 20 }, () =>
    store.retryOwnedResearchAgentNode(concurrentRetryInput)));
  assert.equal(new Set(concurrentRetryResults.map((item) => item.commandId)).size, 1);
  assert.equal(concurrentRetryResults.filter((item) => !item.idempotent).length, 1,
    "20 路同 key retry 只能有一个实际写入者");

  const finalizeRace = await boundRun(users.creator, projectA.id, planA, "pause-worker-finalize-race");
  await db.update(schema.agentRuns).set({
    status: "running", phase: "executing", leaseOwner: "finalize-worker", version: 40
  }).where(drizzle.eq(schema.agentRuns.id, finalizeRace.row.id));
  const workerAnswer = `WORKER_FINAL_ANSWER_${marker}`;
  await Promise.allSettled([
    store.pauseOwnedResearchAgentRun({
      runPublicId: finalizeRace.row.publicId, userId: users.creator, requestKey: randomUUID(), expectedRunVersion: 40,
      auditRecord: audit(users.creator, "research_agent.run_pause", finalizeRace.row.publicId)
    }),
    store.finishAgentRun({
      runId: finalizeRace.row.id, owner: "finalize-worker", status: "completed",
      reason: "completed", answer: workerAnswer
    })
  ]);
  const finalizedOrPaused = await runRow(finalizeRace.row.id);
  assert.ok(["completed", "paused"].includes(finalizedOrPaused.status), "worker finalize 与 pause 竞态不得产生混合状态");
  const [finalizePauseCommands] = await db.select({ count: drizzle.count() }).from(schema.agentRunCommands)
    .where(drizzle.and(drizzle.eq(schema.agentRunCommands.runId, finalizeRace.row.id),
      drizzle.eq(schema.agentRunCommands.commandType, "pause")));
  if (finalizedOrPaused.status === "paused") {
    assert.equal(finalizedOrPaused.answer, null);
    assert.equal(finalizePauseCommands?.count, 1);
  } else {
    assert.equal(finalizedOrPaused.answer, workerAnswer);
    assert.equal(finalizePauseCommands?.count, 0, "worker 已完成后 pause 事务必须完整回滚");
  }

  const creatorOwnedProject = await creator.researchProjects.create({ title: `Agent 控制归档-${marker}` });
  projectIds.push(creatorOwnedProject.id);
  const creatorOwnedPlan = await approvedPlan(creator, creatorOwnedProject.id, "归档");
  const archiveRaceRun = await boundRun(users.creator, creatorOwnedProject.id, creatorOwnedPlan, "pause-archive-race");
  await Promise.allSettled([
    store.pauseOwnedResearchAgentRun({
      runPublicId: archiveRaceRun.row.publicId, userId: users.creator, requestKey: randomUUID(),
      expectedRunVersion: archiveRaceRun.row.version,
      auditRecord: audit(users.creator, "research_agent.run_pause", archiveRaceRun.row.publicId)
    }),
    creator.researchProjects.archive({ projectId: creatorOwnedProject.id, version: creatorOwnedProject.version })
  ]);
  const [archivedProject] = await db.select().from(schema.researchProjects)
    .where(drizzle.eq(schema.researchProjects.id, creatorOwnedProject.id));
  assert.equal(archivedProject?.status, "archived");
  const archivedRaceRun = await runRow(archiveRaceRun.row.id);
  assert.equal(archivedRaceRun.status, "cancelled");
  assert.equal(archivedRaceRun.terminationReason, "access_revoked");
  assert.equal(archivedRaceRun.answer, null);

  const accessRun = await boundRun(users.creator, projectA.id, planA, "access");
  const beforeAccessDenials = await footprint(accessRun.row.id, projectA.id, planA.manuscriptId);
  for (const userId of [users.owner, users.collaborator, users.outsider, users.adminOutside]) {
    await expectCode(store.pauseOwnedResearchAgentRun({
      runPublicId: accessRun.row.publicId, userId, requestKey: randomUUID(), expectedRunVersion: accessRun.row.version,
      auditRecord: audit(userId, "research_agent.run_pause", accessRun.row.publicId)
    }), "NOT_FOUND");
  }
  assert.deepEqual(await footprint(accessRun.row.id, projectA.id, planA.manuscriptId), beforeAccessDenials,
    "同项目非 creator、outsider 与 admin-outside 均不得产生副作用");

  await owner.researchProjects.members.updateRole({ projectId: projectA.id, memberId: creatorMember.id, role: "viewer" });
  const viewerState = await runRow(accessRun.row.id);
  const beforeViewerDenial = await footprint(accessRun.row.id, projectA.id, planA.manuscriptId);
  await expectCode(store.pauseOwnedResearchAgentRun({
    runPublicId: accessRun.row.publicId, userId: users.creator, requestKey: randomUUID(), expectedRunVersion: viewerState.version,
    auditRecord: audit(users.creator, "research_agent.run_pause", accessRun.row.publicId)
  }), "FORBIDDEN");
  assert.deepEqual(await footprint(accessRun.row.id, projectA.id, planA.manuscriptId), beforeViewerDenial);
  await owner.researchProjects.members.updateRole({ projectId: projectA.id, memberId: creatorMember.id, role: "editor" });

  const raceRun = await boundRun(users.creator, projectA.id, planA, "pause-remove-race");
  const raceMember = await db.select().from(schema.projectMembers).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, projectA.id), drizzle.eq(schema.projectMembers.userId, users.creator))).limit(1);
  const pauseRemove = await Promise.allSettled([
    store.pauseOwnedResearchAgentRun({
      runPublicId: raceRun.row.publicId, userId: users.creator, requestKey: randomUUID(), expectedRunVersion: raceRun.row.version,
      auditRecord: audit(users.creator, "research_agent.run_pause", raceRun.row.publicId)
    }),
    owner.researchProjects.members.remove({ projectId: projectA.id, memberId: raceMember[0]!.id })
  ]);
  assert.ok(pauseRemove.some((item) => item.status === "fulfilled"));
  const removedRace = await runRow(raceRun.row.id);
  assert.equal(removedRace.status, "cancelled");
  assert.equal(removedRace.terminationReason, "access_revoked");
  assert.equal(removedRace.answer, null);
  await expectCode(store.pauseOwnedResearchAgentRun({
    runPublicId: raceRun.row.publicId, userId: users.creator, requestKey: randomUUID(), expectedRunVersion: removedRace.version,
    auditRecord: audit(users.creator, "research_agent.run_pause", raceRun.row.publicId)
  }), "NOT_FOUND");

  const serialized = JSON.stringify({
    events: await db.select().from(schema.agentRunEvents).where(drizzle.inArray(schema.agentRunEvents.runId,
      [primary.row.id, retryRun.row.id, accessRun.row.id, raceRun.row.id])),
    audits: await db.select().from(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds))
  });
  for (const secret of [reasonSentinel, `RETRY_REASON_PRIVATE_${marker}`, `TARGET_CHECKPOINT_${marker}`,
    `DOWNSTREAM_CHECKPOINT_${marker}`, `TARGET_OUTPUT_${marker}`, `DOWNSTREAM_OUTPUT_${marker}`]) {
    assert.doesNotMatch(serialized, new RegExp(secret));
  }
  assert.doesNotMatch(serialized, /requestHash|safeResult|leaseOwner|checkpoint/i);
});
