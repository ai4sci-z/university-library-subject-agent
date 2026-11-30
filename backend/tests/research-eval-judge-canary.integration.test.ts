import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function allKeys(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => allKeys(item, output));
  else if (value && typeof value === "object") Object.entries(value as Record<string, unknown>)
    .forEach(([key, item]) => { output.add(key); allKeys(item, output); });
  return output;
}

test("P0-00C-S2 Judge A/B+B/A 零外发 canary 在真实 MySQL 闭合三调用、pair、预算与安全报告",
  { skip: !enabled }, async (t) => {
    assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "Judge canary 集成测试只能运行在隔离 MySQL");
    const [{ appRouter }, store, executor, contract, { db, pool }, schema, drizzle] = await Promise.all([
      import("../src/api/root.ts"),
      import("../src/lib/research-eval-store.ts"),
      import("../src/lib/research-eval-judge-canary-executor.ts"),
      import("../src/lib/research-eval-judge-canary.ts"),
      import("../src/db/client.ts"),
      import("../src/db/schema.ts"),
      import("drizzle-orm")
    ]);
    const marker = randomUUID();
    const ids = { owner: 989_561, outsider: 989_562 } as const;
    const userIds = Object.values(ids);
    const projectIds: number[] = [];
    const runPublicIds: string[] = [];
    const previous = {
      nodeEnv: process.env.NODE_ENV,
      sourceCommit: process.env.RESEARCH_EVAL_SOURCE_COMMIT,
      migrationHead: process.env.RESEARCH_EVAL_MIGRATION_HEAD,
      runtimeDigest: process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST
    };
    process.env.NODE_ENV = "test";
    process.env.RESEARCH_EVAL_SOURCE_COMMIT = "c".repeat(40);
    process.env.RESEARCH_EVAL_MIGRATION_HEAD = "0047_mute_stardust";
    process.env.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST = `sha256:${"d".repeat(64)}`;

    const caller = (id: number) => appRouter.createCaller({
      user: { id, name: `Judge 账本用户-${id}`, role: "user" },
      authMethod: "local",
      requestId: `judge-canary-${marker}-${id}`,
      clientAddressHash: "judge-canary-integration"
    });
    const owner = caller(ids.owner);
    const outsider = caller(ids.outsider);
    const claimExpected = async (ownerName: string, publicId: string) => {
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const claimed = await store.claimResearchEvalRun(ownerName, 30_000);
        if (!claimed) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          continue;
        }
        assert.equal(claimed.publicId, publicId, "隔离库不得抢到非本测试运行");
        return claimed;
      }
      assert.fail(`未能抢占 Judge canary ${publicId}`);
    };

    t.after(async () => {
      try {
        if (runPublicIds.length) {
          await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.targetId, runPublicIds));
        }
        if (projectIds.length) {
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
          const runs = await db.select({ id: schema.researchEvalRuns.id }).from(schema.researchEvalRuns)
            .where(drizzle.inArray(schema.researchEvalRuns.projectId, projectIds))
            .orderBy(drizzle.desc(schema.researchEvalRuns.id));
          for (const run of runs) await db.delete(schema.researchEvalRuns).where(drizzle.eq(schema.researchEvalRuns.id, run.id));
          await db.delete(schema.researchEvalCases)
            .where(drizzle.inArray(schema.researchEvalCases.projectId, projectIds));
          await db.delete(schema.researchEvalDatasets)
            .where(drizzle.inArray(schema.researchEvalDatasets.projectId, projectIds));
          await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
          await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
        }
        await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
        await removeResearchTestUsers(userIds);
      } finally {
        if (previous.nodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = previous.nodeEnv;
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
    const project = await owner.researchProjects.create({ title: `Judge canary-${marker}` });
    const outsiderProject = await outsider.researchProjects.create({ title: `Judge outsider-${marker}` });
    projectIds.push(project.id, outsiderProject.id);

    const processing = await owner.researchEvals.processing({ projectId: project.id });
    const option = processing.datasetOptions.find((item) => item.kind === "judge_canary");
    assert.deepEqual(option && {
      version: option.datasetVersion,
      cases: option.caseCount,
      external: option.externalProcessing,
      requiresAgent: option.requiresAgentRun,
      available: option.available
    }, {
      version: contract.RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
      cases: 1,
      external: false,
      requiresAgent: false,
      available: true
    });
    await assert.rejects(outsider.researchEvals.create({
      projectId: project.id,
      requestKey: randomUUID(),
      datasetKind: "judge_canary"
    }));

    const stableKey = randomUUID();
    const sameKey = await Promise.all(Array.from({ length: 20 }, () => owner.researchEvals.create({
      projectId: project.id,
      requestKey: stableKey,
      datasetKind: "judge_canary" as const
    })));
    runPublicIds.push(sameKey[0]!.run.publicId);
    assert.equal(new Set(sameKey.map((result) => result.run.publicId)).size, 1);
    assert.equal(sameKey.filter((result) => !result.replayed).length, 1);
    const created = sameKey[0]!.run;
    assert.equal(created.datasetKind, "judge_canary");
    assert.equal(created.externalProcessing, false);

    const workerOwner = `judge-worker-${marker}`;
    const claimed = await claimExpected(workerOwner, created.publicId);
    const preparations = await Promise.all(Array.from({ length: 20 }, () =>
      store.prepareResearchEvalJudgeCanaryExecution({ runId: claimed.id, owner: workerOwner })));
    const prepared = preparations[0];
    assert.ok(prepared?.status === "ready");
    for (const replay of preparations) {
      assert.ok(replay?.status === "ready");
      assert.deepEqual([
        replay.candidate.modelCallId, replay.judgeAb.modelCallId, replay.judgeBa.modelCallId,
        replay.candidate.reservationId, replay.judgeAb.reservationId, replay.judgeBa.reservationId
      ], [
        prepared.candidate.modelCallId, prepared.judgeAb.modelCallId, prepared.judgeBa.modelCallId,
        prepared.candidate.reservationId, prepared.judgeAb.reservationId, prepared.judgeBa.reservationId
      ]);
    }
    const [reservedRun] = await db.select().from(schema.researchEvalRuns)
      .where(drizzle.eq(schema.researchEvalRuns.id, claimed.id));
    assert.deepEqual([
      reservedRun.reservedCandidateCalls, reservedRun.reservedJudgeCalls,
      reservedRun.reservedInputTokens, reservedRun.reservedOutputTokens, reservedRun.reservedCostMicros
    ], [1, 2, 3, 3, 3]);
    const preparedCalls = await db.select().from(schema.researchEvalModelCalls)
      .where(drizzle.eq(schema.researchEvalModelCalls.evalRunId, claimed.id));
    const preparedPairs = await db.select().from(schema.researchEvalJudgePairs)
      .where(drizzle.eq(schema.researchEvalJudgePairs.evalRunId, claimed.id));
    const preparedReservations = await db.select().from(schema.researchEvalBudgetReservations)
      .where(drizzle.eq(schema.researchEvalBudgetReservations.evalRunId, claimed.id));
    assert.deepEqual(preparedCalls.map((call) => call.callKind).sort(), ["candidate", "judge_ab", "judge_ba"]);
    assert.equal(preparedCalls.every((call) => call.status === "running"), true);
    assert.equal(preparedPairs.length, 1);
    assert.equal(preparedPairs[0]?.status, "pending");
    assert.equal(preparedReservations.length, 3);
    assert.equal(preparedReservations.every((reservation) => reservation.status === "reserved"), true);

    const execution = executor.executeResearchEvalJudgeCanary({
      datasetHash: prepared.datasetHash,
      caseHash: prepared.caseHash
    });
    const completions = await Promise.all(Array.from({ length: 20 }, () => store.completeResearchEvalRun({
      runId: claimed.id,
      owner: workerOwner,
      execution,
      prepared
    })));
    assert.equal(completions.filter((result) => result === "completed").length, 1);
    assert.equal(completions.filter((result) => result === "lease_lost").length, 19);

    const [completedRun] = await db.select().from(schema.researchEvalRuns)
      .where(drizzle.eq(schema.researchEvalRuns.id, claimed.id));
    const calls = await db.select().from(schema.researchEvalModelCalls)
      .where(drizzle.eq(schema.researchEvalModelCalls.evalRunId, claimed.id));
    const [pair] = await db.select().from(schema.researchEvalJudgePairs)
      .where(drizzle.eq(schema.researchEvalJudgePairs.evalRunId, claimed.id));
    const reservations = await db.select().from(schema.researchEvalBudgetReservations)
      .where(drizzle.eq(schema.researchEvalBudgetReservations.evalRunId, claimed.id));
    const metrics = await db.select().from(schema.researchEvalMetrics)
      .where(drizzle.eq(schema.researchEvalMetrics.evalRunId, claimed.id));
    const [runCase] = await db.select().from(schema.researchEvalRunCases)
      .where(drizzle.eq(schema.researchEvalRunCases.evalRunId, claimed.id));
    assert.equal(completedRun.status, "completed");
    assert.deepEqual([
      completedRun.usedCandidateCalls, completedRun.usedJudgeCalls,
      completedRun.usedInputTokens, completedRun.usedOutputTokens, completedRun.usedCostMicros,
      completedRun.reservedCandidateCalls, completedRun.reservedJudgeCalls,
      completedRun.reservedInputTokens, completedRun.reservedOutputTokens, completedRun.reservedCostMicros
    ], [1, 2, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(calls.length, 3);
    assert.equal(calls.every((call) => call.status === "succeeded"), true);
    assert.equal(calls.find((call) => call.callKind === "candidate")?.positionDecision, null);
    assert.equal(calls.find((call) => call.callKind === "judge_ab")?.positionDecision, "first");
    assert.equal(calls.find((call) => call.callKind === "judge_ba")?.positionDecision, "second");
    assert.equal(calls.every((call) => call.inputTokens === 0 && call.outputTokens === 0 && call.costMicros === 0), true);
    assert.deepEqual([pair.status, pair.outcome], ["agreed", "candidate_a"]);
    assert.equal(reservations.every((reservation) => reservation.status === "settled"
      && reservation.actualInputTokens === 0 && reservation.actualOutputTokens === 0
      && reservation.actualCostMicros === 0), true);
    assert.deepEqual(metrics.map((metric) => `${metric.evaluatorType}:${metric.metricName}`).sort(), [
      "rule:judge_lineage_integrity", "rule:judge_pair_consistency", "runtime:judge_order_pair_complete"
    ]);
    assert.equal(metrics.every((metric) => metric.passed && metric.evaluatorType !== "judge"), true);
    assert.deepEqual([runCase.status, runCase.metricsComplete, runCase.traceVerified, runCase.judgePairVerified],
      ["passed", true, true, true]);

    const report = await owner.researchEvals.report({ projectId: project.id, runPublicId: created.publicId });
    assert.deepEqual(report.summary, {
      ledgerEntries: { candidate: 1, judgeReceipts: 2 },
      judgePair: { status: "agreed", outcome: "candidate_a" },
      externalModelCalls: 0,
      realJudgeCalls: 0
    });
    assert.equal(report.cases.length, 1);
    assert.equal(report.cases[0]?.metrics.length, 3);
    assert.deepEqual(report.cases[0]?.trace, { verified: true, scope: "ledger", bindingVersion: null });
    const denied = [
      "inputHash", "outputHash", "receiptHash", "orderHash", "rubricHash", "positionDecision",
      "prompt", "reasoning", "candidateA", "candidateB", "providerAlias", "modelAlias",
      "requestKey", "requestHash", "leaseOwner", "internalId"
    ];
    const reportKeys = allKeys(report);
    denied.forEach((key) => assert.equal(reportKeys.has(key), false, `Judge report 不得暴露 ${key}`));

    const failing = await owner.researchEvals.create({
      projectId: project.id, requestKey: randomUUID(), datasetKind: "judge_canary"
    });
    runPublicIds.push(failing.run.publicId);
    const failOwner = `judge-fail-${marker}`;
    const failClaim = await claimExpected(failOwner, failing.run.publicId);
    const failPrepared = await store.prepareResearchEvalJudgeCanaryExecution({ runId: failClaim.id, owner: failOwner });
    assert.ok(failPrepared?.status === "ready");
    await db.update(schema.researchEvalJudgePairs).set({ orderCommitHash: "f".repeat(64) })
      .where(drizzle.eq(schema.researchEvalJudgePairs.evalRunId, failClaim.id));
    await assert.rejects(store.completeResearchEvalRun({
      runId: failClaim.id,
      owner: failOwner,
      execution: executor.executeResearchEvalJudgeCanary({
        datasetHash: failPrepared.datasetHash,
        caseHash: failPrepared.caseHash
      }),
      prepared: failPrepared
    }), /冻结血缘/);
    assert.equal(await store.failResearchEvalRun({
      runId: failClaim.id,
      owner: failOwner,
      category: "judge_canary_injected_failure"
    }), true);
    const [failedRun] = await db.select().from(schema.researchEvalRuns)
      .where(drizzle.eq(schema.researchEvalRuns.id, failClaim.id));
    const [failedPair] = await db.select().from(schema.researchEvalJudgePairs)
      .where(drizzle.eq(schema.researchEvalJudgePairs.evalRunId, failClaim.id));
    const failedReservations = await db.select().from(schema.researchEvalBudgetReservations)
      .where(drizzle.eq(schema.researchEvalBudgetReservations.evalRunId, failClaim.id));
    assert.deepEqual([
      failedRun.status, failedRun.reservedCandidateCalls, failedRun.reservedJudgeCalls,
      failedRun.reservedInputTokens, failedRun.reservedOutputTokens, failedRun.reservedCostMicros
    ], ["failed", 0, 0, 0, 0, 0]);
    assert.equal(failedPair.status, "error");
    assert.equal(failedReservations.every((reservation) => reservation.status === "released"), true);

    const datasetCountBeforeProductionAttempt = (await db.select({ id: schema.researchEvalDatasets.id })
      .from(schema.researchEvalDatasets).where(drizzle.eq(schema.researchEvalDatasets.projectId, outsiderProject.id))).length;
    process.env.NODE_ENV = "production";
    await assert.rejects(outsider.researchEvals.create({
      projectId: outsiderProject.id,
      requestKey: randomUUID(),
      datasetKind: "judge_canary"
    }), /仅允许本地零外发环境/);
    const datasetCountAfterProductionAttempt = (await db.select({ id: schema.researchEvalDatasets.id })
      .from(schema.researchEvalDatasets).where(drizzle.eq(schema.researchEvalDatasets.projectId, outsiderProject.id))).length;
    assert.equal(datasetCountAfterProductionAttempt, datasetCountBeforeProductionAttempt,
      "production gate 必须在任何 dataset/run 写入前拒绝");
    process.env.NODE_ENV = "test";
  });
