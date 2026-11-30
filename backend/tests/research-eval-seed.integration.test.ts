import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function allKeys(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => allKeys(item, output));
  else if (value && typeof value === "object") Object.entries(value as Record<string, unknown>).forEach(([key, item]) => {
    output.add(key);
    allKeys(item, output);
  });
  return output;
}

function isCheckViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current as { message?: string; code?: string; errno?: number; cause?: unknown };
    if (candidate.code === "ER_CHECK_CONSTRAINT_VIOLATED" || candidate.errno === 3819
      || /check constraint .* (?:violated|failed)/i.test(candidate.message ?? "")) return true;
    current = candidate.cause;
  }
  return false;
}

test("P0-00C-S1 seed 回放在真实 MySQL 中闭合选择、单例、冻结 trace、预算与报告", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "seed 回放集成测试只能运行在隔离 MySQL");
  const [{ appRouter }, store, executor, dataset, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/lib/research-eval-store.ts"),
    import("../src/lib/research-eval-executor.ts"),
    import("../src/lib/research-eval-seed-dataset.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const rawSentinel = `RAW-SEED-SENTINEL-${marker}`;
  const ids = { owner: 989_551, otherOwner: 989_552 } as const;
  const userIds = Object.values(ids);
  const projectIds: number[] = [];
  const agentRunIds: number[] = [];
  const manuscriptIds: number[] = [];
  const previous = {
    sourceCommit: process.env.RESEARCH_EVAL_SOURCE_COMMIT,
    migrationHead: process.env.RESEARCH_EVAL_MIGRATION_HEAD,
    runtimeDigest: process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST
  };
  process.env.RESEARCH_EVAL_SOURCE_COMMIT = "c".repeat(40);
  process.env.RESEARCH_EVAL_MIGRATION_HEAD = "0044_academic_workshop_details";
  process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST = `sha256:${"d".repeat(64)}`;

  const caller = (id: number) => appRouter.createCaller({
    user: { id, name: `Seed 评测用户-${id}`, role: "user" },
    authMethod: "local",
    requestId: `seed-eval-${marker}-${id}`,
    clientAddressHash: "seed-eval-integration"
  });
  const owner = caller(ids.owner);
  const otherOwner = caller(ids.otherOwner);
  const claimExpected = async (ownerName: string, publicId: string) => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const claimed = await store.claimResearchEvalRun(ownerName, 30_000);
      if (!claimed) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        continue;
      }
      assert.equal(claimed.publicId, publicId, "隔离库中不得抢到非本测试目标运行");
      return claimed;
    }
    assert.fail(`未能抢占预期 seed run ${publicId}`);
  };

  t.after(async () => {
    try {
      if (projectIds.length) {
        await db.delete(schema.researchEvalBudgetReservations).where(drizzle.inArray(schema.researchEvalBudgetReservations.projectId, projectIds));
        await db.delete(schema.researchEvalCaseTraces).where(drizzle.inArray(schema.researchEvalCaseTraces.projectId, projectIds));
        await db.delete(schema.researchEvalJudgePairs).where(drizzle.inArray(schema.researchEvalJudgePairs.projectId, projectIds));
        await db.delete(schema.researchEvalMetrics).where(drizzle.inArray(schema.researchEvalMetrics.projectId, projectIds));
        await db.delete(schema.researchEvalModelCalls).where(drizzle.inArray(schema.researchEvalModelCalls.projectId, projectIds));
        await db.delete(schema.researchEvalRunCases).where(drizzle.inArray(schema.researchEvalRunCases.projectId, projectIds));
        // retry lineage is immutable. Delete test-only runs from descendant to
        // ancestor after all dependent ledgers are gone; never disable or
        // rewrite the production FK/trigger invariant just for cleanup.
        const cleanupRuns = await db.select({ id: schema.researchEvalRuns.id })
          .from(schema.researchEvalRuns)
          .where(drizzle.inArray(schema.researchEvalRuns.projectId, projectIds))
          .orderBy(drizzle.desc(schema.researchEvalRuns.id));
        for (const run of cleanupRuns) {
          await db.delete(schema.researchEvalRuns).where(drizzle.eq(schema.researchEvalRuns.id, run.id));
        }
        await db.delete(schema.researchEvalCases).where(drizzle.inArray(schema.researchEvalCases.projectId, projectIds));
        await db.delete(schema.researchEvalDatasets).where(drizzle.inArray(schema.researchEvalDatasets.projectId, projectIds));
      }
      if (agentRunIds.length) {
        await db.delete(schema.agentRunResearchBindings).where(drizzle.inArray(schema.agentRunResearchBindings.runId, agentRunIds));
        await db.delete(schema.agentRuns).where(drizzle.inArray(schema.agentRuns.id, agentRunIds));
      }
      for (const manuscriptId of manuscriptIds) {
        await db.update(schema.researchManuscripts).set({ currentRevisionId: null })
          .where(drizzle.eq(schema.researchManuscripts.id, manuscriptId));
        await db.delete(schema.manuscriptRevisions).where(drizzle.eq(schema.manuscriptRevisions.manuscriptId, manuscriptId));
      }
      if (projectIds.length) {
        await db.delete(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
      await removeResearchTestUsers(userIds);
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
  const project = await owner.researchProjects.create({ title: `Seed 回放-${marker}` });
  const otherProject = await otherOwner.researchProjects.create({ title: `Seed 回放跨项目-${marker}` });
  projectIds.push(project.id, otherProject.id);

  async function createManuscript(projectId: number, actorId: number, label: string) {
    const [manuscriptInsert] = await db.insert(schema.researchManuscripts).values({
      projectId, title: `${label}-${marker}`, createdBy: actorId
    });
    const manuscriptId = Number(manuscriptInsert.insertId);
    manuscriptIds.push(manuscriptId);
    const [revisionInsert] = await db.insert(schema.manuscriptRevisions).values({
      projectId,
      manuscriptId,
      revisionNo: 1,
      contentHash: "e".repeat(64),
      idempotencyKey: randomUUID(),
      changeSummary: "seed evaluation fixture",
      createdBy: actorId
    });
    const revisionId = Number(revisionInsert.insertId);
    await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId })
      .where(drizzle.eq(schema.researchManuscripts.id, manuscriptId));
    return { manuscriptId, revisionId };
  }

  const manuscript = await createManuscript(project.id, ids.owner, "主项目文稿");
  const otherManuscript = await createManuscript(otherProject.id, ids.otherOwner, "跨项目文稿");

  async function createBoundRun(input: {
    projectId: number;
    actorId: number;
    manuscriptId: number;
    revisionId: number;
    goal?: string;
    answer?: string | null;
    status?: "pending" | "running" | "completed" | "partial";
  }) {
    const publicId = randomUUID();
    const [runInsert] = await db.insert(schema.agentRuns).values({
      publicId,
      userId: input.actorId,
      sessionId: `seed-session-${randomUUID()}`,
      requestKey: randomUUID(),
      requestHash: "f".repeat(64),
      goal: input.goal ?? dataset.RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
      status: input.status ?? "completed",
      phase: "done",
      state: { schemaVersion: 1 },
      answer: input.answer === undefined
        ? `${rawSentinel} 本报告聚焦生成式人工智能、中国高校治理与近五年的研究范围。`
        : input.answer,
      terminationReason: input.status === "pending" || input.status === "running" ? null : "completed",
      version: 1,
      completedAt: input.status === "pending" || input.status === "running" ? null : new Date()
    });
    const runId = Number(runInsert.insertId);
    agentRunIds.push(runId);
    await db.insert(schema.agentRunResearchBindings).values({
      runId,
      projectId: input.projectId,
      manuscriptId: input.manuscriptId,
      inputRevisionId: input.revisionId,
      version: 1
    });
    return { runId, publicId };
  }

  const good = await createBoundRun({
    projectId: project.id, actorId: ids.owner,
    manuscriptId: manuscript.manuscriptId, revisionId: manuscript.revisionId
  });
  const nonterminal = await createBoundRun({
    projectId: project.id, actorId: ids.owner,
    manuscriptId: manuscript.manuscriptId, revisionId: manuscript.revisionId, status: "running"
  });
  const badGoal = await createBoundRun({
    projectId: project.id, actorId: ids.owner,
    manuscriptId: manuscript.manuscriptId, revisionId: manuscript.revisionId,
    goal: "研究任意不相关主题。"
  });
  const crossProject = await createBoundRun({
    projectId: otherProject.id, actorId: ids.otherOwner,
    manuscriptId: otherManuscript.manuscriptId, revisionId: otherManuscript.revisionId
  });
  const otherActorSameProject = await createBoundRun({
    projectId: project.id, actorId: ids.otherOwner,
    manuscriptId: manuscript.manuscriptId, revisionId: manuscript.revisionId
  });

  const processing = await owner.researchEvals.processing({ projectId: project.id });
  const seedOption = processing.datasetOptions.find((item) => item.kind === "seed");
  assert.equal(seedOption?.datasetVersion, dataset.RESEARCH_EVAL_SEED_DATASET_VERSION);
  assert.equal(seedOption?.caseCount, 1);
  assert.equal(seedOption?.externalProcessing, false);
  assert.equal(seedOption?.requiresAgentRun, true);
  assert.equal(seedOption && "requiredAgentGoal" in seedOption, false, "processing DTO 不得暴露冻结 goal 正文");

  const eligible = await owner.researchEvals.eligibleSeedRuns({ projectId: project.id });
  assert.deepEqual(eligible.items.map((item) => item.publicId), [good.publicId]);
  assert.deepEqual(Object.keys(eligible.items[0]!).sort(), ["createdAt", "publicId", "status"]);
  assert.equal(allKeys(eligible).has("answer"), false);
  assert.equal(JSON.stringify({ processing, eligible }).includes(rawSentinel), false,
    "processing/eligible DTO 不得暴露 Agent 原始 goal 或 answer");

  for (const agentRunPublicId of [
    randomUUID(), nonterminal.publicId, badGoal.publicId, crossProject.publicId, otherActorSameProject.publicId
  ]) {
    await assert.rejects(owner.researchEvals.create({
      projectId: project.id,
      requestKey: randomUUID(),
      datasetKind: "seed",
      agentRunPublicId
    }));
  }

  const stableKey = randomUUID();
  const sameKey = await Promise.all(Array.from({ length: 20 }, () => owner.researchEvals.create({
    projectId: project.id,
    requestKey: stableKey,
    datasetKind: "seed" as const,
    agentRunPublicId: good.publicId
  })));
  assert.equal(new Set(sameKey.map((item) => item.run.publicId)).size, 1);
  assert.equal(sameKey.filter((item) => !item.replayed).length, 1);
  const drifting = sameKey[0]!.run;
  await db.update(schema.agentRunResearchBindings).set({ version: 2 })
    .where(drizzle.eq(schema.agentRunResearchBindings.runId, good.runId));
  const replayAfterDrift = await owner.researchEvals.create({
    projectId: project.id,
    requestKey: stableKey,
    datasetKind: "seed",
    agentRunPublicId: good.publicId
  });
  assert.equal(replayAfterDrift.replayed, true, "同一稳定请求在绑定漂移后仍必须重放原运行");
  assert.equal(replayAfterDrift.run.publicId, drifting.publicId);
  await assert.rejects(owner.researchEvals.create({
    projectId: project.id,
    requestKey: randomUUID(),
    datasetKind: "seed",
    agentRunPublicId: good.publicId
  }), "活跃 seed 单例必须拒绝新的 requestKey");
  const driftOwner = `seed-drift-${marker}`;
  const driftClaim = await claimExpected(driftOwner, drifting.publicId);
  assert.deepEqual(await store.prepareResearchEvalSeedExecution({ runId: driftClaim.id, owner: driftOwner }),
    { status: "stale" });
  const [driftingRow] = await db.select({ id: schema.researchEvalRuns.id, status: schema.researchEvalRuns.status })
    .from(schema.researchEvalRuns).where(drizzle.eq(schema.researchEvalRuns.publicId, drifting.publicId));
  assert.equal(driftingRow.status, "stale");
  assert.equal((await db.select().from(schema.researchEvalModelCalls)
    .where(drizzle.eq(schema.researchEvalModelCalls.evalRunId, driftingRow.id))).length, 0);
  assert.equal((await db.select().from(schema.researchEvalMetrics)
    .where(drizzle.eq(schema.researchEvalMetrics.evalRunId, driftingRow.id))).length, 0);

  const successfulAgent = await createBoundRun({
    projectId: project.id, actorId: ids.owner,
    manuscriptId: manuscript.manuscriptId, revisionId: manuscript.revisionId, status: "partial"
  });
  const successful = await owner.researchEvals.create({
    projectId: project.id,
    requestKey: randomUUID(),
    datasetKind: "seed",
    agentRunPublicId: successfulAgent.publicId
  });
  const [queuedImmediately] = await db.select({ nextAttemptAt: schema.researchEvalRuns.nextAttemptAt })
    .from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.publicId, successful.run.publicId));
  assert.equal(queuedImmediately.nextAttemptAt, null,
    "新建 queued run 必须以 NULL 表示立即可抢占，不能受 DATETIME(0) 亚秒四舍五入影响");
  const successOwner = `seed-success-${marker}`;
  const successClaim = await claimExpected(successOwner, successful.run.publicId);
  const concurrentPreparations = await Promise.all(Array.from({ length: 20 }, () =>
    store.prepareResearchEvalSeedExecution({ runId: successClaim.id, owner: successOwner })));
  const successPreparation = concurrentPreparations[0];
  assert.ok(successPreparation?.status === "ready");
  for (const preparation of concurrentPreparations) {
    assert.ok(preparation?.status === "ready");
    assert.equal(preparation.modelCallId, successPreparation.modelCallId,
      "20 个并发 prepare 必须重放同一 model call");
    assert.equal(preparation.reservationId, successPreparation.reservationId,
      "20 个并发 prepare 必须重放同一预算预留");
    assert.equal(preparation.reservationRequestHash, successPreparation.reservationRequestHash,
      "20 个并发 prepare 必须使用同一冻结请求 hash");
  }
  const [reservedRun] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, successClaim.id));
  assert.equal(reservedRun.reservedCandidateCalls, 1);
  assert.equal(reservedRun.reservedJudgeCalls, 0);
  assert.equal(reservedRun.reservedInputTokens, 1);
  assert.equal(reservedRun.reservedOutputTokens, 1);
  assert.equal(reservedRun.reservedCostMicros, 1);
  const successExecution = await executor.executeResearchEvalSeedReplay({
    datasetHash: successPreparation.datasetHash,
    candidateModelAlias: successPreparation.candidateModelAlias,
    trace: successPreparation.trace
  });
  assert.equal(await store.completeResearchEvalRun({
    runId: successClaim.id,
    owner: successOwner,
    execution: successExecution,
    prepared: {
      runCaseId: successPreparation.runCaseId,
      modelCallId: successPreparation.modelCallId,
      inputHash: successPreparation.inputHash,
      reservationId: successPreparation.reservationId,
      reservationRequestHash: successPreparation.reservationRequestHash
    }
  }), "completed");
  const [successfulRow] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.publicId, successful.run.publicId));
  assert.equal(successfulRow.usedCandidateCalls, 1);
  assert.equal(successfulRow.usedInputTokens, 0);
  assert.equal(successfulRow.usedOutputTokens, 0);
  assert.equal(successfulRow.usedCostMicros, 0);
  assert.equal(successfulRow.reservedCandidateCalls, 0);
  assert.equal(successfulRow.reservedJudgeCalls, 0);
  assert.equal(successfulRow.reservedInputTokens, 0);
  assert.equal(successfulRow.reservedOutputTokens, 0);
  assert.equal(successfulRow.reservedCostMicros, 0);
  const traces = await db.select().from(schema.researchEvalCaseTraces)
    .where(drizzle.eq(schema.researchEvalCaseTraces.evalRunId, successfulRow.id));
  const calls = await db.select().from(schema.researchEvalModelCalls)
    .where(drizzle.eq(schema.researchEvalModelCalls.evalRunId, successfulRow.id));
  const reservations = await db.select().from(schema.researchEvalBudgetReservations)
    .where(drizzle.eq(schema.researchEvalBudgetReservations.evalRunId, successfulRow.id));
  const metrics = await db.select().from(schema.researchEvalMetrics)
    .where(drizzle.eq(schema.researchEvalMetrics.evalRunId, successfulRow.id));
  const judgePairs = await db.select().from(schema.researchEvalJudgePairs)
    .where(drizzle.eq(schema.researchEvalJudgePairs.evalRunId, successfulRow.id));
  assert.equal(traces.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.callKind, "candidate");
  assert.equal(calls[0]?.status, "succeeded");
  assert.equal(calls[0]?.inputTokens, 0);
  assert.equal(calls[0]?.outputTokens, 0);
  assert.equal(calls[0]?.costMicros, 0);
  assert.equal(reservations.length, 1);
  assert.equal(reservations[0]?.status, "settled");
  assert.equal(reservations[0]?.actualCostMicros, 0);
  await assert.rejects(db.update(schema.researchEvalBudgetReservations).set({ actualInputTokens: 2 })
    .where(drizzle.eq(schema.researchEvalBudgetReservations.id, reservations[0]!.id)), isCheckViolation,
  "数据库必须拒绝 actual input 超过 reserved input");
  await assert.rejects(db.update(schema.researchEvalBudgetReservations).set({ actualOutputTokens: 2 })
    .where(drizzle.eq(schema.researchEvalBudgetReservations.id, reservations[0]!.id)), isCheckViolation,
  "数据库必须拒绝 actual output 超过 reserved output");
  await assert.rejects(db.update(schema.researchEvalBudgetReservations).set({ actualCostMicros: 2 })
    .where(drizzle.eq(schema.researchEvalBudgetReservations.id, reservations[0]!.id)), isCheckViolation,
  "数据库必须拒绝 actual cost 超过 reserved cost");
  assert.equal(metrics.length, 2);
  assert.equal(judgePairs.length, 0);

  const report = await owner.researchEvals.report({
    projectId: project.id,
    runPublicId: successful.run.publicId
  });
  assert.equal(report.cases.length, 1, "多 metric join 不得复制 case 基数");
  assert.equal(report.cases[0]?.caseKey, dataset.RESEARCH_EVAL_SEED_CASE_KEY,
    "独立 S1 必须使用产品范围保持 case 身份，不得复用旧澄清题");
  assert.equal(report.cases[0]?.metrics.length, 2);
  assert.equal(report.cases[0]?.metric?.passed, true, "保留首指标兼容字段");
  assert.deepEqual(report.cases[0]?.trace, { verified: true, scope: "agent_binding", bindingVersion: 1 });
  const deniedKeys = [
    "goal", "answer", "state", "agentRunId", "requestKey", "requestHash", "leaseOwner", "leaseExpiresAt",
    "prompt", "rawResponse", "reasoning", "endpoint", "apiKey", "bindingHash"
  ];
  const reportKeys = allKeys(report);
  deniedKeys.forEach((key) => assert.equal(reportKeys.has(key), false, `seed DTO 不得暴露 ${key}`));
  assert.equal(JSON.stringify(report).includes(rawSentinel), false, "seed report 不得回传 Agent 原始 answer");

  const singletonAgent = await createBoundRun({
    projectId: project.id, actorId: ids.owner,
    manuscriptId: manuscript.manuscriptId, revisionId: manuscript.revisionId
  });
  const differentKeys = await Promise.allSettled(Array.from({ length: 20 }, () => owner.researchEvals.create({
    projectId: project.id,
    requestKey: randomUUID(),
    datasetKind: "seed" as const,
    agentRunPublicId: singletonAgent.publicId
  })));
  const createdSingleton = differentKeys.filter(
    (item): item is PromiseFulfilledResult<Awaited<ReturnType<typeof owner.researchEvals.create>>> => item.status === "fulfilled"
  );
  assert.equal(createdSingleton.length, 1, "每项目+seed dataset 同时最多一个 queued/running");
  assert.equal(differentKeys.filter((item) => item.status === "rejected").length, 19);
  await owner.researchEvals.cancel({
    projectId: project.id,
    runPublicId: createdSingleton[0]!.value.run.publicId,
    expectedVersion: createdSingleton[0]!.value.run.version
  });

  const failingAgent = await createBoundRun({
    projectId: project.id, actorId: ids.owner,
    manuscriptId: manuscript.manuscriptId, revisionId: manuscript.revisionId
  });
  const failing = await owner.researchEvals.create({
    projectId: project.id,
    requestKey: randomUUID(),
    datasetKind: "seed",
    agentRunPublicId: failingAgent.publicId
  });
  const failureOwner = `seed-failure-${marker}`;
  const claimed = await claimExpected(failureOwner, failing.run.publicId);
  const prepared = await store.prepareResearchEvalSeedExecution({ runId: claimed.id, owner: failureOwner });
  assert.equal(prepared?.status, "ready");
  assert.equal(await store.failResearchEvalRun({
    runId: claimed.id,
    owner: failureOwner,
    category: "seed_injected_executor_failure"
  }), true);
  const failedCalls = await db.select().from(schema.researchEvalModelCalls)
    .where(drizzle.eq(schema.researchEvalModelCalls.evalRunId, claimed.id));
  const released = await db.select().from(schema.researchEvalBudgetReservations)
    .where(drizzle.eq(schema.researchEvalBudgetReservations.evalRunId, claimed.id));
  const failedCases = await db.select().from(schema.researchEvalRunCases)
    .where(drizzle.eq(schema.researchEvalRunCases.evalRunId, claimed.id));
  assert.equal(failedCalls[0]?.status, "failed");
  assert.equal(released[0]?.status, "released");
  assert.equal(failedCases[0]?.status, "error");
  const [failedRunBudget] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, claimed.id));
  assert.deepEqual({
    candidate: failedRunBudget.reservedCandidateCalls,
    judge: failedRunBudget.reservedJudgeCalls,
    input: failedRunBudget.reservedInputTokens,
    output: failedRunBudget.reservedOutputTokens,
    cost: failedRunBudget.reservedCostMicros
  }, { candidate: 0, judge: 0, input: 0, output: 0, cost: 0 },
  "failed 终态必须显式清零五维 outstanding 汇总");

  const cancelledAgent = await createBoundRun({
    projectId: project.id, actorId: ids.owner,
    manuscriptId: manuscript.manuscriptId, revisionId: manuscript.revisionId
  });
  const cancelPreparedRun = await owner.researchEvals.create({
    projectId: project.id, requestKey: randomUUID(), datasetKind: "seed",
    agentRunPublicId: cancelledAgent.publicId
  });
  const cancelOwner = `seed-cancel-${marker}`;
  const cancelClaim = await claimExpected(cancelOwner, cancelPreparedRun.run.publicId);
  const cancelPrepared = await store.prepareResearchEvalSeedExecution({ runId: cancelClaim.id, owner: cancelOwner });
  assert.equal(cancelPrepared?.status, "ready");
  const cancelState = await owner.researchEvals.byId({
    projectId: project.id, runPublicId: cancelPreparedRun.run.publicId
  });
  const cancelled = await owner.researchEvals.cancel({
    projectId: project.id,
    runPublicId: cancelPreparedRun.run.publicId,
    expectedVersion: cancelState.run.version
  });
  assert.equal(cancelled.run.status, "cancelled");
  const [cancelledBudget] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, cancelClaim.id));
  assert.deepEqual([
    cancelledBudget.reservedCandidateCalls, cancelledBudget.reservedJudgeCalls,
    cancelledBudget.reservedInputTokens, cancelledBudget.reservedOutputTokens,
    cancelledBudget.reservedCostMicros
  ], [0, 0, 0, 0, 0], "prepared 后 cancel 必须释放明细并清零五维汇总");

  const staleAgent = await createBoundRun({
    projectId: project.id, actorId: ids.owner,
    manuscriptId: manuscript.manuscriptId, revisionId: manuscript.revisionId
  });
  const stalePreparedRun = await owner.researchEvals.create({
    projectId: project.id, requestKey: randomUUID(), datasetKind: "seed",
    agentRunPublicId: staleAgent.publicId
  });
  const staleOwner = `seed-stale-${marker}`;
  const staleClaim = await claimExpected(staleOwner, stalePreparedRun.run.publicId);
  const stalePrepared = await store.prepareResearchEvalSeedExecution({ runId: staleClaim.id, owner: staleOwner });
  assert.equal(stalePrepared?.status, "ready");
  await db.update(schema.agentRunResearchBindings).set({ version: 2 })
    .where(drizzle.eq(schema.agentRunResearchBindings.runId, staleAgent.runId));
  assert.deepEqual(await store.prepareResearchEvalSeedExecution({ runId: staleClaim.id, owner: staleOwner }),
    { status: "stale" });
  const [staleBudget] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, staleClaim.id));
  assert.deepEqual([
    staleBudget.reservedCandidateCalls, staleBudget.reservedJudgeCalls,
    staleBudget.reservedInputTokens, staleBudget.reservedOutputTokens,
    staleBudget.reservedCostMicros
  ], [0, 0, 0, 0, 0], "prepared 后 stale 必须释放明细并清零五维汇总");

  await db.update(schema.researchEvalRuns).set({
    maxCandidateCalls: 3,
    usedCandidateCalls: 1,
    usedInputTokens: 100,
    usedOutputTokens: 50,
    usedCostMicros: 1_000,
    activeWallTimeMs: 1_000
  }).where(drizzle.eq(schema.researchEvalRuns.id, claimed.id));

  const failedState = await owner.researchEvals.byId({ projectId: project.id, runPublicId: failing.run.publicId });
  const [sourceTrace] = await db.select({
    agentRunId: schema.researchEvalCaseTraces.agentRunId,
    bindingVersion: schema.researchEvalCaseTraces.bindingVersion,
    bindingHash: schema.researchEvalCaseTraces.bindingHash
  }).from(schema.researchEvalCaseTraces)
    .where(drizzle.eq(schema.researchEvalCaseTraces.evalRunId, claimed.id));
  const siblingRetries = await Promise.allSettled(Array.from({ length: 20 }, () => owner.researchEvals.retry({
    projectId: project.id,
    runPublicId: failing.run.publicId,
    expectedVersion: failedState.run.version,
    requestKey: randomUUID()
  })));
  const createdRetries = siblingRetries.filter(
    (item): item is PromiseFulfilledResult<Awaited<ReturnType<typeof owner.researchEvals.retry>>> => item.status === "fulfilled"
  );
  assert.equal(createdRetries.length, 1, "同一 source 的 20 路不同 requestKey 只能创建一个 retry 子运行");
  assert.equal(siblingRetries.filter((item) => item.status === "rejected").length, 19,
    "同一 source 不得通过兄弟 retry 重复取得相同 lineage 余额");
  const retried = createdRetries[0]!.value;
  assert.equal(retried.run.datasetKind, "seed");
  const [firstRetryBudget] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.publicId, retried.run.publicId));
  assert.equal(firstRetryBudget.maxCandidateCalls, 2);
  assert.equal(firstRetryBudget.maxInputTokens, 8_092);
  assert.equal(firstRetryBudget.maxOutputTokens, 1_998);
  assert.equal(firstRetryBudget.maxCostMicros, 999_000);
  assert.equal(firstRetryBudget.maxWallTimeMs, 119_000,
    "retry 必须冻结 source 剩余额度，不能重新获得完整预算");
  const [retryTrace] = await db.select({
    agentRunId: schema.researchEvalCaseTraces.agentRunId,
    bindingVersion: schema.researchEvalCaseTraces.bindingVersion,
    bindingHash: schema.researchEvalCaseTraces.bindingHash
  })
    .from(schema.researchEvalCaseTraces)
    .innerJoin(schema.researchEvalRuns, drizzle.eq(schema.researchEvalRuns.id, schema.researchEvalCaseTraces.evalRunId))
    .where(drizzle.eq(schema.researchEvalRuns.publicId, retried.run.publicId));
  assert.deepEqual(retryTrace, sourceTrace, "seed retry 必须精确复制原 Agent trace 三元组");
  await db.update(schema.researchEvalRuns).set({
    usedCandidateCalls: 1,
    usedInputTokens: 200,
    usedOutputTokens: 100,
    usedCostMicros: 2_000,
    activeWallTimeMs: 2_000
  }).where(drizzle.eq(schema.researchEvalRuns.id, firstRetryBudget.id));
  const cancelledRetry = await owner.researchEvals.cancel({
    projectId: project.id,
    runPublicId: retried.run.publicId,
    expectedVersion: retried.run.version
  });
  const secondRetry = await owner.researchEvals.retry({
    projectId: project.id,
    runPublicId: retried.run.publicId,
    expectedVersion: cancelledRetry.run.version,
    requestKey: randomUUID()
  });
  const [secondRetryBudget] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.publicId, secondRetry.run.publicId));
  assert.equal(secondRetryBudget.maxCandidateCalls, 1);
  assert.equal(secondRetryBudget.maxInputTokens, 7_892);
  assert.equal(secondRetryBudget.maxOutputTokens, 1_898);
  assert.equal(secondRetryBudget.maxCostMicros, 997_000);
  assert.equal(secondRetryBudget.maxWallTimeMs, 117_000,
    "多次 retry 的 lineage allowance 必须单调不增");
  const cancelledSecondRetry = await owner.researchEvals.cancel({
    projectId: project.id,
    runPublicId: secondRetry.run.publicId,
    expectedVersion: secondRetry.run.version
  });
  await db.update(schema.agentRunResearchBindings).set({ version: 2 })
    .where(drizzle.eq(schema.agentRunResearchBindings.runId, failingAgent.runId));
  const beforeDriftRetryRuns = await db.select({ id: schema.researchEvalRuns.id }).from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.projectId, project.id));
  const beforeDriftRetryTraces = await db.select({ id: schema.researchEvalCaseTraces.id }).from(schema.researchEvalCaseTraces)
    .where(drizzle.eq(schema.researchEvalCaseTraces.projectId, project.id));
  const beforeDriftRetryAudits = await db.select({ id: schema.auditLogs.id }).from(schema.auditLogs).where(drizzle.and(
    drizzle.eq(schema.auditLogs.actorId, ids.owner), drizzle.eq(schema.auditLogs.action, "research_eval.retry")
  ));
  await assert.rejects(owner.researchEvals.retry({
    projectId: project.id,
    runPublicId: secondRetry.run.publicId,
    expectedVersion: cancelledSecondRetry.run.version,
    requestKey: randomUUID()
  }));
  assert.equal((await db.select({ id: schema.researchEvalRuns.id }).from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.projectId, project.id))).length, beforeDriftRetryRuns.length,
  "binding 漂移后 retry 不得创建新 run");
  assert.equal((await db.select({ id: schema.researchEvalCaseTraces.id }).from(schema.researchEvalCaseTraces)
    .where(drizzle.eq(schema.researchEvalCaseTraces.projectId, project.id))).length, beforeDriftRetryTraces.length,
  "binding 漂移后 retry 不得创建新 trace");
  assert.equal((await db.select({ id: schema.auditLogs.id }).from(schema.auditLogs).where(drizzle.and(
    drizzle.eq(schema.auditLogs.actorId, ids.owner), drizzle.eq(schema.auditLogs.action, "research_eval.retry")
  ))).length, beforeDriftRetryAudits.length, "binding 漂移后 retry 不得记录成功审计");

  const safeAuditRows = await db.select({
    beforeValue: schema.auditLogs.beforeValue,
    afterValue: schema.auditLogs.afterValue
  }).from(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, ids.owner));
  assert.equal(JSON.stringify(safeAuditRows).includes(rawSentinel), false, "审计日志不得记录 Agent 原始 answer");
  assert.equal(JSON.stringify(await db.select().from(schema.researchEvalModelCalls)
    .where(drizzle.eq(schema.researchEvalModelCalls.projectId, project.id))).includes(rawSentinel), false,
  "model_call 账本不得记录 Agent 原始 answer");
});
