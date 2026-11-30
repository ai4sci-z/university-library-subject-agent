import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  cleanupResearchRevisionFixtures,
  createResearchRevisionFixture,
  type ResearchRevisionFixture
} from "./fixtures/research-revision-test-fixture.ts";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function allKeys(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => allKeys(item, output));
  else if (value && typeof value === "object") Object.entries(value as Record<string, unknown>)
    .forEach(([key, item]) => { output.add(key); allKeys(item, output); });
  return output;
}

test("P0-00C-S6 product batch 在真实 MySQL 中闭合多案血缘、逐案恢复、报告、ACL 与 retry 预算", {
  skip: !enabled,
  timeout: 120_000
}, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL,
    "product batch 集成测试只能运行在隔离 MySQL 3307");
  const [
    { appRouter }, { db, pool }, schema, drizzle, store, worker, executor, seedDataset,
    productBatch, productLineage
  ] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/research-eval-store.ts"),
    import("../src/lib/research-eval-worker.ts"),
    import("../src/lib/research-eval-executor.ts"),
    import("../src/lib/research-eval-seed-dataset.ts"),
    import("../src/lib/research-eval-product-batch.ts"),
    import("../src/lib/research-eval-product-lineage.ts")
  ]);
  const marker = randomUUID();
  const rawSentinel = `RAW_PRODUCT_BATCH_SENTINEL_${marker}`;
  const ids = { owner: 989_631, other: 989_632 } as const;
  const userIds = Object.values(ids);
  const fixtures: ResearchRevisionFixture[] = [];
  const agentRunIds: number[] = [];
  const proposalIds: number[] = [];
  const previous = {
    sourceCommit: process.env.RESEARCH_EVAL_SOURCE_COMMIT,
    migrationHead: process.env.RESEARCH_EVAL_MIGRATION_HEAD,
    runtimeDigest: process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST
  };
  process.env.RESEARCH_EVAL_SOURCE_COMMIT = "7".repeat(40);
  process.env.RESEARCH_EVAL_MIGRATION_HEAD = "0050_square_molecule_man";
  process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST = `sha256:${"8".repeat(64)}`;

  const caller = (id: number) => appRouter.createCaller({
    user: { id, name: `Product batch 用户-${id}`, role: "user" as const },
    authMethod: "local" as const,
    requestId: `product-batch-${marker}-${id}`,
    clientAddressHash: "product-batch-integration"
  });
  const owner = caller(ids.owner);
  const other = caller(ids.other);

  async function cleanupEvalLedgers(projectIds: number[]) {
    if (!projectIds.length) return;
    await db.delete(schema.researchEvalBudgetReservations)
      .where(drizzle.inArray(schema.researchEvalBudgetReservations.projectId, projectIds));
    await db.delete(schema.researchEvalCaseTraces)
      .where(drizzle.inArray(schema.researchEvalCaseTraces.projectId, projectIds));
    await db.delete(schema.researchEvalJudgePairs)
      .where(drizzle.inArray(schema.researchEvalJudgePairs.projectId, projectIds));
    await db.delete(schema.researchEvalMetrics)
      .where(drizzle.inArray(schema.researchEvalMetrics.projectId, projectIds));
    await db.delete(schema.researchEvalModelCalls)
      .where(drizzle.inArray(schema.researchEvalModelCalls.projectId, projectIds));
    await db.delete(schema.researchEvalRunCases)
      .where(drizzle.inArray(schema.researchEvalRunCases.projectId, projectIds));
    const evalRuns = await db.select({ id: schema.researchEvalRuns.id, publicId: schema.researchEvalRuns.publicId })
      .from(schema.researchEvalRuns)
      .where(drizzle.inArray(schema.researchEvalRuns.projectId, projectIds))
      .orderBy(drizzle.desc(schema.researchEvalRuns.id));
    if (evalRuns.length) {
      await db.delete(schema.auditLogs)
        .where(drizzle.inArray(schema.auditLogs.targetId, evalRuns.map((run: { publicId: string }) => run.publicId)));
    }
    for (const run of evalRuns) {
      await db.delete(schema.researchEvalRuns).where(drizzle.eq(schema.researchEvalRuns.id, run.id));
    }
    await db.delete(schema.researchEvalCases)
      .where(drizzle.inArray(schema.researchEvalCases.projectId, projectIds));
    await db.delete(schema.researchEvalDatasets)
      .where(drizzle.inArray(schema.researchEvalDatasets.projectId, projectIds));
  }

  async function evalLedgerSnapshot(projectIds: number[]) {
    const whereProjects = <T extends { projectId: unknown }>(table: T) =>
      drizzle.inArray(table.projectId as never, projectIds);
    const [datasets, cases, runs, runCases, modelCalls, metrics, caseTraces, reservations, judgePairs] =
      await Promise.all([
        db.select().from(schema.researchEvalDatasets)
          .where(whereProjects(schema.researchEvalDatasets)).orderBy(schema.researchEvalDatasets.id),
        db.select().from(schema.researchEvalCases)
          .where(whereProjects(schema.researchEvalCases)).orderBy(schema.researchEvalCases.id),
        db.select().from(schema.researchEvalRuns)
          .where(whereProjects(schema.researchEvalRuns)).orderBy(schema.researchEvalRuns.id),
        db.select().from(schema.researchEvalRunCases)
          .where(whereProjects(schema.researchEvalRunCases)).orderBy(schema.researchEvalRunCases.id),
        db.select().from(schema.researchEvalModelCalls)
          .where(whereProjects(schema.researchEvalModelCalls)).orderBy(schema.researchEvalModelCalls.id),
        db.select().from(schema.researchEvalMetrics)
          .where(whereProjects(schema.researchEvalMetrics)).orderBy(schema.researchEvalMetrics.id),
        db.select().from(schema.researchEvalCaseTraces)
          .where(whereProjects(schema.researchEvalCaseTraces)).orderBy(schema.researchEvalCaseTraces.id),
        db.select().from(schema.researchEvalBudgetReservations)
          .where(whereProjects(schema.researchEvalBudgetReservations))
          .orderBy(schema.researchEvalBudgetReservations.id),
        db.select().from(schema.researchEvalJudgePairs)
          .where(whereProjects(schema.researchEvalJudgePairs)).orderBy(schema.researchEvalJudgePairs.id)
      ]);
    return { datasets, cases, runs, runCases, modelCalls, metrics, caseTraces, reservations, judgePairs };
  }

  function assertExactKeys(value: object, expected: readonly string[], label: string) {
    assert.deepEqual(Object.keys(value).sort(), [...expected].sort(), `${label} 必须保持 exact safe shape`);
  }

  t.after(async () => {
    try {
      const projectIds = fixtures.map((fixture) => fixture.project.id);
      await cleanupEvalLedgers(projectIds);
      if (agentRunIds.length) {
        await db.delete(schema.agentRunResearchSources)
          .where(drizzle.inArray(schema.agentRunResearchSources.runId, agentRunIds));
        await db.delete(schema.agentRunResearchBindings)
          .where(drizzle.inArray(schema.agentRunResearchBindings.runId, agentRunIds));
      }
      if (proposalIds.length) {
        await db.delete(schema.manuscriptProposalSections)
          .where(drizzle.inArray(schema.manuscriptProposalSections.proposalId, proposalIds));
        await db.delete(schema.manuscriptProposals)
          .where(drizzle.inArray(schema.manuscriptProposals.id, proposalIds));
      }
      if (agentRunIds.length) {
        await db.delete(schema.agentRuns).where(drizzle.inArray(schema.agentRuns.id, agentRunIds));
      }
      if (projectIds.length) {
        await cleanupResearchRevisionFixtures({
          appRouter, db, schema, drizzle, projectIds, userIds
        });
      } else {
        await removeResearchTestUsers(userIds);
      }
    } finally {
      if (previous.sourceCommit === undefined) delete process.env.RESEARCH_EVAL_SOURCE_COMMIT;
      else process.env.RESEARCH_EVAL_SOURCE_COMMIT = previous.sourceCommit;
      if (previous.migrationHead === undefined) delete process.env.RESEARCH_EVAL_MIGRATION_HEAD;
      else process.env.RESEARCH_EVAL_MIGRATION_HEAD = previous.migrationHead;
      if (previous.runtimeDigest === undefined) delete process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST;
      else process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST = previous.runtimeDigest;
      await pool.end();
    }
  });

  await seedResearchTestUsers(userIds.map((id) => ({ id })));
  const primaryFixture = await createResearchRevisionFixture({
    appRouter, db, schema, drizzle, ownerId: ids.owner, label: "S6批量评测", marker
  });
  fixtures.push(primaryFixture);
  const otherFixture = await createResearchRevisionFixture({
    appRouter, db, schema, drizzle, ownerId: ids.owner, label: "S6跨项目", marker
  });
  fixtures.push(otherFixture);
  await db.insert(schema.projectMembers).values({
    projectId: primaryFixture.project.id,
    userId: ids.other,
    role: "editor"
  });

  async function createProductRun(input: {
    fixture: ResearchRevisionFixture;
    actorId: number;
    index: number;
    answer: string;
    completeLineage?: boolean;
  }) {
    const publicId = randomUUID();
    const created = await db.insert(schema.agentRuns).values({
      publicId,
      userId: input.actorId,
      sessionId: `product-batch-${marker}-${input.index}`,
      requestKey: randomUUID(),
      requestHash: sha256(`product-run:${marker}:${input.index}`),
      goal: seedDataset.RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
      status: "completed",
      phase: "done",
      state: { safe: true },
      answer: `${rawSentinel}-${input.index} ${input.answer}`,
      terminationReason: "completed",
      completedAt: new Date()
    });
    const runId = Number(created[0].insertId);
    agentRunIds.push(runId);
    await db.insert(schema.agentRunResearchBindings).values({
      runId,
      projectId: input.fixture.project.id,
      manuscriptId: input.fixture.manuscriptId,
      inputRevisionId: input.fixture.revisionId,
      version: input.index + 1
    });
    if (input.completeLineage === false) return { id: runId, publicId };
    const proposal = await db.insert(schema.manuscriptProposals).values({
      projectId: input.fixture.project.id,
      manuscriptId: input.fixture.manuscriptId,
      baseRevisionId: input.fixture.revisionId,
      sourceRevisionId: input.fixture.revisionId,
      agentRunId: runId,
      proposalKind: "agent",
      status: "pending",
      version: 1,
      contentHash: sha256(`product-proposal:${marker}:${input.index}`),
      requestKey: randomUUID(),
      requestHash: sha256(`product-proposal-request:${marker}:${input.index}`),
      title: `${rawSentinel}-proposal-${input.index}`,
      summary: `${rawSentinel}-summary-${input.index}`,
      createdBy: input.actorId
    });
    const proposalId = Number(proposal[0].insertId);
    proposalIds.push(proposalId);
    await db.insert(schema.manuscriptProposalSections).values({
      projectId: input.fixture.project.id,
      manuscriptId: input.fixture.manuscriptId,
      proposalId,
      sectionKey: input.fixture.sectionKey,
      heading: `${rawSentinel}-heading-${input.index}`,
      level: 1,
      sortOrder: 0,
      content: `${rawSentinel}-content-${input.index}`,
      contentHash: sha256(`product-proposal-section:${marker}:${input.index}`)
    });
    await db.update(schema.agentRunResearchBindings).set({ outputProposalId: proposalId })
      .where(drizzle.eq(schema.agentRunResearchBindings.runId, runId));
    await db.insert(schema.agentRunResearchSources).values({
      runId,
      projectId: input.fixture.project.id,
      sourceSnapshotId: input.fixture.snapshotId
    });
    return { id: runId, publicId };
  }

  const productRuns = [];
  productRuns.push(await createProductRun({
      fixture: primaryFixture, actorId: ids.owner, index: 1,
      answer: "近五年生成式人工智能对中国高校治理的影响。"
    }));
  productRuns.push(await createProductRun({
      fixture: primaryFixture, actorId: ids.owner, index: 2,
      answer: "中国高校治理在近五年受到生成式人工智能影响。"
    }));
  productRuns.push(await createProductRun({
      fixture: primaryFixture, actorId: ids.owner, index: 3,
      answer: "近五年生成式人工智能主要影响中国中小学教育。"
    }));
  productRuns.push(await createProductRun({
      fixture: primaryFixture, actorId: ids.owner, index: 4,
      answer: "近五年中国高校治理继续受到生成式人工智能影响。"
    }));
  const incomplete = await createProductRun({
    fixture: primaryFixture, actorId: ids.owner, index: 5,
    answer: "近五年生成式人工智能对中国高校治理的影响。", completeLineage: false
  });
  const crossProject = await createProductRun({
    fixture: otherFixture, actorId: ids.owner, index: 6,
    answer: "近五年生成式人工智能对中国高校治理的影响。"
  });

  const eligible = await owner.researchEvals.eligibleProductBatchRuns({
    projectId: primaryFixture.project.id,
    limit: 120
  });
  assert.ok(eligible.items.length >= 4);
  assert.ok(productRuns.every((run) => eligible.items.some((item) => item.publicId === run.publicId)));
  assert.equal(eligible.items.some((item) => item.publicId === incomplete.publicId), false,
    "完整产品血缘候选接口不得展示不完整运行");
  for (const item of eligible.items) {
    assertExactKeys(item, ["publicId", "status", "createdAt", "productLineageReady"],
      "eligible product batch run");
    assert.equal(item.productLineageReady, true);
  }

  const runTargetedProductBatch = (runPublicId: string, executionOwner: string) =>
    worker.runOneResearchEval({
      owner: executionOwner,
      dependencies: {
        claim: (claimOwner: string, leaseMs: number) => store.claimResearchEvalRun(
          claimOwner,
          leaseMs,
          { projectId: primaryFixture.project.id, runPublicId }
        ),
        prepare: store.prepareResearchEvalExecution,
        execute: executor.executeResearchEvalSeedReplay,
        complete: store.completeResearchEvalRun,
        renew: store.renewResearchEvalLease,
        fail: store.failResearchEvalRun
      }
    });

  const selected = productRuns.slice(0, 3).map((item) => item.publicId);
  const requestKey = `product-batch-main-${marker}`;
  const concurrent = await Promise.all(Array.from({ length: 12 }, (_, index) => owner.researchEvals.create({
    projectId: primaryFixture.project.id,
    requestKey,
    datasetKind: "product_trace_batch" as const,
    agentRunPublicIds: index % 2 === 0 ? selected : [...selected].reverse()
  })));
  assert.equal(new Set(concurrent.map((item) => item.run.publicId)).size, 1,
    "相同 request key + 置换后的同一内容集合必须只创建一个 run");
  assert.equal(concurrent.filter((item) => !item.replayed).length, 1);
  const created = concurrent[0]!.run;
  assert.deepEqual(created.progress, {
    total: 3, terminal: 0, active: 3,
    pending: 3, running: 0, passed: 0, failed: 0, error: 0, cancelled: 0, stale: 0
  });
  await assert.rejects(owner.researchEvals.report({
    projectId: primaryFixture.project.id,
    runPublicId: created.publicId
  }), (error: unknown) => (error as { code?: string }).code === "CONFLICT",
  "active run 不得生成会变化的正式 reportHash");
  await assert.rejects(owner.researchEvals.create({
    projectId: primaryFixture.project.id,
    requestKey: `product-batch-other-active-${marker}`,
    datasetKind: "product_trace_batch",
    agentRunPublicIds: [productRuns[0]!.publicId, productRuns[1]!.publicId, productRuns[3]!.publicId]
  }), (error: unknown) => (error as { code?: string }).code === "CONFLICT",
  "同项目不同内容批次也必须共享一个 active product batch 槽");

  const [runRow] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.publicId, created.publicId));
  assert.ok(runRow);
  const datasetRows = await db.select().from(schema.researchEvalDatasets)
    .where(drizzle.eq(schema.researchEvalDatasets.id, runRow.datasetId));
  const caseRows = await db.select().from(schema.researchEvalCases)
    .where(drizzle.eq(schema.researchEvalCases.datasetId, runRow.datasetId))
    .orderBy(drizzle.asc(schema.researchEvalCases.ordinal));
  const runCases = await db.select().from(schema.researchEvalRunCases)
    .where(drizzle.eq(schema.researchEvalRunCases.evalRunId, runRow.id));
  const traces = await db.select().from(schema.researchEvalCaseTraces)
    .where(drizzle.eq(schema.researchEvalCaseTraces.evalRunId, runRow.id));
  assert.deepEqual([datasetRows.length, caseRows.length, runCases.length, traces.length], [1, 3, 3, 3]);
  assert.equal(new Set(caseRows.map((row) => row.fixtureHash)).size, 3);
  assert.equal(new Set(traces.map((row) => row.agentRunId)).size, 3);
  assert.deepEqual(new Set(traces.map((row) => row.agentRunId)),
    new Set(productRuns.slice(0, 3).map((row) => row.id)),
    "content-addressed ordinal 必须按 fixtureHash 映射回正确 trace，不能按输入锁序 zip");
  assert.ok(traces.every((row) => row.traceScope === "product_lineage"
    && row.lineageManifestHash !== null && row.lineageSourceCount! > 0
    && row.lineageClaimCount! > 0 && row.lineageEvidenceCount! > 0 && row.lineageArtifactCount! > 0));
  const productAgentRows = await db.select({
    id: schema.agentRuns.id,
    goal: schema.agentRuns.goal,
    answer: schema.agentRuns.answer
  }).from(schema.agentRuns).where(drizzle.inArray(
    schema.agentRuns.id,
    productRuns.slice(0, 3).map((row) => row.id)
  ));
  const caseById = new Map(caseRows.map((row) => [row.id, row]));
  const runCaseById = new Map(runCases.map((row) => [row.id, row]));
  const agentById = new Map(productAgentRows.map((row) => [row.id, row]));
  for (const trace of traces) {
    const runCase = runCaseById.get(trace.runCaseId);
    const evalCase = runCase ? caseById.get(runCase.evalCaseId) : undefined;
    const agentRun = agentById.get(trace.agentRunId);
    if (!evalCase || !agentRun || typeof agentRun.answer !== "string"
      || trace.lineageContractVersion !== productLineage.RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION
      || typeof trace.lineageManifestHash !== "string"
      || typeof trace.lineageSourceCount !== "number" || trace.lineageSourceCount <= 0
      || typeof trace.lineageClaimCount !== "number" || trace.lineageClaimCount <= 0
      || typeof trace.lineageEvidenceCount !== "number" || trace.lineageEvidenceCount <= 0
      || typeof trace.lineageArtifactCount !== "number" || trace.lineageArtifactCount <= 0) {
      assert.fail("每个 product trace 必须完整映射到 eval case、agent run 与冻结 lineage");
    }
    assert.equal(productBatch.createResearchEvalProductBatchFixtureHash({
      goal: agentRun.goal,
      answer: agentRun.answer,
      bindingHash: trace.bindingHash,
      productLineage: {
        contractVersion: trace.lineageContractVersion,
        manifestHash: trace.lineageManifestHash,
        sourceCount: trace.lineageSourceCount,
        claimCount: trace.lineageClaimCount,
        evidenceCount: trace.lineageEvidenceCount,
        artifactCount: trace.lineageArtifactCount
      }
    }), evalCase.fixtureHash,
    "每个 trace 必须按自身内容寻址 fixtureHash 绑定对应 eval case，输入/锁序不得影响映射");
  }

  const firstOwner = `product-batch-crash-a-${marker}`;
  const reclaimedOwner = `product-batch-crash-b-${marker}`;
  const claimed = await store.claimResearchEvalRun(firstOwner, 30_000, {
    projectId: primaryFixture.project.id,
    runPublicId: created.publicId
  });
  assert.equal(claimed?.publicId, created.publicId);
  await assert.rejects(owner.researchEvals.report({
    projectId: primaryFixture.project.id,
    runPublicId: created.publicId
  }), (error: unknown) => (error as { code?: string }).code === "CONFLICT",
  "running run 同样不得生成正式 reportHash");
  const firstPrepared = await store.prepareResearchEvalProductBatchExecution({
    runId: claimed!.id,
    owner: firstOwner
  });
  assert.equal(firstPrepared?.status, "ready");
  if (!firstPrepared || firstPrepared.status !== "ready") assert.fail("product batch 首案必须可 prepare");
  const [firstPreparedCase] = await db.select({
    attempt: schema.researchEvalRunCases.attempt,
    version: schema.researchEvalRunCases.version
  }).from(schema.researchEvalRunCases)
    .where(drizzle.eq(schema.researchEvalRunCases.id, firstPrepared.runCaseId));
  const [firstPreparedRun] = await db.select({
    reservedCandidateCalls: schema.researchEvalRuns.reservedCandidateCalls,
    reservedJudgeCalls: schema.researchEvalRuns.reservedJudgeCalls,
    reservedInputTokens: schema.researchEvalRuns.reservedInputTokens,
    reservedOutputTokens: schema.researchEvalRuns.reservedOutputTokens,
    reservedCostMicros: schema.researchEvalRuns.reservedCostMicros
  }).from(schema.researchEvalRuns).where(drizzle.eq(schema.researchEvalRuns.id, claimed!.id));
  assert.ok(firstPreparedCase && firstPreparedRun);
  await db.update(schema.researchEvalRuns).set({ leaseExpiresAt: new Date(Date.now() - 60_000) })
    .where(drizzle.eq(schema.researchEvalRuns.id, claimed!.id));
  const reclaimed = await store.claimResearchEvalRun(reclaimedOwner, 30_000, {
    projectId: primaryFixture.project.id,
    runPublicId: created.publicId
  });
  assert.equal(reclaimed?.id, claimed!.id);
  const replayedPrepared = await store.prepareResearchEvalProductBatchExecution({
    runId: reclaimed!.id,
    owner: reclaimedOwner
  });
  assert.equal(replayedPrepared?.status, "ready");
  if (!replayedPrepared || replayedPrepared.status !== "ready") assert.fail("崩溃回收必须恢复 prepared");
  assert.deepEqual({
    runCaseId: replayedPrepared.runCaseId,
    modelCallId: replayedPrepared.modelCallId,
    reservationId: replayedPrepared.reservationId,
    inputHash: replayedPrepared.inputHash,
    requestHash: replayedPrepared.reservationRequestHash
  }, {
    runCaseId: firstPrepared.runCaseId,
    modelCallId: firstPrepared.modelCallId,
    reservationId: firstPrepared.reservationId,
    inputHash: firstPrepared.inputHash,
    requestHash: firstPrepared.reservationRequestHash
  }, "crash/reclaim 必须复用同一案、call、reservation 与内容身份");
  const [replayedPreparedCase] = await db.select({
    attempt: schema.researchEvalRunCases.attempt,
    version: schema.researchEvalRunCases.version
  }).from(schema.researchEvalRunCases)
    .where(drizzle.eq(schema.researchEvalRunCases.id, replayedPrepared.runCaseId));
  const [replayedPreparedRun] = await db.select({
    reservedCandidateCalls: schema.researchEvalRuns.reservedCandidateCalls,
    reservedJudgeCalls: schema.researchEvalRuns.reservedJudgeCalls,
    reservedInputTokens: schema.researchEvalRuns.reservedInputTokens,
    reservedOutputTokens: schema.researchEvalRuns.reservedOutputTokens,
    reservedCostMicros: schema.researchEvalRuns.reservedCostMicros
  }).from(schema.researchEvalRuns).where(drizzle.eq(schema.researchEvalRuns.id, reclaimed!.id));
  assert.deepEqual(replayedPreparedCase, firstPreparedCase,
    "crash/reclaim 不得重复增加同一 run_case 的 attempt/version");
  assert.deepEqual(replayedPreparedRun, firstPreparedRun,
    "crash/reclaim 不得重复占用五维 reserved budget");
  const firstExecution = await executor.executeResearchEvalProductBatchReplay({
    capability: replayedPrepared.capability,
    identity: replayedPrepared.identity,
    trace: replayedPrepared.trace
  });
  assert.equal(await store.completeResearchEvalRun({
    runId: reclaimed!.id,
    owner: reclaimedOwner,
    execution: firstExecution,
    prepared: replayedPrepared
  }), "progressed");

  const second = await runTargetedProductBatch(created.publicId, `product-batch-second-${marker}`);
  const third = await runTargetedProductBatch(created.publicId, `product-batch-third-${marker}`);
  assert.deepEqual([second, third], ["progressed", "failed"],
    "单案语义失败必须成为 case failed 并继续后案，直到全案终态才汇总 failed");
  const finalView = await owner.researchEvals.byId({
    projectId: primaryFixture.project.id,
    runPublicId: created.publicId
  });
  assert.equal(finalView.run.status, "failed");
  assert.equal(finalView.run.progress.total, 3);
  assert.equal(finalView.run.progress.terminal, 3);
  assert.equal(finalView.run.progress.passed, 2);
  assert.equal(finalView.run.progress.failed, 1);

  const calls = await db.select().from(schema.researchEvalModelCalls)
    .where(drizzle.eq(schema.researchEvalModelCalls.evalRunId, runRow.id));
  const reservations = await db.select().from(schema.researchEvalBudgetReservations)
    .where(drizzle.eq(schema.researchEvalBudgetReservations.evalRunId, runRow.id));
  const metrics = await db.select().from(schema.researchEvalMetrics)
    .where(drizzle.eq(schema.researchEvalMetrics.evalRunId, runRow.id));
  const judgePairs = await db.select().from(schema.researchEvalJudgePairs)
    .where(drizzle.eq(schema.researchEvalJudgePairs.evalRunId, runRow.id));
  assert.deepEqual([calls.length, reservations.length, metrics.length, judgePairs.length], [3, 3, 6, 0]);
  assert.ok(calls.every((row) => row.callKind === "candidate" && row.status === "succeeded"
    && row.dispatchState === "none" && row.usageSource === "none"
    && row.inputTokens === 0 && row.outputTokens === 0 && row.costMicros === 0));
  assert.ok(reservations.every((row) => row.status === "settled"
    && row.actualInputTokens === 0 && row.actualOutputTokens === 0 && row.actualCostMicros === 0));
  const report = await owner.researchEvals.report({
    projectId: primaryFixture.project.id,
    runPublicId: created.publicId
  });
  assertExactKeys(report, ["run", "reportHash", "cases", "summary"], "batch report");
  assertExactKeys(report.run, [
    "publicId", "projectId", "status", "phase", "version",
    "datasetKind", "datasetVersion", "maturity", "caseCount", "externalProcessing",
    "goldEligible", "realJudgeCalls", "original32Coverage", "progress", "budget",
    "usedCandidateCalls", "usedJudgeCalls", "usedInputTokens", "usedOutputTokens",
    "usedCostMicros", "activeWallTimeMs", "failureCategory", "startedAt", "completedAt",
    "createdAt", "updatedAt"
  ], "batch report.run");
  assertExactKeys(report.run.progress, [
    "total", "terminal", "active", "pending", "running", "passed", "failed", "error", "cancelled", "stale"
  ], "batch report.run.progress");
  assert.equal(report.run.datasetVersion, productBatch.RESEARCH_EVAL_PRODUCT_BATCH_DATASET_VERSION_BASE,
    "公开 batch 版本只能返回稳定合同标签，不能携带 fixture 内容指纹");
  assertExactKeys(report.run.budget, [
    "maxCandidateCalls", "maxJudgeCalls", "maxInputTokens", "maxOutputTokens", "maxCostMicros",
    "maxWallTimeMs", "usedCandidateCalls", "usedJudgeCalls", "usedInputTokens", "usedOutputTokens",
    "usedCostMicros", "activeWallTimeMs"
  ], "batch report.run.budget");
  assert.equal(report.cases.length, 3);
  assert.ok(report.cases.every((item) => item.trace.scope === "product_lineage"
    && item.trace.verified === true && item.trace.bindingVersion === null
    && !("productLineage" in item.trace)));
  for (const item of report.cases) {
    assertExactKeys(item, [
      "publicId", "caseKey", "ordinal", "status", "failureCode", "latencyMs", "trace", "metrics", "metric"
    ], "batch report.case");
    assertExactKeys(item.trace, ["verified", "scope", "bindingVersion"], "batch report.case.trace");
    item.metrics.forEach((metric) => assertExactKeys(metric, [
      "evaluatorType", "name", "value", "threshold", "direction", "passed"
    ], "batch report.case.metric"));
  }
  assert.deepEqual(report.summary, {
    datasetKind: "product_trace_batch",
    caseCount: 3,
    terminalCases: 3,
    passedCases: 2,
    failedCases: 1,
    traceVerifiedCases: 3,
    candidateCalls: 3,
    externalProcessing: false,
    externalModelCalls: 0,
    realJudgeCalls: 0,
    goldEligible: false,
    original32Coverage: 0,
    usage: { inputTokens: 0, outputTokens: 0, costMicros: 0 }
  });
  assertExactKeys(report.summary!, [
    "datasetKind", "caseCount", "terminalCases", "passedCases", "failedCases",
    "traceVerifiedCases", "candidateCalls", "externalProcessing", "externalModelCalls",
    "realJudgeCalls", "goldEligible", "original32Coverage", "usage"
  ], "batch report.summary");
  assertExactKeys(report.summary!.usage, ["inputTokens", "outputTokens", "costMicros"],
    "batch report.summary.usage");
  const deniedKeys = [
    "goal", "rawGoal", "answer", "rawAnswer", "rawResponse", "state", "agentRunId", "agentRunPublicId",
    "bindingHash", "lineageManifestHash", "manifestHash", "fixtureHash", "fixtureBundleHash", "caseHash",
    "traceInputHash", "sourceCount", "claimCount", "evidenceCount", "artifactCount", "productLineage",
    "manifestDocument", "definitionDocument", "requestKey", "requestHash", "leaseOwner", "leaseExpiresAt",
    "prompt", "reasoning", "endpoint", "apiKey"
  ];
  const reportKeys = allKeys(report);
  deniedKeys.forEach((key) => assert.equal(reportKeys.has(key), false, `batch report 不得暴露 ${key}`));
  const serializedReport = JSON.stringify(report);
  assert.equal(serializedReport.includes(rawSentinel), false);
  for (const productRun of productRuns.slice(0, 3)) {
    assert.equal(serializedReport.includes(productRun.publicId), false, "batch report 不得暴露产品 Agent run ID");
  }
  for (const hash of [
    datasetRows[0]!.datasetVersion,
    datasetRows[0]!.datasetVersion.slice(-16),
    datasetRows[0]!.manifestHash,
    datasetRows[0]!.fixtureBundleHash,
    ...caseRows.flatMap((item) => [item.caseHash, item.fixtureHash]),
    ...traces.flatMap((item) => [item.bindingHash, item.lineageManifestHash ?? ""])
  ]) {
    assert.equal(serializedReport.includes(hash), false, "batch report 不得暴露产品/血缘/fixture 内容指纹");
  }

  const deniedProjectIds = [primaryFixture.project.id, otherFixture.project.id];
  const evalSnapshotBeforeDenied = await evalLedgerSnapshot(deniedProjectIds);
  await assert.rejects(owner.researchEvals.create({
    projectId: primaryFixture.project.id,
    requestKey: `product-batch-incomplete-${marker}`,
    datasetKind: "product_trace_batch",
    agentRunPublicIds: [productRuns[0]!.publicId, incomplete.publicId]
  }));
  await assert.rejects(other.researchEvals.create({
    projectId: primaryFixture.project.id,
    requestKey: `product-batch-cross-user-${marker}`,
    datasetKind: "product_trace_batch",
    agentRunPublicIds: [productRuns[0]!.publicId, productRuns[1]!.publicId]
  }));
  await assert.rejects(owner.researchEvals.create({
    projectId: primaryFixture.project.id,
    requestKey: `product-batch-cross-project-${marker}`,
    datasetKind: "product_trace_batch",
    agentRunPublicIds: [productRuns[0]!.publicId, crossProject.publicId]
  }));
  assert.deepEqual(await evalLedgerSnapshot(deniedProjectIds), evalSnapshotBeforeDenied,
    "ACL/项目/完整血缘拒绝必须对两个项目九表的完整内容保持零副作用");

  const differentKeyActiveRace = await Promise.allSettled([
    owner.researchEvals.create({
      projectId: primaryFixture.project.id,
      requestKey: `product-batch-active-race-a-${marker}`,
      datasetKind: "product_trace_batch",
      agentRunPublicIds: [productRuns[0]!.publicId, productRuns[1]!.publicId]
    }),
    owner.researchEvals.create({
      projectId: primaryFixture.project.id,
      requestKey: `product-batch-active-race-b-${marker}`,
      datasetKind: "product_trace_batch",
      agentRunPublicIds: [productRuns[1]!.publicId, productRuns[3]!.publicId]
    })
  ]);
  const activeRaceWinners = differentKeyActiveRace.filter((result) => result.status === "fulfilled");
  const activeRaceLosers = differentKeyActiveRace.filter((result) => result.status === "rejected");
  assert.deepEqual([activeRaceWinners.length, activeRaceLosers.length], [1, 1],
    "不同 requestKey/不同内容的同项目并发 create 必须恰有一个占据 product active slot");
  const activeRaceWinner = activeRaceWinners[0];
  const activeRaceLoser = activeRaceLosers[0];
  if (!activeRaceWinner || activeRaceWinner.status !== "fulfilled"
    || !activeRaceLoser || activeRaceLoser.status !== "rejected") {
    assert.fail("product active-slot race 必须返回一个 fulfilled 与一个 rejected");
  }
  assert.equal((activeRaceLoser.reason as { code?: string }).code, "CONFLICT");
  await owner.researchEvals.cancel({
    projectId: primaryFixture.project.id,
    runPublicId: activeRaceWinner.value.run.publicId,
    expectedVersion: activeRaceWinner.value.run.version
  });

  async function assertZeroReservedBudget(runPublicId: string) {
    const [row] = await db.select().from(schema.researchEvalRuns)
      .where(drizzle.eq(schema.researchEvalRuns.publicId, runPublicId));
    assert.ok(row);
    assert.deepEqual([
      row.reservedCandidateCalls,
      row.reservedJudgeCalls,
      row.reservedInputTokens,
      row.reservedOutputTokens,
      row.reservedCostMicros
    ], [0, 0, 0, 0, 0]);
    return row;
  }

  const cancellable = await owner.researchEvals.create({
    projectId: primaryFixture.project.id,
    requestKey: `product-batch-cancel-${marker}`,
    datasetKind: "product_trace_batch",
    agentRunPublicIds: [productRuns[0]!.publicId, productRuns[3]!.publicId]
  });
  assert.equal(await runTargetedProductBatch(
    cancellable.run.publicId,
    `product-batch-cancel-step-${marker}`
  ), "progressed");
  const cancellableProgress = await owner.researchEvals.byId({
    projectId: primaryFixture.project.id,
    runPublicId: cancellable.run.publicId
  });
  assert.deepEqual([
    cancellableProgress.run.progress.passed,
    cancellableProgress.run.progress.pending,
    cancellableProgress.run.progress.terminal
  ], [1, 1, 1]);
  const cancelled = await owner.researchEvals.cancel({
    projectId: primaryFixture.project.id,
    runPublicId: cancellable.run.publicId,
    expectedVersion: cancellableProgress.run.version
  });
  assert.equal(cancelled.run.status, "cancelled");
  const cancelledRow = await assertZeroReservedBudget(cancelled.run.publicId);
  const cancelledCases = await db.select({ status: schema.researchEvalRunCases.status })
    .from(schema.researchEvalRunCases)
    .where(drizzle.eq(schema.researchEvalRunCases.evalRunId, cancelledRow.id));
  assert.deepEqual(cancelledCases.map((item) => item.status).sort(), ["cancelled", "passed"],
    "cancel 必须保留已 passed 案，只终结剩余 pending/running 案");
  await assert.rejects(owner.researchEvals.report({
    projectId: primaryFixture.project.id,
    runPublicId: cancelled.run.publicId
  }), (error: unknown) => (error as { code?: string }).code === "CONFLICT");
  const cancelledRetry = await owner.researchEvals.retry({
    projectId: primaryFixture.project.id,
    runPublicId: cancelled.run.publicId,
    expectedVersion: cancelled.run.version,
    requestKey: `product-batch-cancel-retry-${marker}`
  });
  const [cancelledRetryRow] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.publicId, cancelledRetry.run.publicId));
  assert.equal((await db.select({ id: schema.researchEvalCaseTraces.id }).from(schema.researchEvalCaseTraces)
    .where(drizzle.eq(schema.researchEvalCaseTraces.evalRunId, cancelledRetryRow!.id))).length, 2,
  "cancelled batch retry 必须复制全部 trace");
  await owner.researchEvals.cancel({
    projectId: primaryFixture.project.id,
    runPublicId: cancelledRetry.run.publicId,
    expectedVersion: cancelledRetry.run.version
  });

  const staleCandidate = await owner.researchEvals.create({
    projectId: primaryFixture.project.id,
    requestKey: `product-batch-stale-${marker}`,
    datasetKind: "product_trace_batch",
    agentRunPublicIds: [productRuns[1]!.publicId, productRuns[3]!.publicId]
  });
  assert.equal(await runTargetedProductBatch(
    staleCandidate.run.publicId,
    `product-batch-stale-step-${marker}`
  ), "progressed");
  try {
    await db.update(schema.researchSources).set({ archivedAt: new Date() })
      .where(drizzle.eq(schema.researchSources.id, primaryFixture.sourceId));
    assert.equal(await runTargetedProductBatch(
      staleCandidate.run.publicId,
      `product-batch-stale-drift-${marker}`
    ), "stale");
  } finally {
    await db.update(schema.researchSources).set({ archivedAt: null })
      .where(drizzle.eq(schema.researchSources.id, primaryFixture.sourceId));
  }
  const staleView = await owner.researchEvals.byId({
    projectId: primaryFixture.project.id,
    runPublicId: staleCandidate.run.publicId
  });
  assert.equal(staleView.run.status, "stale");
  const staleRow = await assertZeroReservedBudget(staleCandidate.run.publicId);
  const staleCases = await db.select({ status: schema.researchEvalRunCases.status })
    .from(schema.researchEvalRunCases)
    .where(drizzle.eq(schema.researchEvalRunCases.evalRunId, staleRow.id));
  assert.deepEqual(staleCases.map((item) => item.status).sort(), ["passed", "stale"],
    "drift 必须保留已 passed 案，只把剩余 pending/running 案终结为 stale");
  await assert.rejects(owner.researchEvals.report({
    projectId: primaryFixture.project.id,
    runPublicId: staleCandidate.run.publicId
  }), (error: unknown) => (error as { code?: string }).code === "CONFLICT");
  const staleRetry = await owner.researchEvals.retry({
    projectId: primaryFixture.project.id,
    runPublicId: staleCandidate.run.publicId,
    expectedVersion: staleView.run.version,
    requestKey: `product-batch-stale-retry-${marker}`
  });
  const [staleRetryRow] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.publicId, staleRetry.run.publicId));
  assert.equal((await db.select({ id: schema.researchEvalCaseTraces.id }).from(schema.researchEvalCaseTraces)
    .where(drizzle.eq(schema.researchEvalCaseTraces.evalRunId, staleRetryRow!.id))).length, 2,
  "stale batch 在血缘恢复后 retry 必须复制全部 trace");
  await owner.researchEvals.cancel({
    projectId: primaryFixture.project.id,
    runPublicId: staleRetry.run.publicId,
    expectedVersion: staleRetry.run.version
  });

  const retried = await owner.researchEvals.retry({
    projectId: primaryFixture.project.id,
    runPublicId: created.publicId,
    expectedVersion: finalView.run.version,
    requestKey: `product-batch-retry-${marker}`
  });
  assert.notEqual(retried.run.publicId, created.publicId);
  assert.equal(retried.run.budget.maxCandidateCalls, 3,
    "父 run 的 2*N candidate ceiling 消耗 N 后，唯一 child 只能继承余下 N");
  const [retryRow] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.publicId, retried.run.publicId));
  const retryTraces = await db.select().from(schema.researchEvalCaseTraces)
    .where(drizzle.eq(schema.researchEvalCaseTraces.evalRunId, retryRow!.id));
  assert.equal(retryTraces.length, 3);
  assert.deepEqual(new Set(retryTraces.map((row) => row.agentRunId)),
    new Set(traces.map((row) => row.agentRunId)), "retry 必须复制全部 trace，不得只取第一案");
  assert.deepEqual([
    await runTargetedProductBatch(retried.run.publicId, `product-batch-retry-1-${marker}`),
    await runTargetedProductBatch(retried.run.publicId, `product-batch-retry-2-${marker}`),
    await runTargetedProductBatch(retried.run.publicId, `product-batch-retry-3-${marker}`)
  ], ["progressed", "progressed", "failed"]);
  const retryFinal = await owner.researchEvals.byId({
    projectId: primaryFixture.project.id,
    runPublicId: retried.run.publicId
  });
  assert.equal(retryFinal.run.budget.usedCandidateCalls, 3);
  await assert.rejects(owner.researchEvals.retry({
    projectId: primaryFixture.project.id,
    runPublicId: created.publicId,
    expectedVersion: finalView.run.version,
    requestKey: `product-batch-second-child-${marker}`
  }), (error: unknown) => (error as { code?: string }).code === "CONFLICT",
  "首个 child 终态后，同一父 run 仍只能有一个 immutable child");
  await assert.rejects(owner.researchEvals.retry({
    projectId: primaryFixture.project.id,
    runPublicId: retried.run.publicId,
    expectedVersion: retryFinal.run.version,
    requestKey: `product-batch-grandchild-${marker}`
  }), (error: unknown) => (error as { code?: string }).code === "CONFLICT",
  "child 用尽余下 N candidate budget 后不得再创建 grandchild");
});
