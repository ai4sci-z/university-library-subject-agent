import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  cleanupResearchRevisionFixtures,
  createResearchRevisionFixture
} from "./fixtures/research-revision-test-fixture.ts";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function allKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (!value || typeof value !== "object") return keys;
  if (Array.isArray(value)) {
    for (const item of value) allKeys(item, keys);
    return keys;
  }
  for (const [key, item] of Object.entries(value)) {
    keys.add(key);
    allKeys(item, keys);
  }
  return keys;
}

test("P0-00C 完整产品血缘复用真实 binding/source/claim/evidence/proposal 且只输出安全摘要", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "产品血缘集成测试只能运行在隔离 MySQL");
  const [{ db, pool }, schema, drizzle, { appRouter }, lineage, store, executor, seedDataset] = await Promise.all([
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/api/root.ts"),
    import("../src/lib/research-eval-product-lineage-store.ts"),
    import("../src/lib/research-eval-store.ts"),
    import("../src/lib/research-eval-executor.ts"),
    import("../src/lib/research-eval-seed-dataset.ts")
  ]);
  const ownerId = 989_471;
  const marker = randomUUID();
  let fixture: Awaited<ReturnType<typeof createResearchRevisionFixture>> | null = null;
  let agentRunId = 0;
  let proposalId = 0;
  const previousIdentity = {
    sourceCommit: process.env.RESEARCH_EVAL_SOURCE_COMMIT,
    migrationHead: process.env.RESEARCH_EVAL_MIGRATION_HEAD,
    runtimeDigest: process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST
  };
  process.env.RESEARCH_EVAL_SOURCE_COMMIT = "e".repeat(40);
  process.env.RESEARCH_EVAL_MIGRATION_HEAD = "0049_research_eval_product_lineage_freeze";
  process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST = `sha256:${"f".repeat(64)}`;

  t.after(async () => {
    try {
      if (fixture) {
        const projectIds = [fixture.project.id];
        await db.delete(schema.researchEvalBudgetReservations).where(drizzle.inArray(schema.researchEvalBudgetReservations.projectId, projectIds));
        await db.delete(schema.researchEvalCaseTraces).where(drizzle.inArray(schema.researchEvalCaseTraces.projectId, projectIds));
        await db.delete(schema.researchEvalJudgePairs).where(drizzle.inArray(schema.researchEvalJudgePairs.projectId, projectIds));
        await db.delete(schema.researchEvalMetrics).where(drizzle.inArray(schema.researchEvalMetrics.projectId, projectIds));
        await db.delete(schema.researchEvalModelCalls).where(drizzle.inArray(schema.researchEvalModelCalls.projectId, projectIds));
        await db.delete(schema.researchEvalRunCases).where(drizzle.inArray(schema.researchEvalRunCases.projectId, projectIds));
        const evalRuns = await db.select({ id: schema.researchEvalRuns.id }).from(schema.researchEvalRuns)
          .where(drizzle.inArray(schema.researchEvalRuns.projectId, projectIds)).orderBy(drizzle.desc(schema.researchEvalRuns.id));
        for (const run of evalRuns) await db.delete(schema.researchEvalRuns).where(drizzle.eq(schema.researchEvalRuns.id, run.id));
        await db.delete(schema.researchEvalCases).where(drizzle.inArray(schema.researchEvalCases.projectId, projectIds));
        await db.delete(schema.researchEvalDatasets).where(drizzle.inArray(schema.researchEvalDatasets.projectId, projectIds));
      }
      if (agentRunId) {
        await db.delete(schema.agentRunResearchSources).where(drizzle.eq(schema.agentRunResearchSources.runId, agentRunId));
        await db.delete(schema.agentRunResearchBindings).where(drizzle.eq(schema.agentRunResearchBindings.runId, agentRunId));
      }
      if (proposalId) {
        await db.delete(schema.manuscriptProposalSections).where(drizzle.eq(schema.manuscriptProposalSections.proposalId, proposalId));
        await db.delete(schema.manuscriptProposals).where(drizzle.eq(schema.manuscriptProposals.id, proposalId));
      }
      if (agentRunId) await db.delete(schema.agentRuns).where(drizzle.eq(schema.agentRuns.id, agentRunId));
      if (fixture) await cleanupResearchRevisionFixtures({
        appRouter, db, schema, drizzle,
        projectIds: [fixture.project.id], userIds: [ownerId]
      });
      else await removeResearchTestUsers([ownerId]);
    } finally {
      if (previousIdentity.sourceCommit === undefined) delete process.env.RESEARCH_EVAL_SOURCE_COMMIT;
      else process.env.RESEARCH_EVAL_SOURCE_COMMIT = previousIdentity.sourceCommit;
      if (previousIdentity.migrationHead === undefined) delete process.env.RESEARCH_EVAL_MIGRATION_HEAD;
      else process.env.RESEARCH_EVAL_MIGRATION_HEAD = previousIdentity.migrationHead;
      if (previousIdentity.runtimeDigest === undefined) delete process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST;
      else process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST = previousIdentity.runtimeDigest;
      await pool.end();
    }
  });

  await seedResearchTestUsers([{ id: ownerId }]);
  fixture = await createResearchRevisionFixture({
    appRouter, db, schema, drizzle, ownerId, label: "评测完整血缘", marker
  });
  const sentinel = `RAW_LINEAGE_SENTINEL_${marker}`;
  const runCreated = await db.insert(schema.agentRuns).values({
    publicId: randomUUID(), userId: ownerId, sessionId: `lineage-${marker}`,
    requestKey: randomUUID(), requestHash: sha256(`run:${marker}`),
    goal: seedDataset.RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
    status: "completed", phase: "done", state: { safe: true },
    answer: `${sentinel} 中国高校治理研究覆盖近五年。`,
    terminationReason: "completed", completedAt: new Date()
  });
  agentRunId = Number(runCreated[0].insertId);
  await db.insert(schema.agentRunResearchBindings).values({
    runId: agentRunId, projectId: fixture.project.id, manuscriptId: fixture.manuscriptId,
    inputRevisionId: fixture.revisionId, version: 2
  });
  const proposalContentHash = sha256(`proposal:${marker}`);
  const proposalCreated = await db.insert(schema.manuscriptProposals).values({
    projectId: fixture.project.id, manuscriptId: fixture.manuscriptId,
    baseRevisionId: fixture.revisionId, sourceRevisionId: fixture.revisionId,
    agentRunId, proposalKind: "agent", status: "pending", version: 1,
    contentHash: proposalContentHash, requestKey: randomUUID(), requestHash: sha256(`proposal-request:${marker}`),
    title: sentinel, summary: sentinel, createdBy: ownerId
  });
  proposalId = Number(proposalCreated[0].insertId);
  await db.insert(schema.manuscriptProposalSections).values({
    projectId: fixture.project.id, manuscriptId: fixture.manuscriptId, proposalId,
    sectionKey: fixture.sectionKey, heading: sentinel, level: 1, sortOrder: 0,
    content: sentinel, contentHash: sha256(`proposal-section:${marker}`)
  });
  await db.update(schema.agentRunResearchBindings).set({ outputProposalId: proposalId })
    .where(drizzle.eq(schema.agentRunResearchBindings.runId, agentRunId));
  await db.insert(schema.agentRunResearchSources).values({
    runId: agentRunId, projectId: fixture.project.id, sourceSnapshotId: fixture.snapshotId
  });

  const ready = await lineage.inspectResearchEvalProductLineage({
    projectId: fixture.project.id, agentRunId
  });
  assert.equal(ready.status, "ready");
  if (ready.status !== "ready") return;
  assert.deepEqual(ready.receipt.summary, {
    scope: "product_lineage",
    contractVersion: "research-eval-product-lineage.v1",
    sourceCount: 1,
    claimCount: 1,
    evidenceCount: 1,
    artifactCount: 2
  });
  assert.match(ready.receipt.manifestHash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(ready).includes(sentinel), false, "安全血缘 receipt 不得包含原文、prompt 或答案");
  assert.deepEqual([...allKeys(ready)].filter((key) => /(^|_)(id|ids)$/i.test(key)), [],
    "安全血缘 receipt 不得包含任何内部对象 id 字段");

  const owner = appRouter.createCaller({
    user: { id: ownerId, name: "产品血缘评测用户", role: "user" },
    authMethod: "local",
    requestId: `product-lineage-${marker}`,
    clientAddressHash: "product-lineage-integration"
  });
  const createdEval = await owner.researchEvals.create({
    projectId: fixture.project.id,
    requestKey: `lineage-${marker}`,
    datasetKind: "seed",
    agentRunPublicId: (await db.select({ publicId: schema.agentRuns.publicId }).from(schema.agentRuns)
      .where(drizzle.eq(schema.agentRuns.id, agentRunId)).limit(1))[0]!.publicId
  });
  const [frozenTrace] = await db.select().from(schema.researchEvalCaseTraces)
    .innerJoin(schema.researchEvalRuns, drizzle.eq(schema.researchEvalRuns.id, schema.researchEvalCaseTraces.evalRunId))
    .where(drizzle.eq(schema.researchEvalRuns.publicId, createdEval.run.publicId));
  assert.equal(frozenTrace.research_eval_case_traces.traceScope, "product_lineage");
  assert.equal(frozenTrace.research_eval_case_traces.lineageManifestHash, ready.receipt.manifestHash);
  assert.deepEqual([
    frozenTrace.research_eval_case_traces.lineageSourceCount,
    frozenTrace.research_eval_case_traces.lineageClaimCount,
    frozenTrace.research_eval_case_traces.lineageEvidenceCount,
    frozenTrace.research_eval_case_traces.lineageArtifactCount
  ], [1, 1, 1, 2]);
  const ownerLease = `product-lineage-success-${marker}`;
  const claimed = await store.claimResearchEvalRun(ownerLease, 30_000);
  assert.equal(claimed?.publicId, createdEval.run.publicId);
  const prepared = await store.prepareResearchEvalSeedExecution({ runId: claimed!.id, owner: ownerLease });
  assert.equal(prepared?.status, "ready");
  if (!prepared || prepared.status !== "ready") assert.fail("完整产品血缘 seed 必须可准备执行");
  const execution = await executor.executeResearchEvalSeedReplay({
    datasetHash: prepared.datasetHash,
    candidateModelAlias: prepared.candidateModelAlias,
    trace: prepared.trace
  });
  assert.equal(await store.completeResearchEvalRun({
    runId: claimed!.id,
    owner: ownerLease,
    execution,
    prepared: {
      runCaseId: prepared.runCaseId,
      modelCallId: prepared.modelCallId,
      inputHash: prepared.inputHash,
      reservationId: prepared.reservationId,
      reservationRequestHash: prepared.reservationRequestHash
    }
  }), "completed");
  const report = await owner.researchEvals.report({
    projectId: fixture.project.id,
    runPublicId: createdEval.run.publicId
  });
  assert.deepEqual(report.cases[0]?.trace, {
    verified: true,
    scope: "product_lineage",
    bindingVersion: 2,
    productLineage: {
      contractVersion: "research-eval-product-lineage.v1",
      manifestHash: ready.receipt.manifestHash,
      sourceCount: 1,
      claimCount: 1,
      evidenceCount: 1,
      artifactCount: 2
    }
  });
  assert.equal(JSON.stringify(report).includes(sentinel), false, "评测报告不得泄露产品血缘原文");

  const driftEval = await owner.researchEvals.create({
    projectId: fixture.project.id,
    requestKey: `lineage-drift-${marker}`,
    datasetKind: "seed",
    agentRunPublicId: (await db.select({ publicId: schema.agentRuns.publicId }).from(schema.agentRuns)
      .where(drizzle.eq(schema.agentRuns.id, agentRunId)).limit(1))[0]!.publicId
  });
  const driftLease = `product-lineage-drift-${marker}`;
  const driftClaim = await store.claimResearchEvalRun(driftLease, 30_000);
  assert.equal(driftClaim?.publicId, driftEval.run.publicId);
  const driftPrepared = await store.prepareResearchEvalSeedExecution({ runId: driftClaim!.id, owner: driftLease });
  assert.equal(driftPrepared?.status, "ready");
  if (!driftPrepared || driftPrepared.status !== "ready") assert.fail("漂移用例必须先冻结并准备完成");
  const driftExecution = await executor.executeResearchEvalSeedReplay({
    datasetHash: driftPrepared.datasetHash,
    candidateModelAlias: driftPrepared.candidateModelAlias,
    trace: driftPrepared.trace
  });
  await db.update(schema.researchSources).set({ archivedAt: new Date() })
    .where(drizzle.eq(schema.researchSources.id, fixture.sourceId));
  assert.equal(await store.completeResearchEvalRun({
    runId: driftClaim!.id,
    owner: driftLease,
    execution: driftExecution,
    prepared: {
      runCaseId: driftPrepared.runCaseId,
      modelCallId: driftPrepared.modelCallId,
      inputHash: driftPrepared.inputHash,
      reservationId: driftPrepared.reservationId,
      reservationRequestHash: driftPrepared.reservationRequestHash
    }
  }), "stale", "来源在 prepare 后撤稿时 complete 必须 fail closed 为 stale");
  const [staleRun] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, driftClaim!.id));
  assert.deepEqual([
    staleRun.status,
    staleRun.reservedCandidateCalls,
    staleRun.reservedJudgeCalls,
    staleRun.reservedInputTokens,
    staleRun.reservedOutputTokens,
    staleRun.reservedCostMicros
  ], ["stale", 0, 0, 0, 0, 0]);

  assert.deepEqual(await lineage.inspectResearchEvalProductLineage({
    projectId: fixture.project.id, agentRunId
  }), { status: "incomplete", reason: "source_archived" });
  await db.update(schema.researchSources).set({ archivedAt: null })
    .where(drizzle.eq(schema.researchSources.id, fixture.sourceId));

  const prepareDriftEval = await owner.researchEvals.create({
    projectId: fixture.project.id,
    requestKey: `lineage-prepare-drift-${marker}`,
    datasetKind: "seed",
    agentRunPublicId: (await db.select({ publicId: schema.agentRuns.publicId }).from(schema.agentRuns)
      .where(drizzle.eq(schema.agentRuns.id, agentRunId)).limit(1))[0]!.publicId
  });
  const orphanClaimCreated = await db.insert(schema.researchClaims).values({
    projectId: fixture.project.id, manuscriptId: fixture.manuscriptId,
    revisionId: fixture.revisionId, sectionId: fixture.sectionId,
    claimText: sentinel, claimHash: sha256(`orphan-claim:${marker}`), createdBy: ownerId
  });
  const orphanClaimId = Number(orphanClaimCreated[0].insertId);
  assert.deepEqual(await lineage.inspectResearchEvalProductLineage({
    projectId: fixture.project.id, agentRunId
  }), { status: "incomplete", reason: "claim_without_evidence" });
  const prepareDriftLease = `product-lineage-prepare-drift-${marker}`;
  const prepareDriftClaim = await store.claimResearchEvalRun(prepareDriftLease, 30_000);
  assert.equal(prepareDriftClaim?.publicId, prepareDriftEval.run.publicId);
  assert.deepEqual(await store.prepareResearchEvalSeedExecution({
    runId: prepareDriftClaim!.id,
    owner: prepareDriftLease
  }), { status: "stale" }, "prepare 前新增无证据 claim 时必须 fail closed 为 stale");
  assert.equal((await db.select({ id: schema.researchEvalModelCalls.id }).from(schema.researchEvalModelCalls)
    .where(drizzle.eq(schema.researchEvalModelCalls.evalRunId, prepareDriftClaim!.id))).length, 0,
  "prepare 漂移必须在创建模型调用或预算预留前终止");
  await db.update(schema.researchClaims).set({ archivedAt: new Date() })
    .where(drizzle.eq(schema.researchClaims.id, orphanClaimId));
  assert.equal((await lineage.inspectResearchEvalProductLineage({
    projectId: fixture.project.id, agentRunId
  })).status, "ready", "归档的无证据 claim 不得污染冻结的有效产品血缘");
});
