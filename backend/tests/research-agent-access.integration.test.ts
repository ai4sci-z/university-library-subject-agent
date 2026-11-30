import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function collectKeys(value: unknown, result = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, result);
    return result;
  }
  if (!value || typeof value !== "object") return result;
  for (const [key, item] of Object.entries(value)) {
    result.add(key);
    collectKeys(item, result);
  }
  return result;
}

async function trpcData<T>(response: Response): Promise<{ payload: unknown; data: T }> {
  const payload: unknown = JSON.parse(await response.text());
  assert.ok(payload && typeof payload === "object" && "result" in payload, "tRPC 成功响应必须包含 result");
  const result = (payload as { result?: unknown }).result;
  assert.ok(result && typeof result === "object" && "data" in result, "tRPC 成功响应必须包含 result.data");
  return { payload, data: (result as { data: T }).data };
}

test("科研 Agent 只能从批准计划启动，降权与移除会原子撤销执行和读取权限", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "科研 Agent 撤权测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle, store, agentLoop, { Hono }, { fetchRequestHandler }, trpcModule, auth] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/agent-run-store.ts"),
    import("../src/lib/agent-loop.ts"),
    import("hono"),
    import("@trpc/server/adapters/fetch"),
    import("../src/trpc.ts"),
    import("../src/api/auth.ts")
  ]);
  const marker = randomUUID();
  const identities = [
    { id: 989_001, username: `agent-owner-${marker}`, name: "Agent 撤权所有者" },
    { id: 989_002, username: `agent-editor-${marker}`, name: "Agent 撤权编辑" },
    { id: 989_003, username: `agent-outsider-${marker}`, name: "Agent 撤权外部用户" }
  ];
  const userIds = identities.map((identity) => identity.id);
  const projectIds: number[] = [];
  const runIds: number[] = [];

  await db.insert(schema.users).values(identities.map((identity) => ({
    id: identity.id,
    name: identity.name,
    email: `${identity.username}@example.invalid`,
    role: "user" as const
  })));
  await db.insert(schema.localUsers).values(identities.map((identity) => ({
    userId: identity.id,
    username: identity.username,
    displayName: identity.name,
    email: `${identity.username}@example.invalid`,
    role: "user" as const,
    passwordHash: "integration-test-not-a-login-secret",
    status: "active" as const,
    emailVerifiedAt: new Date(),
    sessionVersion: 1
  })));

  const transport = new Hono();
  transport.all("/trpc/*", (context) => fetchRequestHandler({
    endpoint: "/trpc",
    req: context.req.raw,
    router: appRouter,
    createContext: trpcModule.createContext
  }));
  const editorToken = await auth.signToken(identities[1]!.id, "user", identities[1]!.name, 1);
  const transportHeaders = {
    "content-type": "application/json",
    "x-local-auth-token": editorToken,
    "x-request-id": `agent-http-${marker}`
  };
  const queryUrl = (procedure: string, input: unknown) =>
    `http://localhost/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`;

  t.after(async () => {
    try {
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
        const manuscriptIds = manuscripts.map((row) => row.id);
        if (manuscriptIds.length) {
          await db.delete(schema.manuscriptSections).where(drizzle.inArray(schema.manuscriptSections.manuscriptId, manuscriptIds));
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null })
            .where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
          await db.delete(schema.manuscriptRevisions).where(drizzle.inArray(schema.manuscriptRevisions.manuscriptId, manuscriptIds));
          await db.delete(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
        }
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
    } finally {
      await db.delete(schema.localUsers).where(drizzle.inArray(schema.localUsers.userId, userIds));
      await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds));
      await pool.end();
    }
  });

  const caller = (index: number) => appRouter.createCaller({
    user: { id: identities[index]!.id, name: identities[index]!.name, role: "user" },
    authMethod: "local" as const,
    requestId: `${marker}-${index}`,
    clientAddressHash: "research-agent-access-test"
  });
  const owner = caller(0);
  const editor = caller(1);
  const outsider = caller(2);
  const expectCode = async (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });

  const project = await owner.researchProjects.create({ title: `Agent 撤权-${marker}` });
  projectIds.push(project.id);
  const editorMember = await owner.researchProjects.members.add({
    projectId: project.id,
    username: identities[1]!.username,
    role: "editor"
  });
  const manuscriptCreated = await owner.researchManuscripts.create({
    projectId: project.id,
    title: "撤权哨兵论文",
    firstHeading: "引言"
  });
  const manuscript = await owner.researchManuscripts.byId({ projectId: project.id, manuscriptId: manuscriptCreated.id });
  assert.ok(manuscript);

  const beforeBypass = await db.select({ count: drizzle.count() }).from(schema.agentRuns)
    .where(drizzle.eq(schema.agentRuns.userId, identities[1]!.id));
  const bypassPayload = {
    requestKey: randomUUID(),
    sessionId: `bypass-http-${marker}`,
    goal: "通过真实 tRPC 传输绕过批准计划",
    researchContext: {
      projectId: project.id,
      manuscriptId: manuscriptCreated.id,
      manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.currentRevision.id,
      sourceSnapshotIds: []
    }
  };
  const bypassResponse = await transport.request("http://localhost/trpc/agentRuns.start", {
    method: "POST",
    headers: transportHeaders,
    body: JSON.stringify(bypassPayload)
  });
  assert.equal(bypassResponse.status, 400, "真实 tRPC mutation 必须拒绝 researchContext 未知字段");
  await expectCode(editor.agentRuns.start({
    ...bypassPayload,
    requestKey: randomUUID(),
    sessionId: `bypass-${marker}`,
    goal: "绕过批准计划",
    researchContext: {
      projectId: project.id,
      manuscriptId: manuscriptCreated.id,
      manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.currentRevision.id,
      sourceSnapshotIds: []
    }
  } as never), "BAD_REQUEST");
  const afterBypass = await db.select({ count: drizzle.count() }).from(schema.agentRuns)
    .where(drizzle.eq(schema.agentRuns.userId, identities[1]!.id));
  assert.deepEqual(afterBypass, beforeBypass, "被拒绝的直绑启动不得创建 run 或事件");

  const unbound = await editor.agentRuns.start({
    requestKey: randomUUID(),
    sessionId: `unbound-${marker}`,
    goal: "查询平台内已有学科资料"
  });
  const unboundRow = await store.findOwnedAgentRun(unbound.run.id, identities[1]!.id);
  assert.ok(unboundRow);
  runIds.push(unboundRow!.id);

  const planDraft = await editor.researchPlans.create({
    projectId: project.id,
    manuscriptId: manuscriptCreated.id,
    manuscriptVersion: manuscript.version,
    inputRevisionId: manuscript.currentRevision.id,
    requestKey: randomUUID(),
    title: "撤权研究计划",
    objective: "仅基于冻结论文版本生成可审阅文本",
    constraints: [],
    sourceRequirements: []
  });
  const approved = await editor.researchPlans.decide({
    projectId: project.id,
    planId: planDraft.plan.id,
    planVersionId: planDraft.plan.currentVersion.id,
    contentHash: planDraft.plan.currentVersion.contentHash,
    decision: "approve",
    decisionKey: randomUUID()
  });
  const completed = await editor.researchPlans.startRun({
    projectId: project.id,
    planId: approved.plan.id,
    planVersionId: approved.plan.currentVersion.id,
    contentHash: approved.plan.currentVersion.contentHash,
    requestKey: randomUUID(),
    sessionId: `bound-completed-${marker}`,
    sourceSnapshotIds: []
  });
  const completedRow = await store.findOwnedAgentRun(completed.run.id, identities[1]!.id);
  assert.ok(completedRow);
  runIds.push(completedRow!.id);
  let completedStatus = await editor.agentRuns.status({ id: completed.run.id });
  for (let attempt = 0; attempt < 80; attempt += 1) {
    completedStatus = await editor.agentRuns.status({ id: completed.run.id });
    if (completedStatus.run.status === "waiting_for_user") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const gate = completedStatus.run.planNodes.find((node) => node.status === "waiting_for_user");
  assert.ok(gate?.approvalContext);
  const decisionRequest = {
    id: completed.run.id, nodeId: gate!.id, decision: "approve" as const, requestKey: randomUUID(),
    expectedRunVersion: completedStatus.run.version, expectedNodeVersion: gate!.version,
    approvalHash: gate!.approvalContext!.approvalHash
  };
  const decisionState = async () => {
    const [runs, nodes, commands, events, audits] = await Promise.all([
      db.select({ status: schema.agentRuns.status, phase: schema.agentRuns.phase, version: schema.agentRuns.version })
        .from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, completedRow!.id)),
      db.select({ status: schema.researchPlanNodeRuns.status, waitingReason: schema.researchPlanNodeRuns.waitingReason, version: schema.researchPlanNodeRuns.version })
        .from(schema.researchPlanNodeRuns).where(drizzle.eq(schema.researchPlanNodeRuns.publicId, gate!.id)),
      db.select({ count: drizzle.count() }).from(schema.agentRunCommands)
        .where(drizzle.eq(schema.agentRunCommands.runId, completedRow!.id)),
      db.select({ count: drizzle.count() }).from(schema.agentRunEvents)
        .where(drizzle.eq(schema.agentRunEvents.runId, completedRow!.id)),
      db.select({ count: drizzle.count() }).from(schema.auditLogs).where(drizzle.and(
        drizzle.eq(schema.auditLogs.actorId, identities[1]!.id),
        drizzle.eq(schema.auditLogs.action, "research_agent.node_approve"),
        drizzle.eq(schema.auditLogs.targetId, gate!.id)
      ))
    ]);
    return { runs, nodes, commands, events, audits };
  };
  const beforeRejectedTransport = await decisionState();
  const foreignNodeResponse = await transport.request("http://localhost/trpc/agentRuns.decideNode", {
    method: "POST",
    headers: transportHeaders,
    body: JSON.stringify({ ...decisionRequest, nodeId: randomUUID(), requestKey: randomUUID() })
  });
  assert.equal(foreignNodeResponse.status, 404, "真实 tRPC mutation 必须隐藏不存在或越界节点");
  const extraFieldResponse = await transport.request("http://localhost/trpc/agentRuns.decideNode", {
    method: "POST",
    headers: transportHeaders,
    body: JSON.stringify({ ...decisionRequest, actorId: identities[0]!.id })
  });
  assert.equal(extraFieldResponse.status, 400, "真实 tRPC mutation 必须拒绝批量赋值字段");
  const anonymousDecisionResponse = await transport.request("http://localhost/trpc/agentRuns.decideNode", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(decisionRequest)
  });
  assert.equal(anonymousDecisionResponse.status, 401);
  assert.deepEqual(await decisionState(), beforeRejectedTransport,
    "真实传输的 404/400/401 拒绝路径不得改写 run、node、command、event 或 audit");

  const decisionResponse = await transport.request("http://localhost/trpc/agentRuns.decideNode", {
    method: "POST",
    headers: transportHeaders,
    body: JSON.stringify(decisionRequest)
  });
  assert.equal(decisionResponse.status, 200);
  const firstDecision = await trpcData<{
    run: { id: string };
    command: { id: string; decision: string; status: string; idempotent: boolean };
  }>(decisionResponse);
  assert.equal(firstDecision.data.run.id, completed.run.id);
  assert.deepEqual({
    decision: firstDecision.data.command.decision,
    status: firstDecision.data.command.status,
    idempotent: firstDecision.data.command.idempotent
  }, { decision: "approve", status: "applied", idempotent: false });
  const responseKeys = collectKeys(firstDecision.payload);
  const forbiddenDtoKeys = [
    "actorId", "cancelReason", "checkpoint", "checkpointVersion", "executionInputHash",
    "leaseExpiresAt", "leaseOwner", "nodeRunId", "nodeSpecHash", "outputContent",
    "requestHash", "requestKey", "reason", "safeResult", "state", "userId", "waitingPayload"
  ];
  assert.deepEqual(forbiddenDtoKeys.filter((key) => responseKeys.has(key)), [],
    "人工决定 DTO 不得暴露控制面、幂等、租约、内部正文或操作者字段");
  const auditCountAfterFirstDecision = (await decisionState()).audits;
  const replayResponse = await transport.request("http://localhost/trpc/agentRuns.decideNode", {
    method: "POST",
    headers: transportHeaders,
    body: JSON.stringify(decisionRequest)
  });
  assert.equal(replayResponse.status, 200, "同一人工决定经真实传输重放必须幂等");
  const replayDecision = await trpcData<typeof firstDecision.data>(replayResponse);
  assert.equal(replayDecision.data.command.id, firstDecision.data.command.id, "幂等重放必须返回同一 command 公共 ID");
  assert.equal(replayDecision.data.command.idempotent, true);
  assert.equal((await db.select({ count: drizzle.count() }).from(schema.agentRunCommands)
    .where(drizzle.eq(schema.agentRunCommands.runId, completedRow!.id)))[0]?.count, 1,
    "真实传输重放只能保留一条 applied 命令");
  assert.deepEqual((await decisionState()).audits, auditCountAfterFirstDecision,
    "真实传输幂等重放不得重复写入批准审计");
  for (let attempt = 0; attempt < 80; attempt += 1) {
    completedStatus = await editor.agentRuns.status({ id: completed.run.id });
    if (["completed", "failed", "cancelled"].includes(completedStatus.run.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(completedStatus.run.status, "completed");

  const [planRow] = await db.select({
    planId: schema.researchPlans.id,
    planVersionId: schema.researchPlanVersions.id,
    contentHash: schema.researchPlanVersions.contentHash
  }).from(schema.researchPlans)
    .innerJoin(schema.researchPlanVersions, drizzle.eq(schema.researchPlanVersions.id, schema.researchPlans.currentVersionId))
    .where(drizzle.eq(schema.researchPlans.publicId, approved.plan.id));
  assert.ok(planRow);
  const pending = await store.startAgentRun({
    userId: identities[1]!.id,
    requestKey: randomUUID(),
    sessionId: `bound-active-${marker}`,
    goal: "撤权后不得继续处理的论文正文",
    plannedTools: ["homeSearch"],
    researchContext: {
      projectId: project.id,
      manuscriptId: manuscriptCreated.id,
      inputRevisionId: manuscript.currentRevision.id,
      sourceSnapshotIds: [],
      approvedPlan: planRow
    }
  });
  runIds.push(pending.row.id);
  assert.equal(await store.claimAgentLease(pending.row.id, "revocation-test-worker", 60_000), true);
  const running = await store.findAgentRunById(pending.row.id);
  assert.ok(running);
  const runningStep = await store.beginAgentStep({
    run: running!,
    owner: "revocation-test-worker",
    kind: "tool",
    actionName: "homeSearch",
    actionHash: "a".repeat(64)
  });

  const downgraded = await owner.researchProjects.members.updateRole({
    projectId: project.id,
    memberId: editorMember.id,
    role: "viewer"
  });
  assert.equal(downgraded.cancelledRunCount, 1);
  const [cancelledRun] = await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, pending.row.id));
  assert.equal(cancelledRun.status, "cancelled");
  assert.equal(cancelledRun.terminationReason, "access_revoked");
  assert.equal(cancelledRun.errorCategory, "authorization_revoked");
  assert.equal(cancelledRun.leaseOwner, null);
  assert.equal(cancelledRun.answer, null);
  const [cancelledStep] = await db.select().from(schema.agentRunSteps).where(drizzle.eq(schema.agentRunSteps.id, runningStep.id));
  assert.equal(cancelledStep.status, "cancelled");
  assert.equal(cancelledStep.errorCategory, "authorization_revoked");
  const terminalEvents = await db.select().from(schema.agentRunEvents)
    .where(drizzle.and(
      drizzle.eq(schema.agentRunEvents.runId, pending.row.id),
      drizzle.inArray(schema.agentRunEvents.eventType, ["status", "done"])
    ));
  assert.ok(terminalEvents.some((event) => (event.payload as { terminationReason?: string }).terminationReason === "access_revoked"));
  assert.equal((await editor.agentRuns.status({ id: completed.run.id })).run.status, "completed", "降为只读后仍可查看已完成历史");
  assert.equal((await editor.agentRuns.status({ id: pending.row.publicId })).run.status, "cancelled");
  await expectCode(editor.agentRuns.cancel({ id: pending.row.publicId }), "FORBIDDEN");
  await expectCode(editor.researchPlans.startRun({
    projectId: project.id,
    planId: approved.plan.id,
    planVersionId: approved.plan.currentVersion.id,
    contentHash: approved.plan.currentVersion.contentHash,
    requestKey: randomUUID(),
    sessionId: `viewer-bypass-${marker}`,
    sourceSnapshotIds: []
  }), "FORBIDDEN");
  assert.equal((await store.recoverableAgentRunIds(100)).includes(pending.row.id), false);

  await owner.researchProjects.members.updateRole({ projectId: project.id, memberId: editorMember.id, role: "editor" });
  const pendingAfterPromotion = await store.startAgentRun({
    userId: identities[1]!.id,
    requestKey: randomUUID(),
    sessionId: `bound-remove-${marker}`,
    goal: "成员移除后不得出现在列表中的论文任务",
    plannedTools: ["homeSearch"],
    researchContext: {
      projectId: project.id,
      manuscriptId: manuscriptCreated.id,
      inputRevisionId: manuscript.currentRevision.id,
      sourceSnapshotIds: [],
      approvedPlan: planRow
    }
  });
  runIds.push(pendingAfterPromotion.row.id);
  let releaseTool!: () => void;
  const toolRelease = new Promise<void>((resolve) => { releaseTool = resolve; });
  let signalToolStarted!: () => void;
  const toolStarted = new Promise<void>((resolve) => { signalToolStarted = resolve; });
  const revokedOutputSentinel = `REVOKED_WORKER_OUTPUT_${marker}`;
  const execution = agentLoop.executeAgentRun(pendingAfterPromotion.row.id, {
    owner: `revocation-race-${marker}`,
    leaseMs: 60_000,
    beforePlanNode: async () => {
      signalToolStarted();
      await toolRelease;
    }
  });
  await toolStarted;
  const removed = await owner.researchProjects.members.remove({ projectId: project.id, memberId: editorMember.id });
  assert.equal(removed.cancelledRunCount, 1);
  releaseTool();
  await execution;
  const [removedRun] = await db.select().from(schema.agentRuns)
    .where(drizzle.eq(schema.agentRuns.id, pendingAfterPromotion.row.id));
  assert.equal(removedRun.status, "cancelled");
  assert.equal(removedRun.terminationReason, "access_revoked");
  assert.equal(removedRun.answer, null, "撤权前已启动的 Worker 不得在撤权后回写答案");
  const removedRunEvents = await db.select().from(schema.agentRunEvents)
    .where(drizzle.eq(schema.agentRunEvents.runId, pendingAfterPromotion.row.id));
  assert.ok(!removedRunEvents.some((event) => event.eventType === "replace"), "撤权竞态不得产生正文替换事件");
  assert.ok(!JSON.stringify(removedRunEvents).includes(revokedOutputSentinel), "撤权后的工具结果不得进入事件流");
  assert.equal((await store.recoverableAgentRunIds(100)).includes(pendingAfterPromotion.row.id), false);
  await expectCode(store.startAgentRun({
    userId: identities[1]!.id,
    requestKey: pendingAfterPromotion.row.requestKey,
    sessionId: pendingAfterPromotion.row.sessionId,
    goal: pendingAfterPromotion.row.goal,
    plannedTools: ["homeSearch"],
    researchContext: {
      projectId: project.id,
      manuscriptId: manuscriptCreated.id,
      inputRevisionId: manuscript.currentRevision.id,
      sourceSnapshotIds: [],
      approvedPlan: planRow
    }
  }), "NOT_FOUND");
  await expectCode(editor.agentRuns.status({ id: completed.run.id }), "NOT_FOUND");
  await expectCode(editor.agentRuns.events({ id: completed.run.id, afterId: 0, limit: 20 }), "NOT_FOUND");
  await expectCode(editor.agentRuns.cancel({ id: pendingAfterPromotion.row.publicId }), "NOT_FOUND");
  const removedStatusResponse = await transport.request(queryUrl("agentRuns.status", { id: completed.run.id }), {
    headers: transportHeaders
  });
  assert.equal(removedStatusResponse.status, 404, "真实 tRPC query 在成员移除后必须返回 404");
  const removedListResponse = await transport.request(queryUrl("agentRuns.list", { limit: 50 }), {
    headers: transportHeaders
  });
  assert.equal(removedListResponse.status, 200);
  const removedListBody = await removedListResponse.text();
  assert.ok(!removedListBody.includes(completed.run.id));
  assert.ok(!removedListBody.includes(pendingAfterPromotion.row.publicId));
  assert.ok(!removedListBody.includes("成员移除后不得出现在列表中的论文任务"));
  const afterRemovalList = await editor.agentRuns.list({ limit: 50 });
  assert.ok(afterRemovalList.items.some((item) => item.id === unbound.run.id), "无项目绑定的本人任务仍可见");
  assert.ok(!afterRemovalList.items.some((item) => item.id === completed.run.id || item.id === pendingAfterPromotion.row.publicId),
    "移除成员后全部绑定任务必须从列表消失");
  await expectCode(outsider.agentRuns.status({ id: completed.run.id }), "NOT_FOUND");

  const audits = await db.select().from(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
  const serializedAudits = JSON.stringify(audits);
  assert.ok(!serializedAudits.includes("撤权后不得继续处理的论文正文"), "撤权审计不得记录目标、正文或回答");
  assert.ok(audits.some((audit) => audit.action === "research_project.member_role_update"));
  assert.ok(audits.some((audit) => audit.action === "research_project.member_remove"));
});
