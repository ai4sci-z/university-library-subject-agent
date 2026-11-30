import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function collectKeys(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => collectKeys(item, output));
  else if (value && typeof value === "object") Object.entries(value).forEach(([key, item]) => {
    output.add(key); collectKeys(item, output);
  });
  return output;
}

async function responseData<T>(response: Response): Promise<{ payload: unknown; data: T }> {
  const payload: unknown = JSON.parse(await response.text());
  const result = payload && typeof payload === "object" ? (payload as { result?: { data?: T } }).result : undefined;
  assert.ok(result && "data" in result);
  return { payload, data: result.data as T };
}

test("真实 tRPC 传输严格隔离 Agent 控制命令并对拒绝路径保持零副作用", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "Agent 控制 HTTP 测试只能运行在隔离库");
  const [{ appRouter }, trpcModule, auth, store, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"), import("../src/trpc.ts"), import("../src/api/auth.ts"),
    import("../src/lib/agent-run-store.ts"), import("../src/db/client.ts"),
    import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const identities = {
    owner: { id: 989_711, name: "Agent 控制甲所有者", role: "user" as const },
    creator: { id: 989_712, name: "Agent 控制创建者", role: "user" as const },
    collaborator: { id: 989_713, name: "Agent 控制同项目编辑", role: "user" as const },
    outsider: { id: 989_714, name: "Agent 控制外部用户", role: "user" as const },
    adminOutside: { id: 989_715, name: "Agent 控制外部管理员", role: "admin" as const },
    ownerB: { id: 989_716, name: "Agent 控制乙所有者", role: "user" as const }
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
          await db.update(schema.researchPlans).set({ currentVersionId: null }).where(drizzle.inArray(schema.researchPlans.id, planIds));
          await db.delete(schema.researchPlanVersions).where(drizzle.inArray(schema.researchPlanVersions.planId, planIds));
          await db.delete(schema.researchPlans).where(drizzle.inArray(schema.researchPlans.id, planIds));
        }
        const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts)
          .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        for (const manuscript of manuscripts) {
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(drizzle.eq(schema.researchManuscripts.id, manuscript.id));
          await db.delete(schema.manuscriptSections).where(drizzle.eq(schema.manuscriptSections.manuscriptId, manuscript.id));
          await db.delete(schema.manuscriptProposals).where(drizzle.eq(schema.manuscriptProposals.manuscriptId, manuscript.id));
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
    id: identity.id, name: identity.name, email: `agent-controls-${identity.id}@example.invalid`, role: identity.role
  })));
  await db.insert(schema.localUsers).values(Object.values(identities).map((identity) => ({
    userId: identity.id, username: `agent-controls-${identity.id}-${marker}`,
    displayName: identity.name, email: `agent-controls-${identity.id}@example.invalid`,
    role: identity.role, passwordHash: "integration-test-not-a-login-secret",
    status: "active" as const, sessionVersion: 1, emailVerifiedAt: new Date()
  })));
  const tokens = Object.fromEntries(await Promise.all(Object.entries(identities).map(async ([name, identity]) => [
    name, await auth.signToken(identity.id, identity.role, identity.name, 1)
  ]))) as Record<keyof typeof identities, string>;
  const caller = (identity: (typeof identities)[keyof typeof identities]) => appRouter.createCaller({
    user: identity, authMethod: "local" as const, requestId: `controls-${marker}-${identity.id}`,
    clientAddressHash: "agent-control-http-test"
  });
  const owner = caller(identities.owner);
  const creator = caller(identities.creator);

  async function project(ownerCaller: typeof owner, ownerId: number, label: string) {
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
    return { id: created.id, ownerId, manuscriptId: manuscriptCreated.id, revisionId: manuscript.currentRevision.id, lineage };
  }
  const projectA = await project(owner, identities.owner.id, "甲");
  await db.insert(schema.projectMembers).values([
    { projectId: projectA.id, userId: identities.creator.id, role: "editor" },
    { projectId: projectA.id, userId: identities.collaborator.id, role: "editor" }
  ]);
  const ownerBCaller = caller(identities.ownerB);
  const projectB = await project(ownerBCaller, identities.ownerB.id, "乙");

  async function runFor(userId: number, projectValue: typeof projectA, label: string) {
    return store.startAgentRun({
      userId, requestKey: randomUUID(), sessionId: `${label}-${marker}`, goal: `${label}任务`, plannedTools: [],
      researchContext: {
        projectId: projectValue.id, manuscriptId: projectValue.manuscriptId, inputRevisionId: projectValue.revisionId,
        sourceSnapshotIds: [], approvedPlan: projectValue.lineage
      }
    });
  }
  const runA = await runFor(identities.creator.id, projectA, "http-a");
  const wrongRunA = await runFor(identities.creator.id, projectA, "http-a-wrong");
  const runB = await runFor(identities.ownerB.id, projectB, "http-b");
  const [wrongNodeA] = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, wrongRunA.row.id)).orderBy(schema.researchPlanNodeRuns.ordinal).limit(1);
  const [nodeB] = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, runB.row.id)).orderBy(schema.researchPlanNodeRuns.ordinal).limit(1);
  assert.ok(wrongNodeA && nodeB);

  const post = (procedure: string, input: unknown, token?: string) => app.request(`http://localhost/trpc/${procedure}`, {
    method: "POST", headers: {
      ...(token ? { "x-local-auth-token": token } : {}), "content-type": "application/json",
      "x-request-id": `controls-http-${randomUUID()}`
    }, body: JSON.stringify(input)
  });
  async function footprint(runId: number, runPublicId: string, projectId = projectA.id) {
    return {
      run: await db.select({ status: schema.agentRuns.status, phase: schema.agentRuns.phase,
        version: schema.agentRuns.version, answer: schema.agentRuns.answer }).from(schema.agentRuns)
        .where(drizzle.eq(schema.agentRuns.id, runId)),
      nodes: await db.select({ id: schema.researchPlanNodeRuns.id, status: schema.researchPlanNodeRuns.status,
        version: schema.researchPlanNodeRuns.version, outputHash: schema.researchPlanNodeRuns.outputHash })
        .from(schema.researchPlanNodeRuns).where(drizzle.eq(schema.researchPlanNodeRuns.runId, runId))
        .orderBy(schema.researchPlanNodeRuns.ordinal),
      commands: await db.select({ count: drizzle.count() }).from(schema.agentRunCommands)
        .where(drizzle.eq(schema.agentRunCommands.runId, runId)),
      events: await db.select({ count: drizzle.count() }).from(schema.agentRunEvents)
        .where(drizzle.eq(schema.agentRunEvents.runId, runId)),
      audits: await db.select({ count: drizzle.count() }).from(schema.auditLogs)
        .where(drizzle.eq(schema.auditLogs.targetId, runPublicId)),
      proposals: await db.select({ count: drizzle.count() }).from(schema.manuscriptProposals)
        .where(drizzle.eq(schema.manuscriptProposals.projectId, projectId)),
      revisions: await db.select({ count: drizzle.count() }).from(schema.manuscriptRevisions)
        .where(drizzle.eq(schema.manuscriptRevisions.projectId, projectId))
    };
  }

  const pauseReason = `HTTP_REASON_PRIVATE_${marker}`;
  const pauseInput = {
    id: runA.row.publicId, expectedRunVersion: runA.row.version, requestKey: randomUUID(), reason: pauseReason
  };
  const beforeDenials = await footprint(runA.row.id, runA.row.publicId);
  assert.equal((await post("agentRuns.pause", pauseInput)).status, 401);
  assert.equal((await post("agentRuns.pause", { ...pauseInput, actorId: identities.owner.id }, tokens.creator)).status, 400);
  assert.equal((await post("agentRuns.pause", pauseInput, tokens.owner)).status, 404, "同项目 owner 不是 run creator 仍应 404");
  assert.equal((await post("agentRuns.pause", pauseInput, tokens.collaborator)).status, 404);
  assert.equal((await post("agentRuns.pause", pauseInput, tokens.outsider)).status, 404);
  assert.equal((await post("agentRuns.pause", pauseInput, tokens.adminOutside)).status, 404);
  assert.equal((await post("agentRuns.pause", { ...pauseInput, id: runB.row.publicId }, tokens.creator)).status, 404);
  assert.deepEqual(await footprint(runA.row.id, runA.row.publicId), beforeDenials,
    "401/400/同项目错 creator/BOLA/admin-outside 拒绝不得写 command/run/node/event/audit/proposal/revision");

  const pausedResponse = await post("agentRuns.pause", pauseInput, tokens.creator);
  assert.equal(pausedResponse.status, 200);
  const paused = await responseData<{
    run: { id: string; status: string; version: number };
    command: { id: string; type: string; status: string; idempotent: boolean };
  }>(pausedResponse);
  assert.deepEqual({ status: paused.data.run.status, type: paused.data.command.type,
    commandStatus: paused.data.command.status, idempotent: paused.data.command.idempotent },
  { status: "paused", type: "pause", commandStatus: "applied", idempotent: false });
  const forbiddenKeys = ["requestHash", "requestKey", "reason", "safeResult", "actorId", "leaseOwner",
    "leaseExpiresAt", "checkpoint", "pauseReason", "promptVersion", "outputContent", "waitingPayload"];
  const keys = collectKeys(paused.payload);
  assert.deepEqual(forbiddenKeys.filter((key) => keys.has(key)), []);
  assert.doesNotMatch(JSON.stringify(paused.payload), new RegExp(pauseReason));

  const afterPause = await footprint(runA.row.id, runA.row.publicId);
  const replayResponse = await post("agentRuns.pause", pauseInput, tokens.creator);
  assert.equal(replayResponse.status, 200);
  const replay = await responseData<typeof paused.data>(replayResponse);
  assert.equal(replay.data.command.id, paused.data.command.id);
  assert.equal(replay.data.command.idempotent, true);
  assert.deepEqual(await footprint(runA.row.id, runA.row.publicId), afterPause, "HTTP 同 key 重放不得重复事件、审计或命令");
  assert.equal((await post("agentRuns.pause", { ...pauseInput, reason: `${pauseReason}-changed` }, tokens.creator)).status, 409);
  assert.equal((await post("agentRuns.pause", { ...pauseInput, requestKey: randomUUID() }, tokens.creator)).status, 409);
  assert.deepEqual(await footprint(runA.row.id, runA.row.publicId), afterPause, "异 payload 与陈旧 CAS 必须零副作用");

  assert.equal((await post("agentRuns.resume", {
    id: runA.row.publicId, expectedRunVersion: paused.data.run.version,
    requestKey: randomUUID(), reason: "mass-assignment"
  }, tokens.creator)).status, 400);

  const retryRun = await runFor(identities.creator.id, projectA, "http-retry");
  const retryNodes = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, retryRun.row.id)).orderBy(schema.researchPlanNodeRuns.ordinal);
  assert.ok(retryNodes.length >= 2);
  const target = retryNodes[0]!;
  await db.update(schema.researchPlanNodeRuns).set({
    status: "failed", retryable: true, errorCategory: "fixture",
    outputContent: `HTTP_TARGET_PRIVATE_${marker}`,
    outputHash: createHash("sha256").update(`HTTP_TARGET_PRIVATE_${marker}`).digest("hex"), version: 5
  }).where(drizzle.eq(schema.researchPlanNodeRuns.id, target.id));
  await db.update(schema.agentRuns).set({ status: "failed", phase: "failed", version: 8,
    answer: `HTTP_ANSWER_PRIVATE_${marker}`, completedAt: new Date() })
    .where(drizzle.eq(schema.agentRuns.id, retryRun.row.id));
  const retryInput = {
    id: retryRun.row.publicId, nodeId: target.publicId, expectedRunVersion: 8,
    expectedNodeVersion: 5, requestKey: randomUUID(), reason: `HTTP_RETRY_REASON_${marker}`
  };
  const retryBefore = await footprint(retryRun.row.id, retryRun.row.publicId);
  assert.equal((await post("agentRuns.retryFromNode", { ...retryInput, nodeId: wrongNodeA.publicId }, tokens.creator)).status, 404);
  assert.equal((await post("agentRuns.retryFromNode", { ...retryInput, id: runB.row.publicId, nodeId: nodeB.publicId }, tokens.creator)).status, 404);
  assert.equal((await post("agentRuns.retryFromNode", { ...retryInput, modelAlias: "forged" }, tokens.creator)).status, 400);
  assert.equal((await post("agentRuns.retryFromNode", retryInput)).status, 401);
  assert.deepEqual(await footprint(retryRun.row.id, retryRun.row.publicId), retryBefore,
    "retry 的 path/body ID 置换、mass assignment 与匿名拒绝必须零副作用");
  const retryResponse = await post("agentRuns.retryFromNode", retryInput, tokens.creator);
  assert.equal(retryResponse.status, 200);
  const retry = await responseData<typeof paused.data>(retryResponse);
  assert.equal(retry.data.command.type, "retry_node");
  assert.equal(retry.data.run.status, "pending");
  assert.deepEqual(forbiddenKeys.filter((key) => collectKeys(retry.payload).has(key)), []);
  assert.doesNotMatch(JSON.stringify(retry.payload), /HTTP_(TARGET|ANSWER|RETRY_REASON)_PRIVATE/);

  const serializedEventsAndAudits = JSON.stringify({
    events: await db.select().from(schema.agentRunEvents).where(drizzle.inArray(schema.agentRunEvents.runId,
      [runA.row.id, retryRun.row.id])),
    audits: await db.select().from(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds))
  });
  assert.doesNotMatch(serializedEventsAndAudits, new RegExp(pauseReason));
  assert.doesNotMatch(serializedEventsAndAudits, new RegExp(`HTTP_RETRY_REASON_${marker}`));
  assert.doesNotMatch(serializedEventsAndAudits, /requestHash|safeResult|leaseOwner|checkpoint|HTTP_TARGET_PRIVATE|HTTP_ANSWER_PRIVATE/i);
});
