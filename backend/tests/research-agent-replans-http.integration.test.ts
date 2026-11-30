import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function collectKeys(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => collectKeys(item, output));
  else if (value && typeof value === "object") Object.entries(value).forEach(([key, item]) => {
    output.add(key);
    collectKeys(item, output);
  });
  return output;
}

async function responseData<T>(response: Response): Promise<{ payload: unknown; data: T }> {
  const payload: unknown = JSON.parse(await response.text());
  const result = payload && typeof payload === "object" ? (payload as { result?: { data?: T } }).result : undefined;
  assert.ok(result && "data" in result);
  return { payload, data: result.data as T };
}

test("真实 tRPC 传输对运行中 replan 做逐对象授权、严格输入、幂等 CAS 与安全 DTO", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "replan HTTP 测试只能运行在隔离库");
  const [{ appRouter }, trpcModule, auth, store, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"), import("../src/trpc.ts"), import("../src/api/auth.ts"),
    import("../src/lib/agent-run-store.ts"), import("../src/db/client.ts"),
    import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const dynamicSchema = schema as Record<string, unknown>;
  const replanTable = dynamicSchema.agentRunReplans as typeof schema.agentRuns | undefined;
  const replanNodeTable = dynamicSchema.agentRunReplanNodes as typeof schema.agentRuns | undefined;
  assert.ok(replanTable && replanNodeTable, "P0-06 必须导出 agentRunReplans/agentRunReplanNodes");
  for (const procedure of ["agentRuns.proposeReplan", "agentRuns.replans", "agentRuns.decideReplan"]) {
    assert.ok(appRouter._def.procedures[procedure], `${procedure} 尚未挂载`);
  }

  const marker = randomUUID();
  const identities = {
    owner: { id: 989_811, name: "Replan 甲所有者", role: "user" as const },
    creator: { id: 989_812, name: "Replan 创建者", role: "user" as const },
    collaborator: { id: 989_813, name: "Replan 同项目编辑", role: "user" as const },
    outsider: { id: 989_814, name: "Replan 外部用户", role: "user" as const },
    adminOutside: { id: 989_815, name: "Replan 外部管理员", role: "admin" as const },
    ownerB: { id: 989_816, name: "Replan 乙所有者", role: "user" as const }
  };
  const userIds = Object.values(identities).map((identity) => identity.id);
  const projectIds: number[] = [];
  const previousPlannerMode = process.env.RESEARCH_PLANNER_MODE;
  process.env.RESEARCH_PLANNER_MODE = "deterministic";

  const app = new Hono();
  app.all("/trpc/*", (context) => fetchRequestHandler({
    endpoint: "/trpc", req: context.req.raw, router: appRouter, createContext: trpcModule.createContext
  }));
  app.onError((_error, context) => context.json({ message: "服务器处理请求失败" }, 500));

  t.after(async () => {
    try {
      const runs = await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns)
        .where(drizzle.inArray(schema.agentRuns.userId, userIds));
      const runIds = runs.map((row) => row.id);
      if (runIds.length) {
        const unsafeDb = db as unknown as { delete: (table: unknown) => { where: (condition: unknown) => Promise<unknown> } };
        const replanNodes = replanNodeTable as unknown as { runId: unknown };
        const replans = replanTable as unknown as { runId: unknown };
        await db.update(schema.agentRunResearchBindings).set({ outputProposalId: null })
          .where(drizzle.inArray(schema.agentRunResearchBindings.runId, runIds));
        await db.delete(schema.agentRunCommands).where(drizzle.inArray(schema.agentRunCommands.runId, runIds));
        await unsafeDb.delete(replanNodeTable).where(drizzle.inArray(replanNodes.runId as never, runIds));
        await unsafeDb.delete(replanTable).where(drizzle.inArray(replans.runId as never, runIds));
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
          await db.update(schema.researchPlans).set({ currentVersionId: null }).where(drizzle.inArray(schema.researchPlans.id, planIds));
          const versions = await db.select({ id: schema.researchPlanVersions.id }).from(schema.researchPlanVersions)
            .where(drizzle.inArray(schema.researchPlanVersions.planId, planIds))
            .orderBy(drizzle.desc(schema.researchPlanVersions.versionNo));
          for (const version of versions) {
            await db.delete(schema.researchPlanVersions).where(drizzle.eq(schema.researchPlanVersions.id, version.id));
          }
          await db.delete(schema.researchPlans).where(drizzle.inArray(schema.researchPlans.id, planIds));
        }
        const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts)
          .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        for (const manuscript of manuscripts) {
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null })
            .where(drizzle.eq(schema.researchManuscripts.id, manuscript.id));
          await db.delete(schema.manuscriptSections).where(drizzle.eq(schema.manuscriptSections.manuscriptId, manuscript.id));
          await db.delete(schema.manuscriptRevisions).where(drizzle.eq(schema.manuscriptRevisions.manuscriptId, manuscript.id));
        }
        await db.delete(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
      await db.delete(schema.localUsers).where(drizzle.inArray(schema.localUsers.userId, userIds));
      await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds));
    } finally {
      if (previousPlannerMode === undefined) delete process.env.RESEARCH_PLANNER_MODE;
      else process.env.RESEARCH_PLANNER_MODE = previousPlannerMode;
      await pool.end();
    }
  });

  await db.insert(schema.users).values(Object.values(identities).map((identity) => ({
    id: identity.id, name: identity.name, email: `replan-${identity.id}@example.invalid`, role: identity.role
  })));
  await db.insert(schema.localUsers).values(Object.values(identities).map((identity) => ({
    userId: identity.id, username: `replan-${identity.id}-${marker}`, displayName: identity.name,
    email: `replan-${identity.id}@example.invalid`, role: identity.role,
    passwordHash: "integration-test-not-a-login-secret", status: "active" as const,
    sessionVersion: 1, emailVerifiedAt: new Date()
  })));
  const tokens = Object.fromEntries(await Promise.all(Object.entries(identities).map(async ([name, identity]) => [
    name, await auth.signToken(identity.id, identity.role, identity.name, 1)
  ]))) as Record<keyof typeof identities, string>;
  const caller = (identity: (typeof identities)[keyof typeof identities]) => appRouter.createCaller({
    user: identity, authMethod: "local" as const, requestId: `replan-${marker}-${identity.id}`,
    clientAddressHash: "replan-http-test"
  });
  const owner = caller(identities.owner);
  const creator = caller(identities.creator);
  const ownerB = caller(identities.ownerB);

  async function project(ownerCaller: typeof owner, label: string) {
    const created = await ownerCaller.researchProjects.create({ title: `${label}项目-${marker}` });
    projectIds.push(created.id);
    const manuscriptCreated = await ownerCaller.researchManuscripts.create({
      projectId: created.id, title: `${label}论文`, firstHeading: "引言"
    });
    const manuscript = await ownerCaller.researchManuscripts.byId({ projectId: created.id, manuscriptId: manuscriptCreated.id });
    assert.ok(manuscript);
    const draft = await ownerCaller.researchPlans.create({
      projectId: created.id, manuscriptId: manuscriptCreated.id, manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.currentRevision.id, requestKey: randomUUID(), title: `${label}计划`,
      objective: "形成结构化研究文本并完成事实复核", constraints: [], sourceRequirements: []
    });
    await ownerCaller.researchPlans.decide({
      projectId: created.id, planId: draft.plan.id, planVersionId: draft.plan.currentVersion.id,
      contentHash: draft.plan.currentVersion.contentHash, decision: "approve", decisionKey: randomUUID()
    });
    const [lineage] = await db.select({
      planId: schema.researchPlans.id, planVersionId: schema.researchPlanVersions.id,
      contentHash: schema.researchPlanVersions.contentHash
    }).from(schema.researchPlans).innerJoin(schema.researchPlanVersions,
      drizzle.eq(schema.researchPlanVersions.id, schema.researchPlans.currentVersionId))
      .where(drizzle.eq(schema.researchPlans.publicId, draft.plan.id));
    assert.ok(lineage);
    return { id: created.id, version: created.version, manuscriptId: manuscriptCreated.id,
      revisionId: manuscript.currentRevision.id, planPublicId: draft.plan.id, lineage };
  }
  const projectA = await project(owner, "甲");
  await db.insert(schema.projectMembers).values([
    { projectId: projectA.id, userId: identities.creator.id, role: "editor" },
    { projectId: projectA.id, userId: identities.collaborator.id, role: "editor" }
  ]);
  const [creatorMember] = await db.select().from(schema.projectMembers).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, projectA.id),
    drizzle.eq(schema.projectMembers.userId, identities.creator.id)
  ));
  assert.ok(creatorMember);
  const projectB = await project(ownerB, "乙");

  async function pausedRunFor(callerValue: typeof owner, userId: number, projectValue: typeof projectA, label: string) {
    const started = await store.startAgentRun({
      userId, requestKey: randomUUID(), sessionId: `${label}-${marker}`, goal: `${label}任务`, plannedTools: [],
      researchContext: {
        projectId: projectValue.id, manuscriptId: projectValue.manuscriptId, inputRevisionId: projectValue.revisionId,
        sourceSnapshotIds: [], approvedPlan: projectValue.lineage
      }
    });
    await callerValue.agentRuns.pause({
      id: started.row.publicId, expectedRunVersion: started.row.version, requestKey: randomUUID()
    });
    const [row] = await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, started.row.id));
    assert.ok(row && row.status === "paused");
    return { ...started, row };
  }
  const runA = await pausedRunFor(creator, identities.creator.id, projectA, "run-a");
  const wrongRunA = await pausedRunFor(creator, identities.creator.id, projectA, "run-a-wrong");
  const runB = await pausedRunFor(ownerB, identities.ownerB.id, projectB, "run-b");
  const nodesA = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, runA.row.id)).orderBy(schema.researchPlanNodeRuns.ordinal);
  const [wrongNodeA] = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, wrongRunA.row.id)).limit(1);
  const [nodeB] = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, runB.row.id)).limit(1);
  assert.ok(nodesA.length >= 3 && wrongNodeA && nodeB);
  const target = nodesA[1]!;

  const post = (procedure: string, input: unknown, token?: string) => app.request(`http://localhost/trpc/${procedure}`, {
    method: "POST", headers: {
      ...(token ? { "x-local-auth-token": token } : {}), "content-type": "application/json",
      "x-request-id": `replan-http-${randomUUID()}`
    }, body: JSON.stringify(input)
  });
  const get = (procedure: string, input: unknown, token?: string) => app.request(
    `http://localhost/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`,
    { headers: token ? { "x-local-auth-token": token } : {} }
  );

  async function footprint(runId: number) {
    const unsafeDb = db as unknown as { select: (selection?: unknown) => { from: (table: unknown) => {
      where: (condition: unknown) => Promise<unknown[]> } } };
    const replans = replanTable as unknown as { runId: unknown };
    const replanNodes = replanNodeTable as unknown as { runId: unknown };
    return {
      run: await db.select({ status: schema.agentRuns.status, phase: schema.agentRuns.phase,
        version: schema.agentRuns.version, answer: schema.agentRuns.answer }).from(schema.agentRuns)
        .where(drizzle.eq(schema.agentRuns.id, runId)),
      binding: await db.select().from(schema.agentRunResearchBindings)
        .where(drizzle.eq(schema.agentRunResearchBindings.runId, runId)),
      nodes: await db.select({ id: schema.researchPlanNodeRuns.id, planVersionId: schema.researchPlanNodeRuns.planVersionId,
        status: schema.researchPlanNodeRuns.status, version: schema.researchPlanNodeRuns.version,
        outputHash: schema.researchPlanNodeRuns.outputHash }).from(schema.researchPlanNodeRuns)
        .where(drizzle.eq(schema.researchPlanNodeRuns.runId, runId)).orderBy(schema.researchPlanNodeRuns.id),
      replans: await unsafeDb.select().from(replanTable).where(drizzle.eq(replans.runId as never, runId)),
      replanNodes: await unsafeDb.select().from(replanNodeTable).where(drizzle.eq(replanNodes.runId as never, runId)),
      commands: await db.select({ count: drizzle.count() }).from(schema.agentRunCommands)
        .where(drizzle.eq(schema.agentRunCommands.runId, runId)),
      events: await db.select({ count: drizzle.count() }).from(schema.agentRunEvents)
        .where(drizzle.eq(schema.agentRunEvents.runId, runId)),
      audits: await db.select({ count: drizzle.count() }).from(schema.auditLogs)
        .where(drizzle.inArray(schema.auditLogs.actorId, userIds)),
      planVersions: await db.select({ id: schema.researchPlanVersions.id, status: schema.researchPlanVersions.status,
        contentHash: schema.researchPlanVersions.contentHash }).from(schema.researchPlanVersions)
        .where(drizzle.eq(schema.researchPlanVersions.planId, projectA.lineage.planId)).orderBy(schema.researchPlanVersions.id),
      proposals: await db.select({ count: drizzle.count() }).from(schema.manuscriptProposals)
        .where(drizzle.eq(schema.manuscriptProposals.projectId, projectA.id)),
      revisions: await db.select({ count: drizzle.count() }).from(schema.manuscriptRevisions)
        .where(drizzle.eq(schema.manuscriptRevisions.projectId, projectA.id))
    };
  }

  const constraint = `只在证据充分时保留因果表述-${marker}`;
  const proposeInput = {
    id: runA.row.publicId, nodeId: target.publicId, expectedRunVersion: runA.row.version,
    expectedNodeVersion: target.version, requestKey: randomUUID(), constraint
  };
  const beforeDenials = await footprint(runA.row.id);
  assert.equal((await post("agentRuns.proposeReplan", proposeInput)).status, 401);
  for (const [field, value] of Object.entries({
    changedKeys: ["draft"], affectedNodeIds: [target.publicId], model: "forged", provider: "forged",
    output: "forged", budget: { maxTokens: 999999 }, basePlanVersionId: projectA.lineage.planVersionId,
    basePlanContentHash: projectA.lineage.contentHash
  })) {
    assert.equal((await post("agentRuns.proposeReplan", { ...proposeInput, [field]: value }, tokens.creator)).status, 400,
      `严格输入必须拒绝 ${field}`);
  }
  assert.equal((await post("agentRuns.proposeReplan", proposeInput, tokens.owner)).status, 404);
  assert.equal((await post("agentRuns.proposeReplan", proposeInput, tokens.collaborator)).status, 404);
  assert.equal((await post("agentRuns.proposeReplan", proposeInput, tokens.outsider)).status, 404);
  assert.equal((await post("agentRuns.proposeReplan", proposeInput, tokens.adminOutside)).status, 404);
  assert.equal((await post("agentRuns.proposeReplan", { ...proposeInput, id: runB.row.publicId }, tokens.creator)).status, 404);
  assert.equal((await post("agentRuns.proposeReplan", { ...proposeInput, nodeId: wrongNodeA.publicId }, tokens.creator)).status, 404);
  assert.equal((await post("agentRuns.proposeReplan", { ...proposeInput, nodeId: nodeB.publicId }, tokens.creator)).status, 404);
  assert.deepEqual(await footprint(runA.row.id), beforeDenials,
    "匿名、角色、BOLA 与 mass assignment 拒绝后所有运行/计划/文稿对象必须零副作用");

  const proposedResponse = await post("agentRuns.proposeReplan", proposeInput, tokens.creator);
  assert.equal(proposedResponse.status, 200);
  const proposed = await responseData<{
    replan: { id: string; status: string; version: number; scope: "node" | "plan"; targetNodeKey: string | null;
      constraint: string; constraintHash: string; previewHash: string;
      basePlanVersion: { id: string; hash: string }; candidatePlanVersion: { id: string; hash: string };
      nodes: Array<{ nodeId: string; nodeKey: string; title: string; action: "reuse" | "rerun"; direct: boolean }> };
    command?: { id: string; type: string; status: string; idempotent: boolean };
  }>(proposedResponse);
  assert.equal(proposed.data.replan.status, "proposed");
  assert.ok(proposed.data.replan.nodes.some((node) => node.nodeId === target.publicId && node.direct && node.action === "rerun"));
  assert.equal(proposed.data.replan.constraint, constraint, "本人可核对将批准的约束原文");
  assert.equal(proposed.data.replan.scope, "node");
  assert.equal(proposed.data.replan.targetNodeKey, target.nodeKey);
  const forbidden = ["answer", "output", "outputContent", "checkpoint", "leaseOwner", "requestKey",
    "requestHash", "actorId", "safeResult", "reasoningContent", "provider", "model", "internalId"];
  assert.deepEqual(forbidden.filter((key) => collectKeys(proposed.payload).has(key)), []);
  const payloadWithoutConstraint = { ...(proposed.payload as { result: { data: typeof proposed.data } }), result: {
    data: { ...proposed.data, replan: { ...proposed.data.replan, constraint: undefined } }
  } };
  assert.doesNotMatch(JSON.stringify(payloadWithoutConstraint), new RegExp(marker));

  const afterPropose = await footprint(runA.row.id);
  const replay = await post("agentRuns.proposeReplan", proposeInput, tokens.creator);
  assert.equal(replay.status, 200);
  assert.equal((await responseData<typeof proposed.data>(replay)).data.replan.id, proposed.data.replan.id);
  assert.deepEqual(await footprint(runA.row.id), afterPropose, "同 key 重放不得重复 preview/command/event/audit");
  assert.equal((await post("agentRuns.proposeReplan", { ...proposeInput, constraint: `${constraint}-changed` }, tokens.creator)).status, 409);
  assert.equal((await post("agentRuns.proposeReplan", { ...proposeInput, requestKey: randomUUID() }, tokens.creator)).status, 409);
  assert.deepEqual(await footprint(runA.row.id), afterPropose, "同 key 异 payload 与新 key 陈旧 CAS 必须零副作用");

  const listResponse = await get("agentRuns.replans", { id: runA.row.publicId }, tokens.creator);
  assert.equal(listResponse.status, 200);
  const listed = await responseData<{ items: Array<typeof proposed.data.replan> }>(listResponse);
  assert.ok(listed.data.items.some((item) => item.id === proposed.data.replan.id));
  assert.equal(listed.data.items.find((item) => item.id === proposed.data.replan.id)?.constraint, constraint);
  assert.deepEqual(forbidden.filter((key) => collectKeys(listed.payload).has(key)), []);

  const responseB = await post("agentRuns.proposeReplan", {
    id: runB.row.publicId, nodeId: nodeB.publicId, expectedRunVersion: runB.row.version,
    expectedNodeVersion: nodeB.version, requestKey: randomUUID(), constraint: "乙项目独立约束"
  }, tokens.ownerB);
  assert.equal(responseB.status, 200);
  const proposedB = await responseData<typeof proposed.data>(responseB);

  const [currentRun] = await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, runA.row.id));
  assert.ok(currentRun);
  const decideInput = {
    id: runA.row.publicId, replanId: proposed.data.replan.id, decision: "approve" as const,
    expectedRunVersion: currentRun.version, expectedReplanVersion: proposed.data.replan.version,
    previewHash: proposed.data.replan.previewHash, requestKey: randomUUID()
  };
  const beforeDecideDenials = await footprint(runA.row.id);
  assert.equal((await post("agentRuns.decideReplan", decideInput)).status, 401);
  for (const [field, value] of Object.entries({
    changedKeys: ["draft"], affectedNodeIds: [target.publicId], model: "forged", provider: "forged",
    output: "forged", budget: { maxTokens: 999999 }, basePlanVersionId: projectA.lineage.planVersionId
  })) {
    assert.equal((await post("agentRuns.decideReplan", { ...decideInput, [field]: value }, tokens.creator)).status, 400,
      `decide 严格输入必须拒绝 ${field}`);
  }
  assert.equal((await post("agentRuns.decideReplan", { ...decideInput, replanId: randomUUID() }, tokens.creator)).status, 404);
  assert.equal((await post("agentRuns.decideReplan", {
    ...decideInput, replanId: proposedB.data.replan.id
  }, tokens.creator)).status, 404, "跨项目 replanId 置换必须对象不可见");
  assert.equal((await post("agentRuns.decideReplan", decideInput, tokens.owner)).status, 404);
  assert.equal((await post("agentRuns.decideReplan", decideInput, tokens.outsider)).status, 404);
  assert.deepEqual(await footprint(runA.row.id), beforeDecideDenials);

  const approvedResponse = await post("agentRuns.decideReplan", decideInput, tokens.creator);
  assert.equal(approvedResponse.status, 200);
  const approved = await responseData<typeof proposed.data>(approvedResponse);
  assert.equal(approved.data.replan.status, "approved");
  assert.deepEqual(forbidden.filter((key) => collectKeys(approved.payload).has(key)), []);

  const [binding] = await db.select().from(schema.agentRunResearchBindings)
    .where(drizzle.eq(schema.agentRunResearchBindings.runId, runA.row.id));
  const [candidate] = await db.select().from(schema.researchPlanVersions)
    .where(drizzle.eq(schema.researchPlanVersions.publicId, approved.data.replan.candidatePlanVersion.id));
  assert.ok(binding && candidate);
  assert.equal(binding.planVersionId, candidate.id);
  assert.equal(binding.planContentHash, candidate.contentHash);
  const activeNodes = await db.select().from(schema.researchPlanNodeRuns).where(drizzle.and(
    drizzle.eq(schema.researchPlanNodeRuns.runId, runA.row.id),
    drizzle.ne(schema.researchPlanNodeRuns.status, "superseded")
  ));
  assert.ok(activeNodes.length > 0);
  assert.ok(activeNodes.every((node) => node.planVersionId === binding.planVersionId),
    "approve 事务提交后不得存在新旧 plan version 混合的 active nodes");
  const oldNodes = await db.select().from(schema.researchPlanNodeRuns).where(drizzle.and(
    drizzle.eq(schema.researchPlanNodeRuns.runId, runA.row.id),
    drizzle.eq(schema.researchPlanNodeRuns.planVersionId, projectA.lineage.planVersionId)
  ));
  assert.ok(oldNodes.every((node) => node.status === "superseded"));

  const replayDecision = await post("agentRuns.decideReplan", decideInput, tokens.creator);
  assert.equal(replayDecision.status, 200);
  assert.equal((await responseData<typeof approved.data>(replayDecision)).data.replan.id, approved.data.replan.id);
  const afterApprove = await footprint(runA.row.id);
  assert.deepEqual(await footprint(runA.row.id), afterApprove);
  assert.equal((await post("agentRuns.decideReplan", { ...decideInput, decision: "reject", reason: "changed" }, tokens.creator)).status, 409);

  const rejectProject = await project(creator, "拒绝决策");
  const rejectRun = await pausedRunFor(creator, identities.creator.id, rejectProject, "reject-run");
  const [rejectNode] = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, rejectRun.row.id)).limit(1);
  assert.ok(rejectNode);
  const rejectPreviewResponse = await post("agentRuns.proposeReplan", {
    id: rejectRun.row.publicId, nodeId: rejectNode.publicId, expectedRunVersion: rejectRun.row.version,
    expectedNodeVersion: rejectNode.version, requestKey: randomUUID(), constraint: "拒绝决策预览约束"
  }, tokens.creator);
  assert.equal(rejectPreviewResponse.status, 200);
  const rejectPreview = await responseData<typeof proposed.data>(rejectPreviewResponse);
  const [rejectPaused] = await db.select().from(schema.agentRuns)
    .where(drizzle.eq(schema.agentRuns.id, rejectRun.row.id));
  assert.ok(rejectPaused);
  const rejectRequestKey = randomUUID();
  const rejectInput = {
    id: rejectRun.row.publicId, replanId: rejectPreview.data.replan.id, decision: "reject" as const,
    expectedRunVersion: rejectPaused.version, expectedReplanVersion: rejectPreview.data.replan.version,
    previewHash: rejectPreview.data.replan.previewHash, requestKey: rejectRequestKey
  };
  assert.equal((await post("agentRuns.decideReplan", rejectInput, tokens.creator)).status, 400,
    "reject 必须要求受控理由");
  const reasonSentinel = `拒绝理由-${marker}`;
  const rejectedResponse = await post("agentRuns.decideReplan", { ...rejectInput, reason: reasonSentinel }, tokens.creator);
  assert.equal(rejectedResponse.status, 200);
  const rejected = await responseData<typeof proposed.data>(rejectedResponse);
  assert.equal(rejected.data.replan.status, "rejected");
  assert.deepEqual(forbidden.filter((key) => collectKeys(rejected.payload).has(key)), []);
  assert.doesNotMatch(JSON.stringify(rejected.payload), new RegExp(marker), "decision reason 正文不得回显");
  assert.equal((await post("agentRuns.decideReplan", { ...rejectInput, reason: reasonSentinel }, tokens.creator)).status, 200);

  await owner.researchProjects.members.updateRole({ projectId: projectA.id, memberId: creatorMember.id, role: "reviewer" });
  assert.equal((await post("agentRuns.proposeReplan", {
    ...proposeInput, id: wrongRunA.row.publicId, nodeId: wrongNodeA.publicId,
    expectedRunVersion: (await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, wrongRunA.row.id)))[0]!.version,
    expectedNodeVersion: (await db.select().from(schema.researchPlanNodeRuns).where(drizzle.eq(schema.researchPlanNodeRuns.id, wrongNodeA.id)))[0]!.version,
    requestKey: randomUUID()
  }, tokens.creator)).status, 403);
  await owner.researchProjects.members.updateRole({ projectId: projectA.id, memberId: creatorMember.id, role: "editor" });
  await owner.researchProjects.members.updateRole({ projectId: projectA.id, memberId: creatorMember.id, role: "viewer" });
  assert.equal((await post("agentRuns.proposeReplan", {
    id: wrongRunA.row.publicId, nodeId: wrongNodeA.publicId,
    expectedRunVersion: (await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, wrongRunA.row.id)))[0]!.version,
    expectedNodeVersion: (await db.select().from(schema.researchPlanNodeRuns).where(drizzle.eq(schema.researchPlanNodeRuns.id, wrongNodeA.id)))[0]!.version,
    requestKey: randomUUID(), constraint: "viewer denied"
  }, tokens.creator)).status, 403);
  await owner.researchProjects.members.updateRole({ projectId: projectA.id, memberId: creatorMember.id, role: "editor" });
  await owner.researchProjects.members.remove({ projectId: projectA.id, memberId: creatorMember.id });
  assert.equal((await post("agentRuns.proposeReplan", {
    id: wrongRunA.row.publicId, nodeId: wrongNodeA.publicId,
    expectedRunVersion: (await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, wrongRunA.row.id)))[0]!.version,
    expectedNodeVersion: (await db.select().from(schema.researchPlanNodeRuns).where(drizzle.eq(schema.researchPlanNodeRuns.id, wrongNodeA.id)))[0]!.version,
    requestKey: randomUUID(), constraint: "removed denied"
  }, tokens.creator)).status, 404);

  const archivedProject = await project(creator, "归档");
  const archivedRun = await pausedRunFor(creator, identities.creator.id, archivedProject, "archived-run");
  const [archivedNode] = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, archivedRun.row.id)).limit(1);
  await creator.researchProjects.archive({ projectId: archivedProject.id, version: archivedProject.version });
  assert.equal((await post("agentRuns.proposeReplan", {
    id: archivedRun.row.publicId, nodeId: archivedNode!.publicId,
    expectedRunVersion: (await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, archivedRun.row.id)))[0]!.version,
    expectedNodeVersion: (await db.select().from(schema.researchPlanNodeRuns).where(drizzle.eq(schema.researchPlanNodeRuns.id, archivedNode!.id)))[0]!.version,
    requestKey: randomUUID(), constraint: "archived denied"
  }, tokens.creator)).status, 409);
});
