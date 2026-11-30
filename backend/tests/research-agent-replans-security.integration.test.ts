import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("科研 Agent replan 在并发、撤权、归档与 plan head 变化下保持原子血缘和零副作用", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "replan 安全测试只能运行在隔离库");
  const [{ appRouter }, runStore, store, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"), import("../src/lib/agent-run-store.ts"),
    import("../src/lib/research-agent-replan-store.ts"), import("../src/db/client.ts"),
    import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  type AuditRecord = typeof schema.auditLogs.$inferInsert;
  assert.equal(typeof store.proposeOwnedResearchAgentReplan, "function", "缺少 replan propose store");
  assert.equal(typeof store.decideOwnedResearchAgentReplan, "function", "缺少 replan decide store");

  const marker = randomUUID();
  const ids = { owner: 989_821, editor: 989_822, outsider: 989_823, admin: 989_824, ownerB: 989_825 } as const;
  const userIds = Object.values(ids);
  const projectIds: number[] = [];
  const previousPlannerMode = process.env.RESEARCH_PLANNER_MODE;
  process.env.RESEARCH_PLANNER_MODE = "deterministic";
  const context = (id: number, role: "user" | "admin" = "user") => ({
    user: { id, name: `Replan 安全 ${id}`, role }, authMethod: "local" as const,
    requestId: `replan-security-${marker}-${id}`, clientAddressHash: "replan-security"
  });
  const owner = appRouter.createCaller(context(ids.owner));
  const editor = appRouter.createCaller(context(ids.editor));
  const ownerB = appRouter.createCaller(context(ids.ownerB));

  t.after(async () => {
    try {
      const runs = await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns)
        .where(drizzle.inArray(schema.agentRuns.userId, userIds));
      const runIds = runs.map((row) => row.id);
      if (runIds.length) {
        await db.update(schema.agentRunResearchBindings).set({ outputProposalId: null })
          .where(drizzle.inArray(schema.agentRunResearchBindings.runId, runIds));
        await db.delete(schema.agentRunCommands).where(drizzle.inArray(schema.agentRunCommands.runId, runIds));
        await db.delete(schema.agentRunReplanNodes).where(drizzle.inArray(schema.agentRunReplanNodes.runId, runIds));
        await db.delete(schema.agentRunReplans).where(drizzle.inArray(schema.agentRunReplans.runId, runIds));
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
    } finally {
      if (previousPlannerMode === undefined) delete process.env.RESEARCH_PLANNER_MODE;
      else process.env.RESEARCH_PLANNER_MODE = previousPlannerMode;
      await removeResearchTestUsers(userIds);
      await pool.end();
    }
  });

  await seedResearchTestUsers(userIds.map((id) => ({ id })));
  await db.update(schema.users).set({ role: "admin" }).where(drizzle.eq(schema.users.id, ids.admin));

  async function project(caller: typeof owner, label: string) {
    const created = await caller.researchProjects.create({ title: `${label}-${marker}` });
    projectIds.push(created.id);
    const manuscriptCreated = await caller.researchManuscripts.create({ projectId: created.id, title: `${label}论文`, firstHeading: "引言" });
    const manuscript = await caller.researchManuscripts.byId({ projectId: created.id, manuscriptId: manuscriptCreated.id });
    assert.ok(manuscript);
    const draft = await caller.researchPlans.create({
      projectId: created.id, manuscriptId: manuscriptCreated.id, manuscriptVersion: manuscript.version,
      inputRevisionId: manuscript.currentRevision.id, requestKey: randomUUID(), title: `${label}计划`,
      objective: "冻结证据后形成结构化研究文本", constraints: [], sourceRequirements: []
    });
    await caller.researchPlans.decide({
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
      revisionId: manuscript.currentRevision.id, lineage };
  }
  const projectA = await project(owner, "编辑者项目");
  await db.insert(schema.projectMembers).values({ projectId: projectA.id, userId: ids.editor, role: "editor" });
  const removeRaceProject = await project(owner, "撤权竞态项目");
  await db.insert(schema.projectMembers).values({ projectId: removeRaceProject.id, userId: ids.editor, role: "editor" });
  const [editorMember] = await db.select().from(schema.projectMembers).where(drizzle.and(
    drizzle.eq(schema.projectMembers.projectId, removeRaceProject.id), drizzle.eq(schema.projectMembers.userId, ids.editor)
  ));
  assert.ok(editorMember);
  const ownerProject = await project(editor, "创建者为所有者项目");
  const headRaceProject = await project(editor, "计划头竞态项目");
  const archiveRaceProject = await project(editor, "归档竞态项目");
  const projectB = await project(ownerB, "乙项目");

  async function pausedRunFor(caller: typeof owner, userId: number, value: typeof projectA, label: string) {
    const started = await runStore.startAgentRun({
      userId, requestKey: randomUUID(), sessionId: `${label}-${marker}`, goal: `${label}任务`, plannedTools: [],
      researchContext: { projectId: value.id, manuscriptId: value.manuscriptId, inputRevisionId: value.revisionId,
        sourceSnapshotIds: [], approvedPlan: value.lineage }
    });
    await caller.agentRuns.pause({ id: started.row.publicId, expectedRunVersion: started.row.version, requestKey: randomUUID() });
    const [row] = await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, started.row.id));
    assert.ok(row && row.status === "paused");
    return { ...started, row };
  }
  const audit = (actorId: number, action: string, targetId: string): AuditRecord => ({
    actorId, actorRole: "user", action, targetType: "agent_run", targetId,
    afterValue: { securityTest: true }, outcome: "success"
  });
  const expectCode = async (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });
  async function targetFor(runId: number, ordinal = 1) {
    const nodes = await db.select().from(schema.researchPlanNodeRuns)
      .where(drizzle.eq(schema.researchPlanNodeRuns.runId, runId)).orderBy(schema.researchPlanNodeRuns.ordinal);
    assert.ok(nodes[ordinal]);
    return nodes[ordinal]!;
  }

  const editorRun = await pausedRunFor(editor, ids.editor, projectA, "editor-concurrent");
  const editorTarget = await targetFor(editorRun.row.id);
  const proposeInput = {
    runPublicId: editorRun.row.publicId, nodePublicId: editorTarget.publicId, userId: ids.editor,
    expectedRunVersion: editorRun.row.version, expectedNodeVersion: editorTarget.version,
    requestKey: randomUUID(), constraint: "仅保留有冻结证据支持的因果判断",
    auditRecord: audit(ids.editor, "research_agent.replan_propose", editorRun.row.publicId)
  };
  const proposedConcurrent = await Promise.all(Array.from({ length: 20 }, () =>
    store.proposeOwnedResearchAgentReplan(proposeInput)));
  assert.equal(new Set(proposedConcurrent.map((item) => item.replan.id)).size, 1);
  assert.equal(proposedConcurrent.filter((item) => !item.idempotent).length, 1,
    "20 路 propose 同 key 只能一个事务创建 preview");
  assert.equal((await db.select({ count: drizzle.count() }).from(schema.agentRunReplans)
    .where(drizzle.eq(schema.agentRunReplans.runId, editorRun.row.id)))[0]?.count, 1);
  const preview = proposedConcurrent[0]!.replan;
  assert.equal((await store.listOwnedResearchAgentReplans({ runPublicId: editorRun.row.publicId, userId: ids.editor })).length, 1);
  await expectCode(store.proposeOwnedResearchAgentReplan({ ...proposeInput, constraint: "同 key 不同约束" }), "CONFLICT");
  await expectCode(store.proposeOwnedResearchAgentReplan({ ...proposeInput, requestKey: randomUUID() }), "CONFLICT");

  const [pausedEditorRun] = await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, editorRun.row.id));
  assert.ok(pausedEditorRun);
  const decideInput = {
    runPublicId: editorRun.row.publicId, replanPublicId: preview.id, userId: ids.editor,
    decision: "approve" as const, expectedRunVersion: pausedEditorRun.version,
    expectedReplanVersion: preview.version, previewHash: preview.previewHash, requestKey: randomUUID(),
    auditRecord: audit(ids.editor, "research_agent.replan_approve", preview.id)
  };
  const [pauseCommand] = await db.select().from(schema.agentRunCommands)
    .where(drizzle.and(drizzle.eq(schema.agentRunCommands.runId, editorRun.row.id),
      drizzle.eq(schema.agentRunCommands.commandType, "pause"))).limit(1);
  assert.ok(pauseCommand);
  await expectCode(store.decideOwnedResearchAgentReplan({
    ...decideInput, requestKey: pauseCommand.requestKey
  }), "CONFLICT");
  assert.equal((await store.listOwnedResearchAgentReplans({
    runPublicId: editorRun.row.publicId, userId: ids.editor
  }))[0]?.status, "proposed", "控制命令 requestKey 冲突不得改变 preview");
  const decidedConcurrent = await Promise.all(Array.from({ length: 20 }, () =>
    store.decideOwnedResearchAgentReplan(decideInput)));
  assert.equal(new Set(decidedConcurrent.map((item) => item.commandId)).size, 1);
  assert.equal(decidedConcurrent.filter((item) => !item.idempotent).length, 1,
    "20 路 approve 同 key 只能一个事务切换 binding");
  assert.ok(decidedConcurrent.every((item) => item.replan.status === "approved"));
  const [editorBinding] = await db.select().from(schema.agentRunResearchBindings)
    .where(drizzle.eq(schema.agentRunResearchBindings.runId, editorRun.row.id));
  assert.ok(editorBinding);
  const activeEditorNodes = await db.select().from(schema.researchPlanNodeRuns).where(drizzle.and(
    drizzle.eq(schema.researchPlanNodeRuns.runId, editorRun.row.id),
    drizzle.ne(schema.researchPlanNodeRuns.status, "superseded")
  ));
  assert.ok(activeEditorNodes.length > 0 && activeEditorNodes.every((node) => node.planVersionId === editorBinding.planVersionId),
    "approve 后 active node 只能属于 binding 当前 candidate version");

  const ownerRun = await pausedRunFor(editor, ids.editor, ownerProject, "owner-success");
  const ownerTarget = await targetFor(ownerRun.row.id, 0);
  const ownerPreview = await store.proposeOwnedResearchAgentReplan({
    runPublicId: ownerRun.row.publicId, nodePublicId: ownerTarget.publicId, userId: ids.editor,
    expectedRunVersion: ownerRun.row.version, expectedNodeVersion: ownerTarget.version,
    requestKey: randomUUID(), constraint: "创建者作为项目 owner 也可提出修订",
    auditRecord: audit(ids.editor, "research_agent.replan_propose", ownerRun.row.publicId)
  });
  assert.equal(ownerPreview.replan.status, "proposed");

  const headRaceRun = await pausedRunFor(editor, ids.editor, headRaceProject, "head-race");
  const headTarget = await targetFor(headRaceRun.row.id);
  const headPreview = await store.proposeOwnedResearchAgentReplan({
    runPublicId: headRaceRun.row.publicId, nodePublicId: headTarget.publicId, userId: ids.editor,
    expectedRunVersion: headRaceRun.row.version, expectedNodeVersion: headTarget.version,
    requestKey: randomUUID(), constraint: "head race", auditRecord: audit(ids.editor, "research_agent.replan_propose", headRaceRun.row.publicId)
  });
  const [headReplanRow] = await db.select().from(schema.agentRunReplans)
    .where(drizzle.eq(schema.agentRunReplans.publicId, headPreview.replan.id));
  const [baseVersion] = await db.select().from(schema.researchPlanVersions)
    .where(drizzle.eq(schema.researchPlanVersions.id, headReplanRow!.basePlanVersionId));
  const competingHash = "c".repeat(64);
  const [competingInsert] = await db.insert(schema.researchPlanVersions).values({
    publicId: randomUUID(), projectId: headReplanRow!.projectId, planId: headReplanRow!.planId,
    versionNo: baseVersion!.versionNo + 2, parentVersionId: baseVersion!.id, status: "approved",
    contentHash: competingHash, planJson: baseVersion!.planJson, topologicalOrder: baseVersion!.topologicalOrder,
    modelAlias: "deterministic-v1", modelMode: "user", promptVersion: "security-fixture",
    schemaContractVersion: "research-plan-v1", requestKey: randomUUID(), requestHash: "d".repeat(64),
    changeSummary: "并发 head fixture", createdBy: ids.editor
  });
  await db.update(schema.researchPlans).set({ currentVersionId: Number(competingInsert.insertId), version: drizzle.sql`${schema.researchPlans.version} + 1` })
    .where(drizzle.eq(schema.researchPlans.id, headReplanRow!.planId));
  const [headRacePaused] = await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, headRaceRun.row.id));
  const bindingBeforeHeadDecision = await db.select().from(schema.agentRunResearchBindings)
    .where(drizzle.eq(schema.agentRunResearchBindings.runId, headRaceRun.row.id));
  await expectCode(store.decideOwnedResearchAgentReplan({
    runPublicId: headRaceRun.row.publicId, replanPublicId: headPreview.replan.id, userId: ids.editor,
    decision: "approve", expectedRunVersion: headRacePaused!.version,
    expectedReplanVersion: headPreview.replan.version, previewHash: headPreview.replan.previewHash,
    requestKey: randomUUID(), auditRecord: audit(ids.editor, "research_agent.replan_approve", headPreview.replan.id)
  }), "CONFLICT");
  assert.deepEqual(await db.select().from(schema.agentRunResearchBindings)
    .where(drizzle.eq(schema.agentRunResearchBindings.runId, headRaceRun.row.id)), bindingBeforeHeadDecision,
  "plan head 改变后 approve 必须零 binding 副作用");
  const rejectedStale = await store.decideOwnedResearchAgentReplan({
    runPublicId: headRaceRun.row.publicId, replanPublicId: headPreview.replan.id, userId: ids.editor,
    decision: "reject", expectedRunVersion: headRacePaused!.version,
    expectedReplanVersion: headPreview.replan.version, previewHash: headPreview.replan.previewHash,
    requestKey: randomUUID(), reason: "计划头已变化，终止陈旧预览",
    auditRecord: audit(ids.editor, "research_agent.replan_reject", headPreview.replan.id)
  });
  assert.equal(rejectedStale.replan.status, "rejected", "head 变化后仍须允许安全终止陈旧 preview");
  assert.equal((await db.select({ count: drizzle.count() }).from(schema.agentRunReplans).where(drizzle.and(
    drizzle.eq(schema.agentRunReplans.runId, headRaceRun.row.id),
    drizzle.eq(schema.agentRunReplans.status, "proposed")
  )))[0]?.count, 0, "陈旧 preview 拒绝后不得继续阻塞运行");

  const removeRaceRun = await pausedRunFor(editor, ids.editor, removeRaceProject, "remove-race");
  const removeTarget = await targetFor(removeRaceRun.row.id);
  const removePreview = await store.proposeOwnedResearchAgentReplan({
    runPublicId: removeRaceRun.row.publicId, nodePublicId: removeTarget.publicId, userId: ids.editor,
    expectedRunVersion: removeRaceRun.row.version, expectedNodeVersion: removeTarget.version,
    requestKey: randomUUID(), constraint: "remove race", auditRecord: audit(ids.editor, "research_agent.replan_propose", removeRaceRun.row.publicId)
  });
  const [removePaused] = await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, removeRaceRun.row.id));
  await Promise.allSettled([
    store.decideOwnedResearchAgentReplan({
      runPublicId: removeRaceRun.row.publicId, replanPublicId: removePreview.replan.id, userId: ids.editor,
      decision: "approve", expectedRunVersion: removePaused!.version, expectedReplanVersion: removePreview.replan.version,
      previewHash: removePreview.replan.previewHash, requestKey: randomUUID(),
      auditRecord: audit(ids.editor, "research_agent.replan_approve", removePreview.replan.id)
    }),
    owner.researchProjects.members.remove({ projectId: removeRaceProject.id, memberId: editorMember.id })
  ]);
  const [removedRun] = await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, removeRaceRun.row.id));
  assert.equal(removedRun?.status, "cancelled");
  assert.equal(removedRun?.terminationReason, "access_revoked");
  assert.equal(removedRun?.answer, null);
  await expectCode(store.listOwnedResearchAgentReplans({ runPublicId: removeRaceRun.row.publicId, userId: ids.editor }), "NOT_FOUND");

  const archiveRun = await pausedRunFor(editor, ids.editor, archiveRaceProject, "archive-race");
  const archiveTarget = await targetFor(archiveRun.row.id);
  const archivePreview = await store.proposeOwnedResearchAgentReplan({
    runPublicId: archiveRun.row.publicId, nodePublicId: archiveTarget.publicId, userId: ids.editor,
    expectedRunVersion: archiveRun.row.version, expectedNodeVersion: archiveTarget.version,
    requestKey: randomUUID(), constraint: "archive race", auditRecord: audit(ids.editor, "research_agent.replan_propose", archiveRun.row.publicId)
  });
  const [archivePaused] = await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, archiveRun.row.id));
  await Promise.allSettled([
    store.decideOwnedResearchAgentReplan({
      runPublicId: archiveRun.row.publicId, replanPublicId: archivePreview.replan.id, userId: ids.editor,
      decision: "approve", expectedRunVersion: archivePaused!.version, expectedReplanVersion: archivePreview.replan.version,
      previewHash: archivePreview.replan.previewHash, requestKey: randomUUID(),
      auditRecord: audit(ids.editor, "research_agent.replan_approve", archivePreview.replan.id)
    }),
    editor.researchProjects.archive({ projectId: archiveRaceProject.id, version: archiveRaceProject.version })
  ]);
  const [archivedProject] = await db.select().from(schema.researchProjects)
    .where(drizzle.eq(schema.researchProjects.id, archiveRaceProject.id));
  const [archivedRun] = await db.select().from(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, archiveRun.row.id));
  assert.equal(archivedProject?.status, "archived");
  assert.equal(archivedRun?.status, "cancelled");
  assert.equal(archivedRun?.answer, null);

  const projectBRun = await pausedRunFor(ownerB, ids.ownerB, projectB, "bola-b");
  const projectBTarget = await targetFor(projectBRun.row.id);
  await expectCode(store.proposeOwnedResearchAgentReplan({
    runPublicId: projectBRun.row.publicId, nodePublicId: projectBTarget.publicId, userId: ids.editor,
    expectedRunVersion: projectBRun.row.version, expectedNodeVersion: projectBTarget.version,
    requestKey: randomUUID(), constraint: "cross project denied",
    auditRecord: audit(ids.editor, "research_agent.replan_propose", projectBRun.row.publicId)
  }), "NOT_FOUND");
});
