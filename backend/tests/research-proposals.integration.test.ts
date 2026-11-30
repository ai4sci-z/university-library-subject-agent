import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("待审建议、人工决策、历史恢复与 Agent 冻结版本形成持久闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "Proposal 集成测试只能运行在隔离库");
  const [{ appRouter }, trpcModule, auth, { db, pool }, schema, drizzle, store] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/trpc.ts"),
    import("../src/api/auth.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/agent-run-store.ts")
  ]);
  const ownerId = 982_001;
  const editorId = 982_002;
  const viewerId = 982_003;
  const outsiderId = 982_004;
  const adminOutsideId = 982_005;
  const userIds = [ownerId, editorId, viewerId, outsiderId, adminOutsideId];
  const marker = randomUUID();
  const caller = appRouter.createCaller({
    user: { id: ownerId, name: "Proposal 测试用户", role: "user" },
    authMethod: "local", requestId: marker, clientAddressHash: "research-proposal-test"
  });
  const transport = new Hono();
  transport.all("/trpc/*", (context) => fetchRequestHandler({
    endpoint: "/trpc", req: context.req.raw, router: appRouter, createContext: trpcModule.createContext
  }));
  const projectIds: number[] = [];
  const runIds: number[] = [];

  t.after(async () => {
    try {
      if (runIds.length) {
        await db.update(schema.agentRunResearchBindings).set({ outputProposalId: null })
          .where(drizzle.inArray(schema.agentRunResearchBindings.runId, runIds));
      }
      if (projectIds.length) {
        const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts)
          .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        const manuscriptIds = manuscripts.map((row) => row.id);
        if (manuscriptIds.length) {
          const proposals = await db.select({ id: schema.manuscriptProposals.id }).from(schema.manuscriptProposals)
            .where(drizzle.inArray(schema.manuscriptProposals.manuscriptId, manuscriptIds));
          if (proposals.length) {
            await db.delete(schema.manuscriptProposalSections)
              .where(drizzle.inArray(schema.manuscriptProposalSections.proposalId, proposals.map((row) => row.id)));
            await db.delete(schema.manuscriptProposals)
              .where(drizzle.inArray(schema.manuscriptProposals.id, proposals.map((row) => row.id)));
          }
          if (runIds.length) {
            await db.delete(schema.agentRunCommands).where(drizzle.inArray(schema.agentRunCommands.runId, runIds));
            await db.delete(schema.researchPlanNodeRuns).where(drizzle.inArray(schema.researchPlanNodeRuns.runId, runIds));
            await db.delete(schema.agentRunResearchSources).where(drizzle.inArray(schema.agentRunResearchSources.runId, runIds));
            await db.delete(schema.agentRunResearchBindings).where(drizzle.inArray(schema.agentRunResearchBindings.runId, runIds));
          }
          const plans = await db.select({ id: schema.researchPlans.id }).from(schema.researchPlans)
            .where(drizzle.inArray(schema.researchPlans.projectId, projectIds));
          if (plans.length) {
            const planIds = plans.map((row) => row.id);
            await db.update(schema.researchPlans).set({ currentVersionId: null })
              .where(drizzle.inArray(schema.researchPlans.id, planIds));
            await db.delete(schema.researchPlanVersions).where(drizzle.inArray(schema.researchPlanVersions.planId, planIds));
            await db.delete(schema.researchPlans).where(drizzle.inArray(schema.researchPlans.id, planIds));
          }
          await db.delete(schema.manuscriptSections).where(drizzle.inArray(schema.manuscriptSections.manuscriptId, manuscriptIds));
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
          const revisions = await db.select({ id: schema.manuscriptRevisions.id }).from(schema.manuscriptRevisions)
            .where(drizzle.inArray(schema.manuscriptRevisions.manuscriptId, manuscriptIds)).orderBy(drizzle.desc(schema.manuscriptRevisions.id));
          for (const revision of revisions) await db.delete(schema.manuscriptRevisions).where(drizzle.eq(schema.manuscriptRevisions.id, revision.id));
          await db.delete(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
        }
      }
      if (runIds.length) {
        await db.delete(schema.agentRunEvents).where(drizzle.inArray(schema.agentRunEvents.runId, runIds));
        await db.delete(schema.agentRunSteps).where(drizzle.inArray(schema.agentRunSteps.runId, runIds));
        await db.delete(schema.agentRuns).where(drizzle.inArray(schema.agentRuns.id, runIds));
      }
      if (projectIds.length) {
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
      await db.delete(schema.localUsers).where(drizzle.eq(schema.localUsers.userId, ownerId));
    } finally {
      await removeResearchTestUsers(userIds);
      await pool.end();
    }
  });

  await seedResearchTestUsers(userIds.map((id) => ({ id })));
  await db.insert(schema.localUsers).values({
    userId: ownerId,
    username: `proposal-${marker}`,
    displayName: "Proposal 测试用户",
    email: `proposal-${marker}@example.invalid`,
    role: "user",
    passwordHash: "integration-test-not-a-login-secret",
    status: "active",
    sessionVersion: 1,
    emailVerifiedAt: new Date()
  });
  const token = await auth.signToken(ownerId, "user", "Proposal 测试用户", 1);
  const post = (procedure: string, input: unknown, authenticated = true) => transport.request(`http://localhost/trpc/${procedure}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authenticated ? { "x-local-auth-token": token } : {})
    },
    body: JSON.stringify(input)
  });
  const project = await caller.researchProjects.create({ title: `Proposal-${marker}` });
  projectIds.push(project.id);
  await db.insert(schema.projectMembers).values([
    { projectId: project.id, userId: editorId, role: "editor" },
    { projectId: project.id, userId: viewerId, role: "viewer" }
  ]);
  const proposalCaller = (id: number, role: "user" | "admin" = "user") => appRouter.createCaller({
    user: { id, name: `Proposal 角色 ${id}`, role }, authMethod: "local" as const,
    requestId: `${marker}-${id}`, clientAddressHash: "research-proposal-role-test"
  });
  const editor = proposalCaller(editorId);
  const viewer = proposalCaller(viewerId);
  const outsider = proposalCaller(outsiderId);
  const adminOutside = proposalCaller(adminOutsideId, "admin");
  const created = await caller.researchManuscripts.create({ projectId: project.id, title: "持久待审文稿", firstHeading: "引言" });
  const v1 = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
  assert.ok(v1);
  const sectionKey = v1.sections[0].sectionKey;

  const rejectedKey = randomUUID();
  const rejectedCreated = await caller.researchProposals.create({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: v1.currentRevision.id,
    requestKey: rejectedKey,
    title: "应拒绝的候选",
    sections: [{ sectionKey, heading: "引言", level: 1, content: "这段内容只进入待审区。" }]
  });
  const rejectedReplay = await caller.researchProposals.create({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: v1.currentRevision.id,
    requestKey: rejectedKey,
    title: "应拒绝的候选",
    sections: [{ sectionKey, heading: "引言", level: 1, content: "这段内容只进入待审区。" }]
  });
  assert.equal(rejectedReplay.proposal.id, rejectedCreated.proposal.id);
  assert.equal(rejectedReplay.idempotent, true);
  await assert.rejects(caller.researchProposals.create({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: v1.currentRevision.id,
    requestKey: rejectedKey,
    title: "同一键不能换标题",
    sections: [{ sectionKey, heading: "引言", level: 1, content: "这段内容只进入待审区。" }]
  }), /同一请求标识不能用于不同/);
  assert.equal((await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id }))?.currentRevision.id, v1.currentRevision.id, "创建建议不得移动当前版本");
  const persisted = await caller.researchProposals.list({ projectId: project.id, manuscriptId: created.id, limit: 50 });
  assert.ok(persisted.items.some((item) => item.id === rejectedCreated.proposal.id));
  const rejectedDetail = await caller.researchProposals.byId({ projectId: project.id, manuscriptId: created.id, proposalId: rejectedCreated.proposal.id });
  assert.equal(rejectedDetail.diff.summary.modified, 1);
  assert.equal(rejectedDetail.diff.sections[0].after?.content, "这段内容只进入待审区。");
  const rejectDecision = randomUUID();
  const rejected = await caller.researchProposals.reject({
    projectId: project.id,
    manuscriptId: created.id,
    proposalId: rejectedCreated.proposal.id,
    proposalVersion: rejectedCreated.proposal.version,
    decisionKey: rejectDecision,
    reviewNote: "论证不足，保留记录但不进入正文"
  });
  const rejectedAgain = await caller.researchProposals.reject({
    projectId: project.id,
    manuscriptId: created.id,
    proposalId: rejectedCreated.proposal.id,
    proposalVersion: rejectedCreated.proposal.version,
    decisionKey: rejectDecision,
    reviewNote: "响应丢失后的重放"
  });
  assert.equal(rejected.proposal.status, "rejected");
  assert.equal(rejectedAgain.idempotent, true);
  assert.equal((await caller.researchManuscripts.history({ projectId: project.id, manuscriptId: created.id })).items.length, 1, "拒绝不得创建 revision");

  const acceptedCreated = await caller.researchProposals.create({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: v1.currentRevision.id,
    requestKey: randomUUID(),
    title: "接受候选",
    summary: "补全研究问题",
    sections: [{ sectionKey, heading: "引言", level: 1, content: "这是经人工接受后才进入正文的 v2。" }]
  });
  const acceptDecision = randomUUID();
  const accepted = await caller.researchProposals.accept({
    projectId: project.id,
    manuscriptId: created.id,
    proposalId: acceptedCreated.proposal.id,
    proposalVersion: acceptedCreated.proposal.version,
    manuscriptVersion: v1.version,
    decisionKey: acceptDecision,
    reviewNote: "通过"
  });
  const acceptedAgain = await caller.researchProposals.accept({
    projectId: project.id,
    manuscriptId: created.id,
    proposalId: acceptedCreated.proposal.id,
    proposalVersion: acceptedCreated.proposal.version,
    manuscriptVersion: v1.version,
    decisionKey: acceptDecision
  });
  assert.equal(accepted.revision.revisionNo, 2);
  assert.equal(acceptedAgain.revision.id, accepted.revision.id);
  assert.equal(acceptedAgain.idempotent, true);

  const v2 = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
  assert.ok(v2);
  const raceInputs = ["竞争建议 A", "竞争建议 B"];
  const raceProposals = await Promise.all(raceInputs.map((content) => caller.researchProposals.create({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: v2.currentRevision.id,
    requestKey: randomUUID(),
    title: content,
    sections: [{ sectionKey, heading: "引言", level: 1, content }]
  })));
  const raced = await Promise.allSettled(raceProposals.map((item) => caller.researchProposals.accept({
    projectId: project.id,
    manuscriptId: created.id,
    proposalId: item.proposal.id,
    proposalVersion: item.proposal.version,
    manuscriptVersion: v2.version,
    decisionKey: randomUUID()
  })));
  assert.equal(raced.filter((item) => item.status === "fulfilled").length, 1, "同基线并发接受只能一个成功");
  assert.equal(raced.filter((item) => item.status === "rejected").length, 1);
  const raceLoser = raceProposals.find((item) => !raced.some((result, index) => result.status === "fulfilled" && raceProposals[index].proposal.id === item.proposal.id));
  assert.ok(raceLoser);
  const loserDetail = await caller.researchProposals.byId({ projectId: project.id, manuscriptId: created.id, proposalId: raceLoser!.proposal.id });
  assert.equal(loserDetail.proposal.status, "pending", "冲突建议必须保留");
  assert.equal(loserDetail.stale, true);

  const beforeRestore = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
  assert.ok(beforeRestore);
  const restore = await caller.researchProposals.restoreAsProposal({
    projectId: project.id,
    manuscriptId: created.id,
    targetRevisionId: v1.currentRevision.id,
    requestKey: randomUUID()
  });
  assert.equal(restore.proposal.proposalKind, "restore");
  assert.equal(restore.proposal.sourceRevisionId, v1.currentRevision.id);
  assert.equal((await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id }))?.currentRevision.id, beforeRestore.currentRevision.id, "恢复也必须先形成建议");
  const restored = await caller.researchProposals.accept({
    projectId: project.id,
    manuscriptId: created.id,
    proposalId: restore.proposal.id,
    proposalVersion: restore.proposal.version,
    manuscriptVersion: beforeRestore.version,
    decisionKey: randomUUID()
  });
  assert.equal(restored.revision.revisionNo, beforeRestore.currentRevision.revisionNo + 1);
  assert.equal(restored.revision.contentHash, v1.currentRevision.contentHash, "恢复旧正文允许内容哈希重复");
  assert.notEqual(restored.revision.id, v1.currentRevision.id, "恢复必须创建新 revision，不能倒退指针");

  const frozen = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
  assert.ok(frozen);
  const agentRequestKey = randomUUID();
  const planDraft = await caller.researchPlans.create({
    projectId: project.id,
    manuscriptId: created.id,
    manuscriptVersion: frozen.version,
    inputRevisionId: frozen.currentRevision.id,
    requestKey: randomUUID(),
    title: "Agent 输出：补写研究目的",
    objective: "为引言补写一句可审阅的研究目的",
    constraints: [],
    sourceRequirements: []
  });
  const approvedPlan = await caller.researchPlans.decide({
    projectId: project.id,
    planId: planDraft.plan.id,
    planVersionId: planDraft.plan.currentVersion.id,
    contentHash: planDraft.plan.currentVersion.contentHash,
    decision: "approve",
    decisionKey: randomUUID()
  });
  const agentStarted = await caller.researchPlans.startRun({
    projectId: project.id,
    planId: approvedPlan.plan.id,
    planVersionId: approvedPlan.plan.currentVersion.id,
    contentHash: approvedPlan.plan.currentVersion.contentHash,
    requestKey: agentRequestKey,
    sessionId: `proposal-agent-${marker}`,
    sourceSnapshotIds: []
  });
  const internalRun = await store.findOwnedAgentRun(agentStarted.run.id, ownerId);
  assert.ok(internalRun);
  runIds.push(internalRun!.id);
  let agentStatus = await caller.agentRuns.status({ id: agentStarted.run.id });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    agentStatus = await caller.agentRuns.status({ id: agentStarted.run.id });
    if (agentStatus.run.status === "waiting_for_user") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const gate = agentStatus.run.planNodes.find((node) => node.status === "waiting_for_user");
  assert.ok(gate?.approvalContext);
  await caller.agentRuns.decideNode({
    id: agentStarted.run.id, nodeId: gate!.id, decision: "approve", requestKey: randomUUID(),
    expectedRunVersion: agentStatus.run.version, expectedNodeVersion: gate!.version,
    approvalHash: gate!.approvalContext!.approvalHash
  });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    agentStatus = await caller.agentRuns.status({ id: agentStarted.run.id });
    if (["completed", "failed", "cancelled"].includes(agentStatus.run.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const finishedRun = agentStatus;
  assert.equal(finishedRun.run.status, "completed");
  assert.equal(finishedRun.run.researchContext?.inputRevisionId, frozen.currentRevision.id);
  assert.equal(finishedRun.run.researchContext?.outputProposalId, null);
  await assert.rejects(caller.agentRuns.start({
    requestKey: agentRequestKey,
    sessionId: `proposal-agent-${marker}`,
    goal: "同一请求键不得换成另一目标"
  }), /同一请求标识不能用于不同/);

  await assert.rejects(caller.researchProposals.create({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: frozen.currentRevision.id,
    requestKey: randomUUID(),
    title: "伪造 Agent 来源应被 strict 输入拒绝",
    agentRunPublicId: agentStarted.run.id,
    sections: [{ sectionKey, heading: "引言", level: 1, content: "浏览器伪造的 Agent 正文" }]
  } as never), /Unrecognized key|输入|invalid/i);

  const agentProposalInput = {
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: frozen.currentRevision.id,
    requestKey: randomUUID(),
    title: "Agent 输出：补写研究目的",
    agentRunPublicId: agentStarted.run.id,
    targetSectionKey: sectionKey
  };
  const proposalCountBeforeTransport = await db.select({ count: drizzle.count() }).from(schema.manuscriptProposals)
    .where(drizzle.eq(schema.manuscriptProposals.manuscriptId, created.id));
  const anonymousAgentProposal = await post("researchProposals.createFromAgentRun", agentProposalInput, false);
  assert.equal(anonymousAgentProposal.status, 401);
  const injectedAgentProposal = await post("researchProposals.createFromAgentRun", {
    ...agentProposalInput,
    requestKey: randomUUID(),
    sections: [{ sectionKey, content: "浏览器试图覆盖服务端 Agent 输出" }],
    modelAlias: "browser-controlled-model",
    createdBy: ownerId
  });
  assert.equal(injectedAgentProposal.status, 400, "真实 tRPC 传输必须拒绝 Agent 正文与 provenance mass assignment");
  const proposalCountAfterRejections = await db.select({ count: drizzle.count() }).from(schema.manuscriptProposals)
    .where(drizzle.eq(schema.manuscriptProposals.manuscriptId, created.id));
  assert.deepEqual(proposalCountAfterRejections, proposalCountBeforeTransport, "传输层拒绝不得创建 proposal");
  const expectCode = async (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });
  await expectCode(editor.researchProposals.createFromAgentRun({ ...agentProposalInput, requestKey: randomUUID() }), "NOT_FOUND");
  await expectCode(viewer.researchProposals.createFromAgentRun({ ...agentProposalInput, requestKey: randomUUID() }), "FORBIDDEN");
  await expectCode(outsider.researchProposals.createFromAgentRun({ ...agentProposalInput, requestKey: randomUUID() }), "NOT_FOUND");
  await expectCode(adminOutside.researchProposals.createFromAgentRun({ ...agentProposalInput, requestKey: randomUUID() }), "NOT_FOUND");
  const proposalCountAfterRoleRejections = await db.select({ count: drizzle.count() }).from(schema.manuscriptProposals)
    .where(drizzle.eq(schema.manuscriptProposals.manuscriptId, created.id));
  assert.deepEqual(proposalCountAfterRoleRejections, proposalCountBeforeTransport, "角色拒绝不得创建 proposal");
  const agentProposalResponse = await post("researchProposals.createFromAgentRun", agentProposalInput);
  assert.equal(agentProposalResponse.status, 200);
  const agentProposalPayload = await agentProposalResponse.json() as {
    result?: { data?: { proposal?: { id: number; proposalKind: string }; idempotent?: boolean } };
  };
  assert.ok(agentProposalPayload.result?.data?.proposal);
  const agentProposal = agentProposalPayload.result!.data!;
  assert.equal(agentProposal.proposal.proposalKind, "agent");
  const agentDetail = await caller.researchProposals.byId({
    projectId: project.id,
    manuscriptId: created.id,
    proposalId: agentProposal.proposal.id
  });
  assert.equal(agentDetail.proposedSections[0]?.content, finishedRun.run.answer, "Agent 建议正文必须由服务端从绑定 run 派生");
  const serializedAgentDetail = JSON.stringify(agentDetail);
  for (const forbidden of ["requestKey", "requestHash", "decisionKey", "createdBy", "reviewedBy", "agentRunId"]) {
    assert.equal(serializedAgentDetail.includes(forbidden), false, `proposal DTO 不得暴露 ${forbidden}`);
  }
  const boundAfter = await caller.agentRuns.status({ id: agentStarted.run.id });
  assert.equal(boundAfter.run.researchContext?.outputProposalId, agentProposal.proposal.id);
  const headAfterAgent = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
  assert.equal(headAfterAgent?.currentRevision.id, frozen.currentRevision.id, "Agent 只能生成 proposal，不能直接移动当前 revision");

  const audits = await db.select().from(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, ownerId));
  assert.ok(audits.some((row) => row.action === "research_proposal.accept"));
  assert.ok(audits.some((row) => row.action === "research_proposal.reject"));
  assert.ok(audits.some((row) => row.action === "research_proposal.restore_create"));
  assert.ok(!JSON.stringify(audits).includes("这段内容只进入待审区"), "审计不得保存提案正文");

  await caller.researchProjects.archive({ projectId: project.id, version: project.version });
  await expectCode(caller.researchProposals.createFromAgentRun({ ...agentProposalInput, requestKey: randomUUID() }), "CONFLICT");
});
