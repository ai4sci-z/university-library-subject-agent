import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("研究计划版本、批准、精确运行绑定与人工等待恢复边界", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "研究计划集成测试只能运行在隔离库");
  const [{ appRouter }, store, agentLoop, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/lib/agent-run-store.ts"),
    import("../src/lib/agent-loop.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const planner = await import("../src/lib/research-model-planner.ts");
  const ownerId = 986_001;
  const viewerId = 986_002;
  const outsiderId = 986_003;
  const marker = randomUUID();
  const context = (id: number) => ({
    user: { id, name: `Plan 测试用户 ${id}`, role: "user" as const },
    authMethod: "local" as const, requestId: `${marker}-${id}`, clientAddressHash: "research-plan-test"
  });
  const owner = appRouter.createCaller(context(ownerId));
  const viewer = appRouter.createCaller(context(viewerId));
  const outsider = appRouter.createCaller(context(outsiderId));
  const projectIds: number[] = [];

  t.after(async () => {
    try {
      const runs = await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns)
        .where(drizzle.inArray(schema.agentRuns.userId, [ownerId, viewerId, outsiderId]));
      const runIds = runs.map((row) => row.id);
      if (runIds.length) {
        await db.delete(schema.agentRunCommands).where(drizzle.inArray(schema.agentRunCommands.runId, runIds));
        await db.delete(schema.researchPlanNodeRuns).where(drizzle.inArray(schema.researchPlanNodeRuns.runId, runIds));
        await db.delete(schema.agentRunEvents).where(drizzle.inArray(schema.agentRunEvents.runId, runIds));
        await db.delete(schema.agentRunSteps).where(drizzle.inArray(schema.agentRunSteps.runId, runIds));
        await db.delete(schema.agentRunResearchSources).where(drizzle.inArray(schema.agentRunResearchSources.runId, runIds));
        await db.delete(schema.agentRunResearchBindings).where(drizzle.inArray(schema.agentRunResearchBindings.runId, runIds));
        await db.delete(schema.agentRuns).where(drizzle.inArray(schema.agentRuns.id, runIds));
      }
      if (projectIds.length) {
        const plans = await db.select({ id: schema.researchPlans.id }).from(schema.researchPlans)
          .where(drizzle.inArray(schema.researchPlans.projectId, projectIds));
        if (plans.length) {
          await db.update(schema.researchPlans).set({ currentVersionId: null })
            .where(drizzle.inArray(schema.researchPlans.id, plans.map((row) => row.id)));
          const versions = await db.select({ id: schema.researchPlanVersions.id }).from(schema.researchPlanVersions)
            .where(drizzle.inArray(schema.researchPlanVersions.planId, plans.map((row) => row.id)))
            .orderBy(drizzle.desc(schema.researchPlanVersions.versionNo));
          for (const version of versions) {
            await db.delete(schema.researchPlanVersions).where(drizzle.eq(schema.researchPlanVersions.id, version.id));
          }
          await db.delete(schema.researchPlans).where(drizzle.inArray(schema.researchPlans.id, plans.map((row) => row.id)));
        }
        const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts)
          .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        for (const manuscript of manuscripts) {
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(drizzle.eq(schema.researchManuscripts.id, manuscript.id));
          await db.delete(schema.manuscriptSections).where(drizzle.eq(schema.manuscriptSections.manuscriptId, manuscript.id));
          await db.delete(schema.manuscriptRevisions).where(drizzle.eq(schema.manuscriptRevisions.manuscriptId, manuscript.id));
        }
        await db.delete(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, [ownerId, viewerId, outsiderId]));
    } finally {
      await removeResearchTestUsers([ownerId, viewerId, outsiderId]);
      await pool.end();
    }
  });

  await seedResearchTestUsers([{ id: ownerId }, { id: viewerId }, { id: outsiderId }]);
  const project = await owner.researchProjects.create({ title: `Plan-${marker}` });
  projectIds.push(project.id);
  await db.insert(schema.projectMembers).values({ projectId: project.id, userId: viewerId, role: "viewer" });
  const createdManuscript = await owner.researchManuscripts.create({ projectId: project.id, title: "版本化计划文稿", firstHeading: "引言" });
  const manuscript = await owner.researchManuscripts.byId({ projectId: project.id, manuscriptId: createdManuscript.id });
  assert.ok(manuscript);

  const plannerFailureSnapshot = async () => ({
    plans: await db.select({ count: drizzle.count() }).from(schema.researchPlans)
      .where(drizzle.eq(schema.researchPlans.createdBy, ownerId)),
    versions: await db.select({ count: drizzle.count() }).from(schema.researchPlanVersions)
      .where(drizzle.eq(schema.researchPlanVersions.createdBy, ownerId)),
    audits: await db.select({ count: drizzle.count() }).from(schema.auditLogs).where(drizzle.and(
      drizzle.eq(schema.auditLogs.actorId, ownerId), drizzle.eq(schema.auditLogs.action, "research_plan.create")
    ))
  });
  const beforePlannerFailure = await plannerFailureSnapshot();
  const previousPlannerMode = process.env.RESEARCH_PLANNER_MODE;
  const previousPlannerModel = process.env.RESEARCH_PLANNER_MODEL_ID;
  try {
    process.env.RESEARCH_PLANNER_MODE = "model";
    process.env.RESEARCH_PLANNER_MODEL_ID = "not-an-allowed-planner-model";
    await assert.rejects(owner.researchPlans.create({
      projectId: project.id, manuscriptId: createdManuscript.id, manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.currentRevision.id, requestKey: randomUUID(),
      title: "配置失败不得落库", objective: "模型配置错误时保持数据库零副作用",
      constraints: [], sourceRequirements: []
    }));
  } finally {
    if (previousPlannerMode === undefined) delete process.env.RESEARCH_PLANNER_MODE;
    else process.env.RESEARCH_PLANNER_MODE = previousPlannerMode;
    if (previousPlannerModel === undefined) delete process.env.RESEARCH_PLANNER_MODEL_ID;
    else process.env.RESEARCH_PLANNER_MODEL_ID = previousPlannerModel;
  }
  assert.deepEqual(await plannerFailureSnapshot(), beforePlannerFailure,
    "Planner 配置/调用失败不得写入 plan、version 或成功审计");
  await assert.rejects(owner.researchPlans.create({
    projectId: project.id, manuscriptId: createdManuscript.id, manuscriptVersion: manuscript.version,
    inputRevisionId: manuscript.currentRevision.id, requestKey: randomUUID(),
    title: "拒绝批量赋值", objective: "未知模型字段不得被静默接收", constraints: [], sourceRequirements: [],
    modelAlias: "attacker-controlled"
  } as never));
  assert.deepEqual(await plannerFailureSnapshot(), beforePlannerFailure,
    "Planner mass assignment 拒绝后数据库必须零副作用");

  const createKey = randomUUID();
  const draft = await owner.researchPlans.create({
    projectId: project.id, manuscriptId: createdManuscript.id, manuscriptVersion: manuscript.version,
    inputRevisionId: manuscript.currentRevision.id, requestKey: createKey,
    title: "具身智能技术演进", objective: "调研 World Action Model 的技术演进",
    constraints: ["优先使用原始论文"], sourceRequirements: ["论文或官方技术报告"]
  });
  assert.equal(draft.created, true);
  assert.equal(draft.plan.currentVersion.versionNo, 1);
  assert.equal(draft.plan.currentVersion.status, "draft");
  assert.deepEqual(draft.plan.currentVersion.topologicalOrder, ["retrieve", "analyze", "draft", "review"]);
  const replay = await owner.researchPlans.create({
    projectId: project.id, manuscriptId: createdManuscript.id, manuscriptVersion: manuscript.version,
    inputRevisionId: manuscript.currentRevision.id, requestKey: createKey,
    title: "具身智能技术演进", objective: "调研 World Action Model 的技术演进",
    constraints: ["优先使用原始论文"], sourceRequirements: ["论文或官方技术报告"]
  });
  assert.equal(replay.created, false);
  assert.equal(replay.plan.id, draft.plan.id);

  // P0-05B3：模型 Planner 在事务外完成。上游失败必须零 plan/version 落盘；
  // 成功后 provenance 进入不可变版本；同一 requestKey 重放不得再次调用模型。
  const plannerEnv = {
    mode: process.env.RESEARCH_PLANNER_MODE,
    modelId: process.env.RESEARCH_PLANNER_MODEL_ID,
    maxAttempts: process.env.RESEARCH_PLANNER_MAX_ATTEMPTS,
    timeout: process.env.RESEARCH_PLANNER_TIMEOUT_MS,
    maxOutput: process.env.RESEARCH_PLANNER_MAX_OUTPUT_TOKENS,
    deepSeekKey: process.env.DEEPSEEK_API_KEY,
    userScopeSecret: process.env.DEEPSEEK_USER_SCOPE_SECRET
  };
  const originalFetch = globalThis.fetch;
  const restoreEnv = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  };
  const persistenceCounts = async () => {
    const plans = await db.select({ id: schema.researchPlans.id }).from(schema.researchPlans)
      .where(drizzle.eq(schema.researchPlans.projectId, project.id));
    const versions = plans.length ? await db.select({ id: schema.researchPlanVersions.id }).from(schema.researchPlanVersions)
      .where(drizzle.inArray(schema.researchPlanVersions.planId, plans.map((item) => item.id))) : [];
    return { plans: plans.length, versions: versions.length };
  };
  try {
    process.env.RESEARCH_PLANNER_MODE = "model";
    process.env.RESEARCH_PLANNER_MODEL_ID = "deepseek-v4-flash-thinking";
    process.env.RESEARCH_PLANNER_MAX_ATTEMPTS = "2";
    process.env.RESEARCH_PLANNER_TIMEOUT_MS = "5000";
    process.env.RESEARCH_PLANNER_MAX_OUTPUT_TOKENS = "8192";
    process.env.DEEPSEEK_API_KEY = "integration-test-key";
    process.env.DEEPSEEK_USER_SCOPE_SECRET = "integration-test-scope-secret-32-bytes-minimum";

    const beforeFailure = await persistenceCounts();
    let modelCalls = 0;
    globalThis.fetch = (async () => {
      modelCalls += 1;
      return new Response("upstream credential detail", { status: 401 });
    }) as typeof globalThis.fetch;
    await assert.rejects(owner.researchPlans.create({
      projectId: project.id, manuscriptId: createdManuscript.id, manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.currentRevision.id, requestKey: randomUUID(),
      title: "失败不能半落盘", objective: "验证模型规划失败的原子性",
      constraints: [], sourceRequirements: []
    }), (error: unknown) => {
      assert.doesNotMatch(String(error), /upstream credential detail|integration-test-key|integration-test-scope-secret/,
        "对外错误不得回显上游认证正文或服务端密钥");
      let current: unknown = error;
      for (let depth = 0; depth < 5 && current; depth += 1) {
        if (current instanceof planner.ResearchPlannerError) return current.category === "auth";
        current = (current as { cause?: unknown }).cause;
      }
      return false;
    });
    assert.equal(modelCalls, 1, "401 属于不可重试错误");
    assert.deepEqual(await persistenceCounts(), beforeFailure, "模型失败不得产生孤立 plan 或 version");

    const modelInput = {
      projectId: project.id, manuscriptId: createdManuscript.id, manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.currentRevision.id, requestKey: randomUUID(),
      title: "模型持久化计划", objective: "验证模型 JSON Planner provenance 持久化",
      constraints: ["优先使用原始论文"], sourceRequirements: ["论文或官方技术报告"]
    };
    const modelPlan = planner.buildDefaultResearchPlan({ ...modelInput, userId: ownerId }).plan;
    modelCalls = 0;
    globalThis.fetch = (async () => {
      modelCalls += 1;
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(modelPlan) }, finish_reason: "stop" }]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;
    const modelCreated = await owner.researchPlans.create(modelInput);
    assert.equal(modelCreated.created, true);
    assert.equal(modelCreated.plan.currentVersion.plannerSource, "model");
    assert.equal(modelCreated.plan.currentVersion.modelAlias, "deepseek-v4-flash-thinking");
    assert.equal(modelCreated.plan.currentVersion.modelMode, "thinking_json");
    assert.equal(modelCreated.plan.currentVersion.promptVersion, "research-plan-model-json-v1");
    assert.equal(modelCreated.plan.currentVersion.schemaContractVersion, "research-plan-v1");
    assert.match(modelCreated.plan.currentVersion.contentHash, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(modelCreated),
      /integration-test-key|integration-test-scope-secret|只输出一个合法的 json 对象|upstream credential detail/,
      "公开计划响应不得携带密钥、内部 system prompt 或上游错误正文");
    const modelReplay = await owner.researchPlans.create(modelInput);
    assert.equal(modelReplay.created, false);
    assert.equal(modelReplay.plan.id, modelCreated.plan.id);
    assert.equal(modelCalls, 1, "幂等重放必须在模型调用前命中已持久化计划");
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("RESEARCH_PLANNER_MODE", plannerEnv.mode);
    restoreEnv("RESEARCH_PLANNER_MODEL_ID", plannerEnv.modelId);
    restoreEnv("RESEARCH_PLANNER_MAX_ATTEMPTS", plannerEnv.maxAttempts);
    restoreEnv("RESEARCH_PLANNER_TIMEOUT_MS", plannerEnv.timeout);
    restoreEnv("RESEARCH_PLANNER_MAX_OUTPUT_TOKENS", plannerEnv.maxOutput);
    restoreEnv("DEEPSEEK_API_KEY", plannerEnv.deepSeekKey);
    restoreEnv("DEEPSEEK_USER_SCOPE_SECRET", plannerEnv.userScopeSecret);
  }
  await assert.rejects(owner.researchPlans.create({
    projectId: project.id, manuscriptId: createdManuscript.id, manuscriptVersion: manuscript.version,
    inputRevisionId: manuscript.currentRevision.id, requestKey: createKey,
    title: "偷换目标", objective: "另一个任务", constraints: [], sourceRequirements: []
  }), /同一请求标识/);
  const concurrentKey = randomUUID();
  const concurrentInput = {
    projectId: project.id, manuscriptId: createdManuscript.id, manuscriptVersion: manuscript.version,
    inputRevisionId: manuscript.currentRevision.id, requestKey: concurrentKey,
    title: "并发幂等计划", objective: "验证同一计划请求只生成一个权威身份", constraints: [], sourceRequirements: []
  };
  const concurrent = await Promise.all([owner.researchPlans.create(concurrentInput), owner.researchPlans.create(concurrentInput)]);
  assert.equal(concurrent.filter((item) => item.created).length, 1);
  assert.equal(concurrent[0].plan.id, concurrent[1].plan.id);

  const foreignProject = await outsider.researchProjects.create({ title: `Plan-foreign-${marker}` });
  projectIds.push(foreignProject.id);
  const foreignManuscriptCreated = await outsider.researchManuscripts.create({
    projectId: foreignProject.id, title: "乙项目计划文稿", firstHeading: "乙项目章节"
  });
  const foreignManuscript = await outsider.researchManuscripts.byId({
    projectId: foreignProject.id, manuscriptId: foreignManuscriptCreated.id
  });
  assert.ok(foreignManuscript);
  const foreignDraft = await outsider.researchPlans.create({
    projectId: foreignProject.id, manuscriptId: foreignManuscriptCreated.id,
    manuscriptVersion: foreignManuscript.version, inputRevisionId: foreignManuscript.currentRevision.id,
    requestKey: randomUUID(), title: "乙项目研究计划", objective: "验证研究计划对象级隔离",
    constraints: [], sourceRequirements: []
  });
  const foreignApproved = await outsider.researchPlans.decide({
    projectId: foreignProject.id, planId: foreignDraft.plan.id,
    planVersionId: foreignDraft.plan.currentVersion.id, contentHash: foreignDraft.plan.currentVersion.contentHash,
    decision: "approve", decisionKey: randomUUID()
  });

  const expectCode = async (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });
  const securitySnapshot = async () => {
    const plans = await db.select().from(schema.researchPlans)
      .where(drizzle.inArray(schema.researchPlans.projectId, projectIds)).orderBy(schema.researchPlans.id);
    const planIds = plans.map((row) => row.id);
    const runs = await db.select().from(schema.agentRuns)
      .where(drizzle.inArray(schema.agentRuns.userId, [ownerId, viewerId, outsiderId])).orderBy(schema.agentRuns.id);
    const runIds = runs.map((row) => row.id);
    return {
      plans,
      versions: planIds.length ? await db.select().from(schema.researchPlanVersions)
        .where(drizzle.inArray(schema.researchPlanVersions.planId, planIds)).orderBy(schema.researchPlanVersions.id) : [],
      runs,
      bindings: runIds.length ? await db.select().from(schema.agentRunResearchBindings)
        .where(drizzle.inArray(schema.agentRunResearchBindings.runId, runIds)).orderBy(schema.agentRunResearchBindings.id) : [],
      sources: runIds.length ? await db.select().from(schema.agentRunResearchSources)
        .where(drizzle.inArray(schema.agentRunResearchSources.runId, runIds)).orderBy(schema.agentRunResearchSources.id) : [],
      commands: runIds.length ? await db.select().from(schema.agentRunCommands)
        .where(drizzle.inArray(schema.agentRunCommands.runId, runIds)).orderBy(schema.agentRunCommands.id) : [],
      nodeRuns: runIds.length ? await db.select().from(schema.researchPlanNodeRuns)
        .where(drizzle.inArray(schema.researchPlanNodeRuns.runId, runIds)).orderBy(schema.researchPlanNodeRuns.id) : [],
      audits: await db.select().from(schema.auditLogs)
        .where(drizzle.inArray(schema.auditLogs.actorId, [ownerId, viewerId, outsiderId])).orderBy(schema.auditLogs.id)
    };
  };
  const beforeIdor = await securitySnapshot();

  await expectCode(owner.researchPlans.list({ projectId: foreignProject.id }), "NOT_FOUND");
  await expectCode(owner.researchPlans.byId({ projectId: project.id, planId: foreignDraft.plan.id }), "NOT_FOUND");
  await expectCode(owner.researchPlans.byId({ projectId: foreignProject.id, planId: foreignDraft.plan.id }), "NOT_FOUND");
  await expectCode(owner.researchPlans.create({
    projectId: project.id, manuscriptId: foreignManuscriptCreated.id,
    manuscriptVersion: foreignManuscript.version, inputRevisionId: foreignManuscript.currentRevision.id,
    requestKey: randomUUID(), title: "跨项目创建计划", objective: "不得创建",
    constraints: [], sourceRequirements: []
  }), "NOT_FOUND");
  await expectCode(owner.researchPlans.revise({
    projectId: project.id, planId: foreignDraft.plan.id, expectedPlanVersion: foreignDraft.plan.version,
    parentVersionId: foreignDraft.plan.currentVersion.id, parentContentHash: foreignDraft.plan.currentVersion.contentHash,
    requestKey: randomUUID(), changeSummary: "不得修订", title: foreignDraft.plan.title,
    objective: foreignDraft.plan.objective, constraints: [], sourceRequirements: []
  }), "NOT_FOUND");
  await expectCode(owner.researchPlans.decide({
    projectId: project.id, planId: foreignDraft.plan.id,
    planVersionId: foreignApproved.plan.currentVersion.id, contentHash: foreignApproved.plan.currentVersion.contentHash,
    decision: "reject", decisionKey: randomUUID()
  }), "NOT_FOUND");
  await expectCode(owner.researchPlans.startRun({
    projectId: project.id, planId: foreignDraft.plan.id,
    planVersionId: foreignApproved.plan.currentVersion.id, contentHash: foreignApproved.plan.currentVersion.contentHash,
    requestKey: randomUUID(), sessionId: `agent-idor-${ownerId}`, sourceSnapshotIds: []
  }), "NOT_FOUND");
  assert.deepEqual(await owner.researchPlans.list({
    projectId: project.id, manuscriptId: foreignManuscriptCreated.id
  }), { items: [] });
  assert.deepEqual(await securitySnapshot(), beforeIdor,
    "研究计划 path/body/nested ID 置换拒绝后计划、运行、命令、绑定和审计必须零变化");

  assert.equal((await viewer.researchPlans.byId({ projectId: project.id, planId: draft.plan.id })).plan.id, draft.plan.id);
  await assert.rejects(viewer.researchPlans.decide({
    projectId: project.id, planId: draft.plan.id, planVersionId: draft.plan.currentVersion.id,
    contentHash: draft.plan.currentVersion.contentHash, decision: "approve", decisionKey: randomUUID()
  }), /当前项目角色无权执行此操作/);
  await assert.rejects(outsider.researchPlans.byId({ projectId: project.id, planId: draft.plan.id }), /科研项目不存在/);

  const [v1] = await db.select().from(schema.researchPlanVersions)
    .where(drizzle.eq(schema.researchPlanVersions.publicId, draft.plan.currentVersion.id));
  assert.ok(v1);
  // 运行中 replan preview 会占用同一 plan 的下一个不可变版本号，但不会移动
  // currentVersionId。普通 revise 必须继续分配 max(versionNo)+1，不能撞唯一键。
  await db.insert(schema.researchPlanVersions).values({
    publicId: randomUUID(), projectId: project.id, planId: v1.planId, versionNo: v1.versionNo + 1,
    parentVersionId: v1.id, status: "draft", contentHash: v1.contentHash,
    planJson: v1.planJson, topologicalOrder: v1.topologicalOrder,
    modelAlias: "deterministic-replan-v1", modelMode: "user",
    promptVersion: "research-runtime-constraint-v1", schemaContractVersion: "research-plan-v1",
    requestKey: randomUUID(), requestHash: "e".repeat(64), changeSummary: "preview 占用版本号夹具",
    createdBy: ownerId
  });
  const revised = await owner.researchPlans.revise({
    projectId: project.id, planId: draft.plan.id, expectedPlanVersion: draft.plan.version,
    parentVersionId: draft.plan.currentVersion.id, parentContentHash: draft.plan.currentVersion.contentHash,
    requestKey: randomUUID(), changeSummary: "补充时间线和反例要求", title: draft.plan.title,
    objective: draft.plan.objective, constraints: ["优先使用原始论文", "按时间线组织"],
    sourceRequirements: ["论文或官方技术报告", "至少给出一个局限性反例"]
  });
  assert.equal(revised.plan.currentVersion.versionNo, 3,
    "已有未切 head 的 preview version 时，普通修订必须分配下一个可用版本号");
  assert.notEqual(revised.plan.currentVersion.contentHash, draft.plan.currentVersion.contentHash);
  assert.equal(v1.contentHash, draft.plan.currentVersion.contentHash, "创建 v2 后不得覆盖 v1 内容");

  const decisionKey = randomUUID();
  const approved = await owner.researchPlans.decide({
    projectId: project.id, planId: revised.plan.id, planVersionId: revised.plan.currentVersion.id,
    contentHash: revised.plan.currentVersion.contentHash, decision: "approve", decisionKey, reason: "计划范围和预算可接受"
  });
  assert.equal(approved.plan.currentVersion.status, "approved");
  const decisionReplay = await owner.researchPlans.decide({
    projectId: project.id, planId: revised.plan.id, planVersionId: revised.plan.currentVersion.id,
    contentHash: revised.plan.currentVersion.contentHash, decision: "approve", decisionKey, reason: "计划范围和预算可接受"
  });
  assert.equal(decisionReplay.plan.currentVersion.status, "approved");
  await assert.rejects(owner.researchPlans.decide({
    projectId: project.id, planId: revised.plan.id, planVersionId: revised.plan.currentVersion.id,
    contentHash: revised.plan.currentVersion.contentHash, decision: "reject", decisionKey: randomUUID()
  }), /已经完成决策/);
  await assert.rejects(owner.researchPlans.startRun({
    projectId: project.id, planId: revised.plan.id, planVersionId: revised.plan.currentVersion.id,
    contentHash: "0".repeat(64), requestKey: randomUUID(), sessionId: `agent-${ownerId}`, sourceSnapshotIds: []
  }), /只能启动当前且已批准/);

  const runRequestKey = randomUUID();
  const started = await owner.researchPlans.startRun({
    projectId: project.id, planId: revised.plan.id, planVersionId: revised.plan.currentVersion.id,
    contentHash: revised.plan.currentVersion.contentHash, requestKey: runRequestKey, sessionId: `agent-${ownerId}`,
    sourceSnapshotIds: []
  });
  assert.equal(started.created, true);
  assert.equal(started.run.researchContext?.planVersionId != null, true);
  const startReplay = await owner.researchPlans.startRun({
    projectId: project.id, planId: revised.plan.id, planVersionId: revised.plan.currentVersion.id,
    contentHash: revised.plan.currentVersion.contentHash, requestKey: runRequestKey, sessionId: `agent-${ownerId}`,
    sourceSnapshotIds: []
  });
  assert.equal(startReplay.created, false, "同一启动命令必须幂等重放");
  assert.equal(startReplay.run.id, started.run.id);
  const [binding] = await db.select().from(schema.agentRunResearchBindings)
    .innerJoin(schema.agentRuns, drizzle.eq(schema.agentRuns.id, schema.agentRunResearchBindings.runId))
    .where(drizzle.eq(schema.agentRuns.publicId, started.run.id));
  assert.equal(binding.agent_run_research_bindings.planContentHash, revised.plan.currentVersion.contentHash);
  let completedRun = await owner.agentRuns.status({ id: started.run.id });
  for (let attempt = 0; attempt < 80 && completedRun.run.status !== "waiting_for_user"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    completedRun = await owner.agentRuns.status({ id: started.run.id });
  }
  assert.equal(completedRun.run.status, "waiting_for_user", "默认 review 节点必须真实进入持久人工门");
  const waitingReview = completedRun.run.planNodes.find((node) => node.key === "review");
  assert.equal(waitingReview?.status, "waiting_for_user");
  assert.equal(waitingReview?.waitingReason, "node_approval");
  assert.equal(waitingReview?.approvalContext?.approvalHash.length, 64);
  assert.match(waitingReview?.approvalContext?.preview ?? "", /研究目标|证据缺口|本研究旨在|补充证据/);
  assert.equal(completedRun.run.answer, null, "人工门批准前不得生成最终 answer");
  assert.equal((await store.recoverableAgentRunIds(100)).includes(binding.agent_runs.id), false, "等待人工时不得被自动恢复");
  assert.equal(await store.claimAgentLease(binding.agent_runs.id, "test-worker", 30_000), false, "等待人工时不得被 worker 抢占");

  await expectCode(viewer.agentRuns.decideNode({
    id: started.run.id, nodeId: waitingReview!.id, decision: "approve", requestKey: randomUUID(),
    expectedRunVersion: completedRun.run.version, expectedNodeVersion: waitingReview!.version,
    approvalHash: waitingReview!.approvalContext!.approvalHash
  }), "NOT_FOUND");
  await expectCode(owner.agentRuns.decideNode({
    id: started.run.id, nodeId: randomUUID(), decision: "approve", requestKey: randomUUID(),
    expectedRunVersion: completedRun.run.version, expectedNodeVersion: waitingReview!.version,
    approvalHash: waitingReview!.approvalContext!.approvalHash
  }), "NOT_FOUND");
  const commandKey = randomUUID();
  const approvedNode = await owner.agentRuns.decideNode({
    id: started.run.id, nodeId: waitingReview!.id, decision: "approve", requestKey: commandKey,
    expectedRunVersion: completedRun.run.version, expectedNodeVersion: waitingReview!.version,
    approvalHash: waitingReview!.approvalContext!.approvalHash,
    reason: "已核对上游草稿预览"
  });
  assert.equal(approvedNode.command.idempotent, false);
  const approvedReplay = await owner.agentRuns.decideNode({
    id: started.run.id, nodeId: waitingReview!.id, decision: "approve", requestKey: commandKey,
    expectedRunVersion: completedRun.run.version, expectedNodeVersion: waitingReview!.version,
    approvalHash: waitingReview!.approvalContext!.approvalHash,
    reason: "已核对上游草稿预览"
  });
  assert.equal(approvedReplay.command.id, approvedNode.command.id);
  assert.equal(approvedReplay.command.idempotent, true);
  await expectCode(owner.agentRuns.decideNode({
    id: started.run.id, nodeId: waitingReview!.id, decision: "reject", requestKey: commandKey,
    expectedRunVersion: completedRun.run.version, expectedNodeVersion: waitingReview!.version,
    approvalHash: waitingReview!.approvalContext!.approvalHash, reason: "同一键不得偷换决定"
  }), "CONFLICT");
  const commandRows = await db.select().from(schema.agentRunCommands).where(drizzle.and(
    drizzle.eq(schema.agentRunCommands.runId, binding.agent_runs.id),
    drizzle.eq(schema.agentRunCommands.requestKey, commandKey)
  ));
  assert.equal(commandRows.length, 1, "同一请求重放只能保留一条命令账本");
  for (let attempt = 0; attempt < 80 && completedRun.run.status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    completedRun = await owner.agentRuns.status({ id: started.run.id });
  }
  assert.equal(completedRun.run.status, "completed", "批准计划必须真实执行物化节点，而非直接拼接终稿");
  assert.equal(completedRun.run.currentStep, 4);
  assert.equal(completedRun.run.planNodes.length, 4);
  assert.deepEqual(completedRun.run.planNodes.map((node) => node.key), ["retrieve", "analyze", "draft", "review"]);
  assert.ok(completedRun.run.planNodes.every((node) => node.status === "succeeded"));
  assert.ok(completedRun.run.planNodes.every((node) => node.outputHash?.length === 64));
  assert.ok(completedRun.run.planNodes.every((node) => node.usedInputTokens === 0 && node.usedOutputTokens === 0),
    "确定性首切片不得虚构模型 token 用量");
  assert.match(completedRun.run.answer ?? "", /未加入模型记忆中的新事实|未补写无法核验的事实/);

  // 制造“worker 已把首节点置为 running 后崩溃”的真实持久状态。新租约必须把该节点
  // 从检查点恢复为 ready，且不能跳过依赖或重复创建 node run。
  const runId = binding.agent_runs.id;
  const persistedNodes = await db.select().from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.runId, runId)).orderBy(schema.researchPlanNodeRuns.ordinal);
  assert.equal(persistedNodes.length, 4, "启动重放不得重复物化计划节点");
  await db.update(schema.agentRuns).set({
    status: "running", phase: "node:retrieve", currentStep: 0, answer: null, terminationReason: null,
    leaseOwner: "crashed-worker", leaseExpiresAt: new Date(Date.now() - 1_000), completedAt: null
  }).where(drizzle.eq(schema.agentRuns.id, runId));
  await db.update(schema.researchPlanNodeRuns).set({
    status: "pending", attempt: 0, executionInputHash: null, checkpointVersion: 0, checkpoint: null,
    outputKind: null, outputContent: null, outputHash: null, startedAt: null, completedAt: null
  }).where(drizzle.eq(schema.researchPlanNodeRuns.runId, runId));
  await db.update(schema.researchPlanNodeRuns).set({
    status: "running", attempt: 1, startedAt: new Date(Date.now() - 5_000)
  }).where(drizzle.eq(schema.researchPlanNodeRuns.id, persistedNodes[0]!.id));
  await agentLoop.executeAgentRun(runId, { owner: "recovery-worker", leaseMs: 2_000 });
  let recovered = await owner.agentRuns.status({ id: started.run.id });
  assert.equal(recovered.run.status, "waiting_for_user", "崩溃恢复后新的上游输出指纹必须重新经过人工门");
  const recoveredReview = recovered.run.planNodes.find((node) => node.key === "review")!;
  await owner.agentRuns.decideNode({
    id: started.run.id, nodeId: recoveredReview.id, decision: "approve", requestKey: randomUUID(),
    expectedRunVersion: recovered.run.version, expectedNodeVersion: recoveredReview.version,
    approvalHash: recoveredReview.approvalContext!.approvalHash
  });
  for (let attempt = 0; attempt < 80 && recovered.run.status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    recovered = await owner.agentRuns.status({ id: started.run.id });
  }
  assert.equal(recovered.run.status, "completed");
  assert.deepEqual(recovered.run.planNodes.map((node) => node.attempt), [2, 1, 1, 1]);
  assert.equal(new Set(recovered.run.planNodes.map((node) => node.id)).size, 4, "恢复不得重复物化节点");

  const rejectedStart = await owner.researchPlans.startRun({
    projectId: project.id, planId: revised.plan.id, planVersionId: revised.plan.currentVersion.id,
    contentHash: revised.plan.currentVersion.contentHash, requestKey: randomUUID(), sessionId: `agent-reject-${ownerId}`,
    sourceSnapshotIds: []
  });
  let rejectedRun = await owner.agentRuns.status({ id: rejectedStart.run.id });
  for (let attempt = 0; attempt < 80 && rejectedRun.run.status !== "waiting_for_user"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    rejectedRun = await owner.agentRuns.status({ id: rejectedStart.run.id });
  }
  const rejectedReview = rejectedRun.run.planNodes.find((node) => node.key === "review")!;
  const rejected = await owner.agentRuns.decideNode({
    id: rejectedRun.run.id, nodeId: rejectedReview.id, decision: "reject", requestKey: randomUUID(),
    expectedRunVersion: rejectedRun.run.version, expectedNodeVersion: rejectedReview.version,
    approvalHash: rejectedReview.approvalContext!.approvalHash, reason: "证据范围不足，暂不进入复核"
  });
  assert.equal(rejected.run.status, "cancelled");
  assert.equal(rejected.run.answer, null);
  assert.equal(rejected.run.errorCategory, "user_rejected");
  assert.equal(rejected.run.planNodes.find((node) => node.key === "review")?.status, "cancelled");
  const [rejectedInternal] = await db.select().from(schema.agentRuns)
    .where(drizzle.eq(schema.agentRuns.publicId, rejectedStart.run.id));
  assert.equal((await store.recoverableAgentRunIds(100)).includes(rejectedInternal.id), false);
  const mismatchedCommandId = randomUUID();
  await assert.rejects(db.insert(schema.agentRunCommands).values({
    publicId: mismatchedCommandId, projectId: project.id, runId: rejectedInternal.id,
    nodeRunId: persistedNodes[0]!.id, commandType: "approve_node", requestKey: randomUUID(),
    requestHash: "f".repeat(64), expectedRunVersion: 1, expectedNodeVersion: 1,
    status: "applied", actorId: ownerId, appliedAt: new Date()
  }), (error: unknown) => {
    const codes: string[] = [];
    let current: unknown = error;
    for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
      const record = current as { code?: unknown; cause?: unknown };
      if (typeof record.code === "string") codes.push(record.code);
      current = record.cause;
    }
    assert.ok(codes.includes("ER_NO_REFERENCED_ROW_2"), `应由复合外键拒绝，实际错误码：${codes.join(" -> ") || "缺失"}`);
    return true;
  }, "数据库必须拒绝同项目跨 run 的 node command 错配");
  assert.equal((await db.select({ id: schema.agentRunCommands.id }).from(schema.agentRunCommands)
    .where(drizzle.eq(schema.agentRunCommands.publicId, mismatchedCommandId))).length, 0);

  const [foreignPlanInternal] = await db.select({
    planId: schema.researchPlans.id,
    planVersionId: schema.researchPlanVersions.id
  }).from(schema.researchPlans).innerJoin(schema.researchPlanVersions, drizzle.and(
    drizzle.eq(schema.researchPlanVersions.planId, schema.researchPlans.id),
    drizzle.eq(schema.researchPlanVersions.projectId, schema.researchPlans.projectId)
  )).where(drizzle.and(
    drizzle.eq(schema.researchPlans.publicId, foreignApproved.plan.id),
    drizzle.eq(schema.researchPlanVersions.publicId, foreignApproved.plan.currentVersion.id)
  )).limit(1);
  assert.ok(foreignPlanInternal);
  const mismatchedNodeId = randomUUID();
  await assert.rejects(db.insert(schema.researchPlanNodeRuns).values({
    publicId: mismatchedNodeId,
    projectId: foreignProject.id,
    runId: rejectedInternal.id,
    planId: foreignPlanInternal.planId,
    planVersionId: foreignPlanInternal.planVersionId,
    nodeKey: "cross_project_binding",
    ordinal: 99,
    kind: "review",
    status: "pending",
    dependencyKeys: [],
    nodeSpecHash: "e".repeat(64),
    maxTokens: 1_000,
    maxCostMicros: 0,
    maxWallTimeMs: 30_000,
    maxToolCalls: 0
  }), (error: unknown) => {
    const codes: string[] = [];
    let current: unknown = error;
    for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
      const record = current as { code?: unknown; cause?: unknown };
      if (typeof record.code === "string") codes.push(record.code);
      current = record.cause;
    }
    assert.ok(codes.includes("ER_NO_REFERENCED_ROW_2"), `node run 应由 run/project 绑定外键拒绝，实际错误码：${codes.join(" -> ") || "缺失"}`);
    return true;
  }, "数据库必须拒绝把甲项目 run 伪装成乙项目 node run");
  assert.equal((await db.select({ id: schema.researchPlanNodeRuns.id }).from(schema.researchPlanNodeRuns)
    .where(drizzle.eq(schema.researchPlanNodeRuns.publicId, mismatchedNodeId))).length, 0);

  const mismatchedProjectCommandId = randomUUID();
  await assert.rejects(db.insert(schema.agentRunCommands).values({
    publicId: mismatchedProjectCommandId,
    projectId: foreignProject.id,
    runId: rejectedInternal.id,
    nodeRunId: null,
    commandType: "pause",
    requestKey: randomUUID(),
    requestHash: "d".repeat(64),
    expectedRunVersion: 1,
    expectedNodeVersion: null,
    status: "applied",
    actorId: ownerId,
    appliedAt: new Date()
  }), (error: unknown) => {
    const codes: string[] = [];
    let current: unknown = error;
    for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
      const record = current as { code?: unknown; cause?: unknown };
      if (typeof record.code === "string") codes.push(record.code);
      current = record.cause;
    }
    assert.ok(codes.includes("ER_NO_REFERENCED_ROW_2"), `command 应由 run/project 绑定外键拒绝，实际错误码：${codes.join(" -> ") || "缺失"}`);
    return true;
  }, "数据库必须拒绝把甲项目 run 的 command 记入乙项目");
  assert.equal((await db.select({ id: schema.agentRunCommands.id }).from(schema.agentRunCommands)
    .where(drizzle.eq(schema.agentRunCommands.publicId, mismatchedProjectCommandId))).length, 0);

  const audits = await db.select().from(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, ownerId));
  assert.ok(audits.some((row) => row.action === "research_plan.create"));
  assert.ok(audits.some((row) => row.action === "research_plan.revise"));
  assert.ok(audits.some((row) => row.action === "research_plan.approve"));
  assert.ok(audits.some((row) => row.action === "research_plan.start_run"));
  assert.ok(!JSON.stringify(audits).includes("调研 World Action Model"), "审计日志不得保存完整研究目标正文");
  assert.doesNotMatch(JSON.stringify(audits),
    /integration-test-key|integration-test-scope-secret|只输出一个合法的 json 对象|upstream credential detail/,
    "审计日志不得保存密钥、内部 system prompt 或上游错误正文");
});
