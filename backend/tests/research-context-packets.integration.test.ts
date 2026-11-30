import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

test("科研上下文包权限、精确 Agent 绑定、解析代失效与撤权零泄漏契约", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "上下文包集成测试只能运行在隔离库");
  const [{ db, pool }, schema, drizzle, { appRouter }, packetStore, planContract] = await Promise.all([
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/api/root.ts"),
    import("../src/lib/research-context-packet-store.ts"),
    import("../src/lib/research-plan-contract.ts")
  ]);

  const ownerId = 989_101;
  const editorId = 989_102;
  const reviewerId = 989_103;
  const viewerId = 989_104;
  const outsiderId = 989_105;
  const adminOutsideId = 989_106;
  const userIds = [ownerId, editorId, reviewerId, viewerId, outsiderId, adminOutsideId];
  const projectIds: number[] = [];
  const marker = randomUUID();
  const embeddingEnvironment = {
    siliconflowKey: process.env.SILICONFLOW_API_KEY,
    llmKey: process.env.LLM_API_KEY,
    embedModel: process.env.RESEARCH_EMBED_MODEL,
    llmEmbedModel: process.env.LLM_EMBED_MODEL
  };
  delete process.env.SILICONFLOW_API_KEY;
  delete process.env.LLM_API_KEY;
  delete process.env.RESEARCH_EMBED_MODEL;
  delete process.env.LLM_EMBED_MODEL;

  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  };
  t.after(async () => {
    restore("SILICONFLOW_API_KEY", embeddingEnvironment.siliconflowKey);
    restore("LLM_API_KEY", embeddingEnvironment.llmKey);
    restore("RESEARCH_EMBED_MODEL", embeddingEnvironment.embedModel);
    restore("LLM_EMBED_MODEL", embeddingEnvironment.llmEmbedModel);
    try {
      if (projectIds.length) {
        const runs = await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns)
          .where(drizzle.inArray(schema.agentRuns.userId, userIds));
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
        await db.delete(schema.researchContextPacketItems)
          .where(drizzle.inArray(schema.researchContextPacketItems.projectId, projectIds));
        await db.delete(schema.researchContextPackets)
          .where(drizzle.inArray(schema.researchContextPackets.projectId, projectIds));
        await db.delete(schema.researchChunkEmbeddings)
          .where(drizzle.inArray(schema.researchChunkEmbeddings.projectId, projectIds));
        await db.delete(schema.researchCorpusSourceHeads)
          .where(drizzle.inArray(schema.researchCorpusSourceHeads.projectId, projectIds));
        await db.delete(schema.researchSourceChunks)
          .where(drizzle.inArray(schema.researchSourceChunks.projectId, projectIds));
        await db.delete(schema.researchIngestionJobs)
          .where(drizzle.inArray(schema.researchIngestionJobs.projectId, projectIds));
        await db.delete(schema.researchCorpusSources)
          .where(drizzle.inArray(schema.researchCorpusSources.projectId, projectIds));
        await db.delete(schema.sourceSnapshots)
          .where(drizzle.inArray(schema.sourceSnapshots.projectId, projectIds));
        await db.delete(schema.researchParserVersions)
          .where(drizzle.inArray(schema.researchParserVersions.projectId, projectIds));
        await db.delete(schema.researchCorpora)
          .where(drizzle.inArray(schema.researchCorpora.projectId, projectIds));
        await db.delete(schema.researchSourceObjects)
          .where(drizzle.inArray(schema.researchSourceObjects.projectId, projectIds));
        await db.delete(schema.researchSources)
          .where(drizzle.inArray(schema.researchSources.projectId, projectIds));

        const plans = await db.select({ id: schema.researchPlans.id }).from(schema.researchPlans)
          .where(drizzle.inArray(schema.researchPlans.projectId, projectIds));
        if (plans.length) {
          await db.update(schema.researchPlans).set({ currentVersionId: null })
            .where(drizzle.inArray(schema.researchPlans.id, plans.map((item) => item.id)));
          await db.delete(schema.researchPlanVersions)
            .where(drizzle.inArray(schema.researchPlanVersions.planId, plans.map((item) => item.id)));
          await db.delete(schema.researchPlans)
            .where(drizzle.inArray(schema.researchPlans.id, plans.map((item) => item.id)));
        }
        const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts)
          .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        if (manuscripts.length) {
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null })
            .where(drizzle.inArray(schema.researchManuscripts.id, manuscripts.map((item) => item.id)));
          await db.delete(schema.manuscriptRevisions)
            .where(drizzle.inArray(schema.manuscriptRevisions.manuscriptId, manuscripts.map((item) => item.id)));
          await db.delete(schema.researchManuscripts)
            .where(drizzle.inArray(schema.researchManuscripts.id, manuscripts.map((item) => item.id)));
        }
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
    } finally {
      await removeResearchTestUsers(userIds);
      await pool.end();
    }
  });

  await seedResearchTestUsers(userIds.map((id) => ({ id })));
  await db.update(schema.users).set({ role: "admin" }).where(drizzle.eq(schema.users.id, adminOutsideId));

  const context = (id: number, role: "user" | "admin" = "user") => ({
    user: { id, name: `上下文包测试用户-${id}`, role },
    authMethod: "local" as const,
    requestId: `${marker}-${id}`,
    clientAddressHash: "research-context-packet-test"
  });
  const owner = appRouter.createCaller(context(ownerId)).researchContextPackets;
  const editor = appRouter.createCaller(context(editorId)).researchContextPackets;
  const reviewer = appRouter.createCaller(context(reviewerId)).researchContextPackets;
  const viewer = appRouter.createCaller(context(viewerId)).researchContextPackets;
  const outsider = appRouter.createCaller(context(outsiderId)).researchContextPackets;
  const adminOutside = appRouter.createCaller(context(adminOutsideId, "admin")).researchContextPackets;
  const ownerRoot = appRouter.createCaller(context(ownerId));
  const editorRoot = appRouter.createCaller(context(editorId));

  async function createProjectPlan(owner: number, label: string, members: Array<{ userId: number; role: string }>) {
    const [projectInsert] = await db.insert(schema.researchProjects).values({ ownerId: owner, title: `${label}-${marker}` });
    const projectId = Number(projectInsert.insertId);
    projectIds.push(projectId);
    await db.insert(schema.projectMembers).values([
      { projectId, userId: owner, role: "owner" },
      ...members.map((member) => ({ projectId, ...member }))
    ]);
    const [manuscriptInsert] = await db.insert(schema.researchManuscripts).values({
      projectId, title: `${label}-文稿`, createdBy: owner
    });
    const manuscriptId = Number(manuscriptInsert.insertId);
    const revisionHash = sha256(`${label}:revision`);
    const [revisionInsert] = await db.insert(schema.manuscriptRevisions).values({
      projectId, manuscriptId, revisionNo: 1, contentHash: revisionHash,
      idempotencyKey: randomUUID(), changeSummary: "测试初始版本", createdBy: owner
    });
    const revisionId = Number(revisionInsert.insertId);
    await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId })
      .where(drizzle.eq(schema.researchManuscripts.id, manuscriptId));
    const planPublicId = randomUUID();
    const validatedPlan = planContract.validateResearchPlan({
      schemaVersion: 1,
      objective: "基于当前语料形成可核验研究结论",
      constraints: ["不编造引用"],
      deliverables: [{ key: "answer", title: "研究结论", kind: "chat_text", description: "带证据的研究结论" }],
      sourceRequirements: ["只使用冻结上下文包"],
      budget: { maxTokens: 6_000, maxCostMicros: 0, maxWallTimeMs: 30_000, maxToolCalls: 3, maxConcurrency: 1 },
      successCriteria: ["结论仅来自被选中的上下文证据"],
      nodes: [
        {
          key: "retrieve", title: "读取冻结证据", kind: "retrieve", dependsOn: [],
          instructions: "只读取上下文包中 selected 项", requiresUserApproval: false,
          sourceRequirements: ["精确解析代"], budget: { maxTokens: 2_000, maxWallTimeMs: 10_000, maxToolCalls: 1 }
        },
        {
          key: "draft", title: "形成证据综合", kind: "draft", dependsOn: ["retrieve"],
          instructions: "只综合上下文包中 selected 证据", requiresUserApproval: false,
          sourceRequirements: ["不得使用 rejected 或包外正文"], budget: { maxTokens: 2_000, maxWallTimeMs: 10_000, maxToolCalls: 1 }
        },
        {
          key: "review", title: "人工确认证据", kind: "review", dependsOn: ["draft"],
          instructions: "确认后生成最终结论", requiresUserApproval: true,
          sourceRequirements: ["沿用冻结证据"], budget: { maxTokens: 2_000, maxWallTimeMs: 10_000, maxToolCalls: 1 }
        }
      ]
    });
    const planHash = validatedPlan.contentHash;
    const [planInsert] = await db.insert(schema.researchPlans).values({
      publicId: planPublicId, projectId, manuscriptId, inputRevisionId: revisionId,
      title: `${label}-研究计划`, objective: "基于当前语料形成可核验研究结论",
      constraints: ["不编造引用"], requestedDeliverable: { kind: "chat_text" },
      requestKey: randomUUID(), requestHash: sha256(`${label}:plan-request`), createdBy: owner
    });
    const planId = Number(planInsert.insertId);
    const planVersionPublicId = randomUUID();
    const [versionInsert] = await db.insert(schema.researchPlanVersions).values({
      publicId: planVersionPublicId, projectId, planId, versionNo: 1, status: "approved",
      contentHash: planHash, planJson: validatedPlan.plan, topologicalOrder: validatedPlan.topologicalOrder,
      modelAlias: "integration-fixture", modelMode: "user", promptVersion: "fixture-v1",
      schemaContractVersion: "research-plan-v1", requestKey: randomUUID(),
      requestHash: sha256(`${label}:version-request`), createdBy: owner,
      decisionKey: randomUUID(), decisionHash: sha256(`${label}:approve`), decidedBy: owner, decidedAt: new Date()
    });
    const planVersionId = Number(versionInsert.insertId);
    await db.update(schema.researchPlans).set({ currentVersionId: planVersionId })
      .where(drizzle.eq(schema.researchPlans.id, planId));
    return { projectId, planId, planPublicId, planVersionId, planVersionPublicId, planHash };
  }

  async function createCorpus(project: Awaited<ReturnType<typeof createProjectPlan>>, owner: number, label: string) {
    const [parserInsert] = await db.insert(schema.researchParserVersions).values({
      publicId: randomUUID(), projectId: project.projectId, parserName: "context-fixture",
      parserVersion: "v1", artifactDigest: "fixture", configHash: sha256(`${label}:parser`),
      supportedFormats: ["text/markdown"], capabilities: { deterministic: true }, createdBy: owner
    });
    const parserVersionId = Number(parserInsert.insertId);
    const [corpusInsert] = await db.insert(schema.researchCorpora).values({
      publicId: randomUUID(), projectId: project.projectId, name: `${label}-语料`, createdBy: owner
    });
    const corpusId = Number(corpusInsert.insertId);

    const createSource = async (sourceLabel: string, contents: string[]) => {
      const objectHash = sha256(`${label}:${sourceLabel}:object`);
      const [objectInsert] = await db.insert(schema.researchSourceObjects).values({
        publicId: randomUUID(), projectId: project.projectId, sha256: objectHash,
        byteSize: contents.join("\n").length, storageProvider: "local", storageBucket: "test",
        storageKey: `sha256/${objectHash.slice(0, 2)}/${objectHash}`,
        originalFilename: `${sourceLabel}.md`, mediaType: "text/markdown", detectedFormat: "markdown", createdBy: owner
      });
      const objectId = Number(objectInsert.insertId);
      const [sourceInsert] = await db.insert(schema.researchSources).values({
        projectId: project.projectId, canonicalType: "upload", canonicalKey: `${label}:${sourceLabel}`,
        title: `${sourceLabel} 文献`, sourceType: "article", provider: "private_upload", createdBy: owner
      });
      const sourceId = Number(sourceInsert.insertId);
      const [snapshotInsert] = await db.insert(schema.sourceSnapshots).values({
        projectId: project.projectId, sourceId, objectId, contentHash: objectHash,
        snapshotType: "fulltext", provider: "private_upload", rawPayload: { fixture: sourceLabel },
        retrievedAt: new Date(), parserVersion: "fixture-v1"
      });
      const snapshotId = Number(snapshotInsert.insertId);
      const [corpusSourceInsert] = await db.insert(schema.researchCorpusSources).values({
        publicId: randomUUID(), projectId: project.projectId, corpusId, sourceId, snapshotId,
        objectId, status: "ready", createdBy: owner
      });
      const corpusSourceId = Number(corpusSourceInsert.insertId);
      const [jobInsert] = await db.insert(schema.researchIngestionJobs).values({
        publicId: randomUUID(), projectId: project.projectId, corpusId, corpusSourceId, snapshotId,
        parserVersionId, requestKey: randomUUID(), inputHash: sha256(`${sourceLabel}:ingestion`),
        status: "completed", phase: "finalize", createdBy: owner, completedAt: new Date()
      });
      const ingestionJobId = Number(jobInsert.insertId);
      const chunkIds: number[] = [];
      for (let ordinal = 0; ordinal < contents.length; ordinal += 1) {
        const content = contents[ordinal]!;
        const [chunkInsert] = await db.insert(schema.researchSourceChunks).values({
          publicId: randomUUID(), projectId: project.projectId, corpusSourceId, snapshotId,
          ingestionJobId, parserVersionId, chunkKey: sha256(`${sourceLabel}:chunk:${ordinal}`), ordinal,
          strategy: "fixture", strategyVersion: "v1", sectionPath: [sourceLabel],
          content, contentHash: sha256(content), status: "active"
        });
        chunkIds.push(Number(chunkInsert.insertId));
      }
      await db.insert(schema.researchCorpusSourceHeads).values({
        projectId: project.projectId, corpusSourceId, snapshotId, ingestionJobId,
        generation: 1, activatedAt: new Date()
      });
      return { objectId, corpusSourceId, snapshotId, ingestionJobId, parserVersionId, chunkIds };
    };
    return { corpusId, createSource };
  }

  const projectA = await createProjectPlan(ownerId, "甲项目", [
    { userId: editorId, role: "editor" },
    { userId: reviewerId, role: "reviewer" },
    { userId: viewerId, role: "viewer" }
  ]);
  const corpusA = await createCorpus(projectA, ownerId, "甲项目");
  const sourceA1 = await corpusA.createSource("甲来源", [
    `量子 ${"甲".repeat(160)}`,
    `量子 ${"乙".repeat(150)}`
  ]);
  const sourceA2 = await corpusA.createSource("乙来源", [
    `量子 ${"丙".repeat(420)}`,
    `量子 ${"丁".repeat(410)}`
  ]);
  const projectB = await createProjectPlan(outsiderId, "乙项目", []);
  const corpusB = await createCorpus(projectB, outsiderId, "乙项目");
  await corpusB.createSource("乙项目来源", ["量子 乙项目私有正文"]);

  const createInput = (overrides: Partial<{
    projectId: number; planId: string; planVersionId: string; planContentHash: string;
    corpusIds: number[]; query: string; maxTokens: number; maxItemsPerSource: number; requestKey: string;
  }> = {}) => ({
    projectId: projectA.projectId,
    planId: projectA.planPublicId,
    planVersionId: projectA.planVersionPublicId,
    planContentHash: projectA.planHash,
    corpusIds: [corpusA.corpusId],
    query: "量子",
    maxTokens: 5_000,
    maxItemsPerSource: 10,
    requestKey: randomUUID(),
    ...overrides
  });
  const expectCode = async (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });
  const writeSnapshot = async () => {
    const packets = await db.select({ id: schema.researchContextPackets.id }).from(schema.researchContextPackets)
      .where(drizzle.inArray(schema.researchContextPackets.projectId, projectIds));
    const packetIds = packets.map((item) => item.id);
    return {
      packets: packets.length,
      items: packetIds.length ? (await db.select({ id: schema.researchContextPacketItems.id })
        .from(schema.researchContextPacketItems).where(drizzle.inArray(schema.researchContextPacketItems.packetId, packetIds))).length : 0,
      audits: (await db.select({ id: schema.auditLogs.id }).from(schema.auditLogs).where(drizzle.and(
        drizzle.inArray(schema.auditLogs.actorId, userIds),
        drizzle.eq(schema.auditLogs.action, "research_context_packet.create")
      ))).length
    };
  };
  const runWriteSnapshot = async () => ({
    runs: (await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns)
      .where(drizzle.inArray(schema.agentRuns.userId, userIds))).length,
    bindings: (await db.select({ id: schema.agentRunResearchBindings.runId }).from(schema.agentRunResearchBindings)
      .innerJoin(schema.agentRuns, drizzle.eq(schema.agentRuns.id, schema.agentRunResearchBindings.runId))
      .where(drizzle.inArray(schema.agentRuns.userId, userIds))).length,
    nodes: (await db.select({ id: schema.researchPlanNodeRuns.id }).from(schema.researchPlanNodeRuns)
      .innerJoin(schema.agentRuns, drizzle.eq(schema.agentRuns.id, schema.researchPlanNodeRuns.runId))
      .where(drizzle.inArray(schema.agentRuns.userId, userIds))).length,
    audits: (await db.select({ id: schema.auditLogs.id }).from(schema.auditLogs).where(drizzle.and(
      drizzle.inArray(schema.auditLogs.actorId, userIds),
      drizzle.eq(schema.auditLogs.action, "research_plan.start_run")
    ))).length
  });
  const waitForRunStatus = async (
    caller: typeof ownerRoot,
    runId: string,
    expected: string[],
    timeoutMs = 5_000
  ) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const current = await caller.agentRuns.status({ id: runId });
      if (expected.includes(current.run.status)) return current.run;
      if (Date.now() >= deadline) assert.fail(`Agent ${runId} 未在期限内进入 ${expected.join("/")}，当前 ${current.run.status}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const startPacketRun = (caller: typeof ownerRoot, packet: { id: string; packetHash: string | null }) => caller.researchPlans.startRun({
    projectId: projectA.projectId,
    planId: projectA.planPublicId,
    planVersionId: projectA.planVersionPublicId,
    contentHash: projectA.planHash,
    requestKey: randomUUID(),
    sessionId: `packet-${randomUUID()}`,
    sourceSnapshotIds: [],
    contextPacketId: packet.id,
    contextPacketHash: packet.packetHash!
  });
  const approveWaitingRun = async (caller: typeof ownerRoot, run: Awaited<ReturnType<typeof waitForRunStatus>>) => {
    const node = run.planNodes.find((item) => item.status === "waiting_for_user");
    assert.ok(node?.approvalContext, "等待节点必须包含可校验批准指纹");
    return caller.agentRuns.decideNode({
      id: run.id,
      nodeId: node.id,
      decision: "approve",
      requestKey: randomUUID(),
      expectedRunVersion: run.version,
      expectedNodeVersion: node.version,
      approvalHash: node.approvalContext.approvalHash
    });
  };

  const ownerRequestKey = randomUUID();
  const ownerInput = createInput({ requestKey: ownerRequestKey });
  const ownerCreated = await appRouter.createCaller(context(ownerId)).researchContextPackets.create(ownerInput);
  assert.equal(ownerCreated.idempotent, false);
  assert.equal(ownerCreated.packet.status, "ready");
  assert.ok(ownerCreated.packet.selectedCount >= 2, "大预算包必须选中两个来源的正文");
  const ownerReplay = await owner.create(ownerInput);
  assert.equal(ownerReplay.idempotent, true);
  assert.equal(ownerReplay.packet.id, ownerCreated.packet.id);
  const beforeReplayConflict = await writeSnapshot();
  await expectCode(owner.create({ ...ownerInput, query: "量子纠错" }), "CONFLICT");
  assert.deepEqual(await writeSnapshot(), beforeReplayConflict, "幂等键异 payload 冲突必须零副作用");
  const beforeMassAssignment = await writeSnapshot();
  await expectCode((owner.create as unknown as (input: unknown) => Promise<unknown>)({
    ...createInput(),
    model: "attacker-model",
    baseUrl: "https://attacker.invalid",
    apiKey: "attacker-key",
    createdBy: outsiderId
  }), "BAD_REQUEST");
  assert.deepEqual(await writeSnapshot(), beforeMassAssignment, "strict mass assignment 拒绝必须零副作用");

  const editorCreated = await editor.create(createInput());
  assert.equal(editorCreated.idempotent, false);
  assert.equal(editorCreated.packet.selectedSourceCount, 2);
  const viewerRead = await appRouter.createCaller(context(viewerId)).researchContextPackets.byId({
    projectId: projectA.projectId, packetId: ownerCreated.packet.id
  });
  const reviewerRead = await reviewer.byId({ projectId: projectA.projectId, packetId: ownerCreated.packet.id });
  assert.equal(viewerRead.packet.contentAvailable, true);
  assert.equal(reviewerRead.packet.contentAvailable, true);
  assert.ok(viewerRead.items.some((item) => item.decision === "selected" && item.excerpt));
  const viewerList = await appRouter.createCaller(context(viewerId)).researchContextPackets.list({
    projectId: projectA.projectId, limit: 30
  });
  const reviewerList = await reviewer.list({ projectId: projectA.projectId, planId: projectA.planPublicId, limit: 30 });
  assert.ok(viewerList.items.some((item) => item.id === ownerCreated.packet.id));
  assert.ok(reviewerList.items.some((item) => item.id === ownerCreated.packet.id));

  const beforeRoleDenials = await writeSnapshot();
  await expectCode(viewer.create(createInput()), "FORBIDDEN");
  await expectCode(reviewer.create(createInput()), "FORBIDDEN");
  await expectCode(outsider.create(createInput()), "NOT_FOUND");
  await expectCode(adminOutside.create(createInput()), "NOT_FOUND");
  await expectCode(outsider.list({ projectId: projectA.projectId, limit: 30 }), "NOT_FOUND");
  await expectCode(adminOutside.list({ projectId: projectA.projectId, limit: 30 }), "NOT_FOUND");
  assert.deepEqual(await writeSnapshot(), beforeRoleDenials, "角色拒绝前后 packet/item/audit 必须零副作用");

  const projectBPacket = await outsider.create(createInput({
    projectId: projectB.projectId,
    planId: projectB.planPublicId,
    planVersionId: projectB.planVersionPublicId,
    planContentHash: projectB.planHash,
    corpusIds: [corpusB.corpusId]
  }));
  const beforeIdSwaps = await writeSnapshot();
  await expectCode(owner.create(createInput({ projectId: projectB.projectId })), "NOT_FOUND");
  await expectCode(owner.create(createInput({ planId: projectB.planPublicId, planVersionId: projectB.planVersionPublicId })), "NOT_FOUND");
  await expectCode(owner.create(createInput({ planVersionId: projectB.planVersionPublicId })), "NOT_FOUND");
  await expectCode(owner.create(createInput({ corpusIds: [corpusB.corpusId] })), "NOT_FOUND");
  await expectCode(owner.byId({ projectId: projectA.projectId, packetId: projectBPacket.packet.id }), "NOT_FOUND");
  await expectCode(owner.byId({ projectId: projectB.projectId, packetId: ownerCreated.packet.id }), "NOT_FOUND");
  assert.equal((await owner.list({
    projectId: projectA.projectId, planId: projectB.planPublicId, limit: 30
  })).items.length, 0, "跨项目 planId 过滤不得返回 B 项目上下文包");
  assert.deepEqual(await writeSnapshot(), beforeIdSwaps, "project/plan/version/corpus/packet ID 置换必须零副作用");

  const budgetInput = createInput({ maxTokens: 512, maxItemsPerSource: 1 });
  const budgetFirst = await owner.create(budgetInput);
  const budgetSecond = await owner.create(createInput({ maxTokens: 512, maxItemsPerSource: 1 }));
  const [budgetFirstRead, budgetSecondRead] = await Promise.all([
    owner.byId({ projectId: projectA.projectId, packetId: budgetFirst.packet.id }),
    owner.byId({ projectId: projectA.projectId, packetId: budgetSecond.packet.id })
  ]);
  assert.equal(budgetFirst.packet.usedTokens <= budgetFirst.packet.maxTokens, true);
  assert.equal(budgetFirst.packet.selectedSourceCount <= 2, true);
  assert.deepEqual(
    budgetFirstRead.items.map(({ ordinal, decision, reason, estimatedTokens }) => ({ ordinal, decision, reason, estimatedTokens })),
    budgetSecondRead.items.map(({ ordinal, decision, reason, estimatedTokens }) => ({ ordinal, decision, reason, estimatedTokens })),
    "相同候选、预算和来源 cap 必须产生稳定决策"
  );
  assert.ok(budgetFirstRead.items.some((item) => item.reason === "rejected_source_cap"));
  assert.ok(budgetFirstRead.items.some((item) => item.reason === "rejected_budget"));

  const forbiddenKeys = new Set([
    "requestKey", "queryHash", "createdBy", "errorCode", "errorMessage",
    "chunkId", "summaryNodeId", "corpusSourceId", "snapshotId", "ingestionJobId",
    "planInternalId", "planVersionInternalId"
  ]);
  const inspectDto = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(inspectDto);
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      assert.equal(forbiddenKeys.has(key), false, `公开 DTO 泄漏内部字段：${key}`);
      inspectDto(item);
    }
  };
  inspectDto(ownerCreated);
  inspectDto(viewerRead);
  inspectDto(viewerList);

  const resolved = await packetStore.resolveReadyResearchContextPacket({
    projectId: projectA.projectId,
    packetPublicId: ownerCreated.packet.id,
    packetHash: ownerCreated.packet.packetHash!,
    planId: projectA.planId,
    planVersionId: projectA.planVersionId,
    planContentHash: projectA.planHash
  });
  assert.deepEqual(resolved.sourceSnapshotIds, [sourceA1.snapshotId, sourceA2.snapshotId].sort((a, b) => a - b));

  // startRun 必须把批准计划、版本/hash、上下文包/hash 和解析代精确冻结；retrieve
  // 只能消费 packet 中 decision=selected 的项目，不能把同包 rejected 候选偷带入输出。
  const selectedRows = await db.select({
    decision: schema.researchContextPacketItems.decision,
    snapshotId: schema.researchContextPacketItems.snapshotId,
    content: schema.researchSourceChunks.content
  }).from(schema.researchContextPacketItems).innerJoin(schema.researchContextPackets, drizzle.and(
    drizzle.eq(schema.researchContextPackets.id, schema.researchContextPacketItems.packetId),
    drizzle.eq(schema.researchContextPackets.projectId, schema.researchContextPacketItems.projectId)
  )).innerJoin(schema.researchSourceChunks, drizzle.and(
    drizzle.eq(schema.researchSourceChunks.id, schema.researchContextPacketItems.chunkId),
    drizzle.eq(schema.researchSourceChunks.projectId, schema.researchContextPacketItems.projectId)
  )).where(drizzle.and(
    drizzle.eq(schema.researchContextPackets.publicId, budgetFirst.packet.id),
    drizzle.eq(schema.researchContextPackets.projectId, projectA.projectId)
  ));
  const selectedContents = selectedRows.filter((item) => item.decision === "selected").map((item) => item.content);
  const rejectedContents = selectedRows.filter((item) => item.decision === "rejected").map((item) => item.content);
  assert.ok(selectedContents.length > 0 && rejectedContents.length > 0);

  const startedForHead = await startPacketRun(ownerRoot, budgetFirst.packet);
  const waitingForHead = await waitForRunStatus(ownerRoot, startedForHead.run.id, ["waiting_for_user"]);
  const [headBinding] = await db.select().from(schema.agentRunResearchBindings)
    .innerJoin(schema.agentRuns, drizzle.eq(schema.agentRuns.id, schema.agentRunResearchBindings.runId))
    .where(drizzle.eq(schema.agentRuns.publicId, startedForHead.run.id)).limit(1);
  assert.equal(headBinding?.agent_run_research_bindings.planId, projectA.planId);
  assert.equal(headBinding?.agent_run_research_bindings.planVersionId, projectA.planVersionId);
  assert.equal(headBinding?.agent_run_research_bindings.planContentHash, projectA.planHash);
  assert.equal(headBinding?.agent_run_research_bindings.contextPacketHash, budgetFirst.packet.packetHash);
  const frozenRunSources = await db.select({ snapshotId: schema.agentRunResearchSources.sourceSnapshotId })
    .from(schema.agentRunResearchSources)
    .innerJoin(schema.agentRuns, drizzle.eq(schema.agentRuns.id, schema.agentRunResearchSources.runId))
    .where(drizzle.eq(schema.agentRuns.publicId, startedForHead.run.id))
    .orderBy(schema.agentRunResearchSources.sourceSnapshotId);
  assert.deepEqual(frozenRunSources.map((item) => item.snapshotId),
    [...new Set(selectedRows.filter((item) => item.decision === "selected")
      .map((item) => item.snapshotId))].sort((left, right) => left - right));
  const [retrieveNode] = await db.select().from(schema.researchPlanNodeRuns)
    .innerJoin(schema.agentRuns, drizzle.eq(schema.agentRuns.id, schema.researchPlanNodeRuns.runId))
    .where(drizzle.and(
      drizzle.eq(schema.agentRuns.publicId, startedForHead.run.id),
      drizzle.eq(schema.researchPlanNodeRuns.nodeKey, "retrieve")
    )).limit(1);
  assert.equal(retrieveNode?.research_plan_node_runs.status, "succeeded");
  for (const content of selectedContents) assert.ok(retrieveNode!.research_plan_node_runs.outputContent?.includes(content));
  for (const content of rejectedContents) assert.equal(retrieveNode!.research_plan_node_runs.outputContent?.includes(content), false);

  const beforeStartDenials = await runWriteSnapshot();
  await expectCode(ownerRoot.researchPlans.startRun({
    projectId: projectA.projectId, planId: projectA.planPublicId,
    planVersionId: projectA.planVersionPublicId, contentHash: projectA.planHash,
    requestKey: randomUUID(), sessionId: `bad-hash-${randomUUID()}`, sourceSnapshotIds: [],
    contextPacketId: budgetFirst.packet.id, contextPacketHash: "0".repeat(64)
  }), "NOT_FOUND");
  await expectCode(ownerRoot.researchPlans.startRun({
    projectId: projectA.projectId, planId: projectA.planPublicId,
    planVersionId: projectA.planVersionPublicId, contentHash: projectA.planHash,
    requestKey: randomUUID(), sessionId: `foreign-packet-${randomUUID()}`, sourceSnapshotIds: [],
    contextPacketId: projectBPacket.packet.id, contextPacketHash: projectBPacket.packet.packetHash!
  }), "NOT_FOUND");
  assert.deepEqual(await runWriteSnapshot(), beforeStartDenials,
    "packet/hash/project ID 置换拒绝前后 run/binding/node/audit 必须零副作用");

  await approveWaitingRun(ownerRoot, waitingForHead);
  const completedBeforeHeadSwitch = await waitForRunStatus(ownerRoot, startedForHead.run.id, ["completed"]);
  assert.ok(completedBeforeHeadSwitch.answer && selectedContents.some((content) => completedBeforeHeadSwitch.answer!.includes(content)));
  for (const content of rejectedContents) assert.equal(completedBeforeHeadSwitch.answer?.includes(content), false);
  assert.equal(completedBeforeHeadSwitch.answer?.includes("乙项目私有正文"), false, "B 项目 sentinel 不得进入 A 项目产物");
  const waitingRun = await startPacketRun(editorRoot, editorCreated.packet);
  const waitingBeforeHeadSwitch = await waitForRunStatus(editorRoot, waitingRun.run.id, ["waiting_for_user"]);
  assert.ok(waitingBeforeHeadSwitch.planNodes.some((node) => node.approvalContext?.preview));
  const beforeRunIdSwaps = await runWriteSnapshot();
  await expectCode(ownerRoot.agentRuns.status({ id: waitingBeforeHeadSwitch.id }), "NOT_FOUND");
  await expectCode(appRouter.createCaller(context(outsiderId)).agentRuns.status({ id: completedBeforeHeadSwitch.id }), "NOT_FOUND");
  assert.deepEqual(await runWriteSnapshot(), beforeRunIdSwaps, "A/B run ID 置换拒绝必须零副作用");

  const [replacementJob] = await db.insert(schema.researchIngestionJobs).values({
    publicId: randomUUID(), projectId: projectA.projectId, corpusId: corpusA.corpusId,
    corpusSourceId: sourceA1.corpusSourceId, snapshotId: sourceA1.snapshotId,
    parserVersionId: sourceA1.parserVersionId, requestKey: randomUUID(), inputHash: sha256("replacement-head"),
    status: "completed", phase: "finalize", createdBy: ownerId, completedAt: new Date()
  });
  const replacementJobId = Number(replacementJob.insertId);
  await db.update(schema.researchCorpusSourceHeads).set({
    ingestionJobId: replacementJobId,
    generation: drizzle.sql`${schema.researchCorpusSourceHeads.generation} + 1`,
    activatedAt: new Date()
  }).where(drizzle.and(
    drizzle.eq(schema.researchCorpusSourceHeads.projectId, projectA.projectId),
    drizzle.eq(schema.researchCorpusSourceHeads.corpusSourceId, sourceA1.corpusSourceId)
  ));
  const afterHeadSwitch = await owner.byId({ projectId: projectA.projectId, packetId: ownerCreated.packet.id });
  assert.equal(afterHeadSwitch.packet.effectiveStatus, "invalidated");
  assert.equal(afterHeadSwitch.packet.contentAvailable, false);
  assert.equal(afterHeadSwitch.items.every((item) => item.excerpt === null), true);
  await expectCode(packetStore.resolveReadyResearchContextPacket({
    projectId: projectA.projectId, packetPublicId: ownerCreated.packet.id,
    packetHash: ownerCreated.packet.packetHash!, planId: projectA.planId,
    planVersionId: projectA.planVersionId, planContentHash: projectA.planHash
  }), "CONFLICT");
  const beforeInvalidHeadStart = await runWriteSnapshot();
  await expectCode(startPacketRun(ownerRoot, budgetFirst.packet), "CONFLICT");
  assert.deepEqual(await runWriteSnapshot(), beforeInvalidHeadStart,
    "head 已切换时拒绝启动必须保持 run/binding/node/audit 零副作用");
  const completedAfterHeadSwitch = await ownerRoot.agentRuns.status({ id: completedBeforeHeadSwitch.id });
  assert.equal(completedAfterHeadSwitch.run.answer, null, "解析代失效后历史终态不得继续返回正文");
  const waitingAfterHeadSwitch = await editorRoot.agentRuns.status({ id: waitingBeforeHeadSwitch.id });
  assert.equal(waitingAfterHeadSwitch.run.planNodes.every((node) => node.approvalContext === null), true,
    "解析代失效后等待节点不得通过 preview 泄漏已生成正文");
  const completedEventsAfterHeadSwitch = await ownerRoot.agentRuns.events({ id: completedBeforeHeadSwitch.id, afterId: 0, limit: 200 });
  assert.equal(completedEventsAfterHeadSwitch.items.filter((event) => event.type === "replace" || event.type === "delta")
    .every((event) => (event.payload as { redacted?: boolean }).redacted === true), true,
  "解析代失效后历史流事件必须动态遮蔽正文");
  await approveWaitingRun(editorRoot, waitingBeforeHeadSwitch);
  const cancelledAfterHeadSwitch = await waitForRunStatus(editorRoot, waitingBeforeHeadSwitch.id, ["cancelled"]);
  assert.equal(cancelledAfterHeadSwitch.errorCategory, "research_context_invalidated");
  assert.equal(cancelledAfterHeadSwitch.planNodes.every((node) => node.approvalContext === null), true);

  await db.update(schema.researchCorpusSourceHeads).set({
    ingestionJobId: sourceA1.ingestionJobId,
    generation: drizzle.sql`${schema.researchCorpusSourceHeads.generation} + 1`,
    activatedAt: new Date()
  }).where(drizzle.and(
    drizzle.eq(schema.researchCorpusSourceHeads.projectId, projectA.projectId),
    drizzle.eq(schema.researchCorpusSourceHeads.corpusSourceId, sourceA1.corpusSourceId)
  ));
  const completedBeforeRevokeStart = await startPacketRun(ownerRoot, ownerCreated.packet);
  const completedBeforeRevokeWaiting = await waitForRunStatus(ownerRoot, completedBeforeRevokeStart.run.id, ["waiting_for_user"]);
  await approveWaitingRun(ownerRoot, completedBeforeRevokeWaiting);
  const completedBeforeRevoke = await waitForRunStatus(ownerRoot, completedBeforeRevokeStart.run.id, ["completed"]);
  const waitingBeforeRevokeStart = await startPacketRun(editorRoot, editorCreated.packet);
  const waitingBeforeRevoke = await waitForRunStatus(editorRoot, waitingBeforeRevokeStart.run.id, ["waiting_for_user"]);
  const revokeResult = await ownerRoot.researchCorpora.sources.revoke({
    projectId: projectA.projectId,
    corpusSourceId: sourceA2.corpusSourceId,
    expectedVersion: 1,
    scope: "corpus",
    reason: "隔离测试验证来源撤权后 Agent 输出零泄漏"
  });
  assert.equal(revokeResult.status, "revoked");
  const afterRevoke = await owner.byId({ projectId: projectA.projectId, packetId: editorCreated.packet.id });
  assert.equal(afterRevoke.packet.effectiveStatus, "invalidated");
  assert.equal(afterRevoke.items.every((item) => item.excerpt === null), true);
  await expectCode(packetStore.resolveReadyResearchContextPacket({
    projectId: projectA.projectId, packetPublicId: editorCreated.packet.id,
    packetHash: editorCreated.packet.packetHash!, planId: projectA.planId,
    planVersionId: projectA.planVersionId, planContentHash: projectA.planHash
  }), "NOT_FOUND");

  const completedAfterRevoke = await ownerRoot.agentRuns.status({ id: completedBeforeRevoke.id });
  const waitingAfterRevoke = await editorRoot.agentRuns.status({ id: waitingBeforeRevoke.id });
  assert.equal(completedAfterRevoke.run.answer, null);
  assert.equal(waitingAfterRevoke.run.status, "cancelled");
  assert.equal(completedAfterRevoke.run.planNodes.every((node) => node.approvalContext === null), true);
  const revokedEvents = await ownerRoot.agentRuns.events({ id: completedBeforeRevoke.id, afterId: 0, limit: 200 });
  assert.equal(revokedEvents.items.filter((event) => event.type === "replace" || event.type === "delta")
    .every((event) => (event.payload as { redacted?: boolean }).redacted === true), true);

  await db.update(schema.researchCorpusSources).set({ status: "ready", revokedAt: null })
    .where(drizzle.and(
      drizzle.eq(schema.researchCorpusSources.projectId, projectA.projectId),
      drizzle.eq(schema.researchCorpusSources.id, sourceA2.corpusSourceId)
    ));
  const objectRevocationPacket = await owner.create(createInput({
    requestKey: randomUUID(),
    query: "量子 当前仍可用来源"
  }));
  const runsBeforeObjectRevocationStart = (await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns)).length;
  await db.update(schema.researchSourceObjects).set({ revokedAt: new Date() })
    .where(drizzle.and(
      drizzle.eq(schema.researchSourceObjects.projectId, projectA.projectId),
      drizzle.eq(schema.researchSourceObjects.id, sourceA1.objectId)
    ));
  const afterObjectRevoke = await owner.byId({
    projectId: projectA.projectId, packetId: objectRevocationPacket.packet.id
  });
  assert.equal(afterObjectRevoke.packet.effectiveStatus, "invalidated");
  assert.equal(afterObjectRevoke.items.every((item) => item.excerpt === null), true);
  await expectCode(packetStore.resolveReadyResearchContextPacket({
    projectId: projectA.projectId, packetPublicId: objectRevocationPacket.packet.id,
    packetHash: objectRevocationPacket.packet.packetHash!, planId: projectA.planId,
    planVersionId: projectA.planVersionId, planContentHash: projectA.planHash
  }), "CONFLICT");
  await expectCode(startPacketRun(ownerRoot, objectRevocationPacket.packet), "CONFLICT");
  assert.equal((await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns)).length,
    runsBeforeObjectRevocationStart, "对象撤权后的 Agent 绑定拒绝必须零副作用");
});
