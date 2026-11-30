import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const hex = (value: string) => value.repeat(64).slice(0, 64);
const isCheckViolation = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current as { message?: string; code?: string; errno?: number; cause?: unknown };
    if (candidate.code === "ER_CHECK_CONSTRAINT_VIOLATED" || candidate.errno === 3819
      || /check constraint .* (?:violated|failed)/i.test(candidate.message ?? "")) return true;
    current = candidate.cause;
  }
  return false;
};

test("P0-00C 评测权威账本在真实 MySQL 中锁定数据集、预算、Judge 与通过态", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "评测账本集成测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle, governor] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/research-eval-budget-governor.ts")
  ]);
  const marker = randomUUID();
  const ownerId = 989_301;
  const outsiderId = 989_302;
  const projectIds: number[] = [];
  const caller = appRouter.createCaller({
    user: { id: ownerId, name: "评测账本隔离测试", role: "user" },
    authMethod: "local",
    requestId: `eval-ledger-${marker}`,
    clientAddressHash: "eval-ledger-test"
  });

  t.after(async () => {
    if (projectIds.length) {
      const projectFilter = drizzle.inArray(schema.researchEvalDatasets.projectId, projectIds);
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
      await db.delete(schema.researchEvalRuns)
        .where(drizzle.inArray(schema.researchEvalRuns.projectId, projectIds));
      await db.delete(schema.researchEvalCases)
        .where(drizzle.inArray(schema.researchEvalCases.projectId, projectIds));
      await db.delete(schema.researchEvalDatasets).where(projectFilter);
      await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
      await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
    }
    await db.delete(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, ownerId));
    await removeResearchTestUsers([ownerId, outsiderId]);
    await pool.end();
  });

  await seedResearchTestUsers([{ id: ownerId }, { id: outsiderId }]);
  const project = await caller.researchProjects.create({ title: `评测账本 ${marker}`, description: "P0-00C" });
  projectIds.push(project.id);

  const tables = await db.execute<{ count: number }>(drizzle.sql`
    select count(*) as count from information_schema.tables
    where table_schema = database() and table_name like 'research_eval_%'
  `);
  assert.equal(Number(tables[0][0]?.count), 9);
  const foreignKeys = await db.execute<{ count: number }>(drizzle.sql`
    select count(*) as count from information_schema.referential_constraints
    where constraint_schema = database() and table_name like 'research_eval_%'
  `);
  assert.equal(Number(foreignKeys[0][0]?.count), 14);
  const checks = await db.execute<{ count: number }>(drizzle.sql`
    select count(*) as count from information_schema.table_constraints
    where table_schema = database() and table_name like 'research_eval_%' and constraint_type = 'CHECK'
  `);
  assert.equal(Number(checks[0][0]?.count), 27,
    "评测账本必须同时包含预算、Judge 结果、一次性外发许可与产品血缘状态约束");
  const retryLineageTriggers = await db.execute<{ count: number }>(drizzle.sql`
    select count(*) as count from information_schema.triggers
    where trigger_schema = database() and event_object_table = 'research_eval_runs'
      and trigger_name in ('research_eval_runs_retry_of_insert_trg','research_eval_runs_retry_of_update_trg')
  `);
  assert.equal(Number(retryLineageTriggers[0][0]?.count), 2);

  const baseDataset = {
    publicId: randomUUID(), projectId: project.id, name: "可回放基础设施 canary",
    datasetVersion: `canary-${marker}`, schemaVersion: "research-agent-canary.v0.1",
    maturity: "canary" as const, status: "draft" as const, manifestHash: hex("a"),
    manifestDocument: { schemaVersion: "research-agent-canary.v0.1", metricPolicies: [] },
    fixtureBundleHash: hex("b"), caseCount: 1, sourceCommit: "c".repeat(40),
    migrationHead: "0030_tricky_wild_child", createdBy: ownerId
  };
  await db.insert(schema.researchEvalDatasets).values(baseDataset);
  const [dataset] = await db.select().from(schema.researchEvalDatasets)
    .where(drizzle.eq(schema.researchEvalDatasets.publicId, baseDataset.publicId));
  assert.ok(dataset);

  await assert.rejects(db.insert(schema.researchEvalDatasets).values({
    ...baseDataset, publicId: randomUUID(), datasetVersion: `fake-gold-${marker}`,
    maturity: "gold", caseCount: 32
  }), isCheckViolation,
  "32 题 seed 不得伪装成 80–120 题 gold");

  const evalCasePublicId = randomUUID();
  await db.insert(schema.researchEvalCases).values({
    publicId: evalCasePublicId, projectId: project.id, datasetId: dataset.id,
    caseKey: "canary.plan-approval", caseVersion: "v1", taskKind: "recovery",
    ordinal: 0, caseHash: hex("d"), fixtureHash: hex("e"),
    definitionDocument: { adapter: "plan-approval.v1", metrics: ["completed"] }
  });
  const [evalCase] = await db.select().from(schema.researchEvalCases)
    .where(drizzle.eq(schema.researchEvalCases.publicId, evalCasePublicId));
  assert.ok(evalCase);

  const runBase = {
    publicId: randomUUID(), projectId: project.id, datasetId: dataset.id, datasetHash: dataset.manifestHash,
    status: "running" as const, phase: "candidate" as const, requestKey: `run-${marker}`,
    requestHash: hex("f"), candidateModelAlias: "candidate-family-a", judgeModelAlias: "judge-family-b",
    processingPolicyVersion: "research-eval-egress.v1", versionBundleHash: hex("1"),
    fixtureBundleHash: dataset.fixtureBundleHash, sourceCommit: dataset.sourceCommit,
    migrationHead: dataset.migrationHead, runtimeImageDigest: `sha256:${hex("2")}`,
    confirmedBy: ownerId, candidateConfirmedAt: new Date(), judgeConfirmedAt: new Date(),
    maxCandidateCalls: 2, maxJudgeCalls: 2, maxInputTokens: 10_000, maxOutputTokens: 2_000,
    maxCostMicros: 100_000, maxWallTimeMs: 60_000, createdBy: ownerId,
    leaseOwner: `budget-owner-${marker}`,
    leaseExpiresAt: new Date(Date.now() + 60_000),
    heartbeatAt: new Date(),
    startedAt: new Date()
  };
  await assert.rejects(db.insert(schema.researchEvalRuns).values({
    ...runBase, publicId: randomUUID(), requestKey: `same-family-${marker}`,
    candidateModelAlias: "same", judgeModelAlias: "same"
  }), isCheckViolation,
  "candidate 与 judge 不得使用同一 alias");
  await db.insert(schema.researchEvalRuns).values(runBase);
  const [run] = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.publicId, runBase.publicId));
  assert.ok(run);

  await assert.rejects(db.insert(schema.researchEvalRunCases).values({
    publicId: randomUUID(), projectId: project.id, datasetId: dataset.id, evalRunId: run.id,
    evalCaseId: evalCase.id, status: "passed", definitionHash: evalCase.caseHash,
    metricsComplete: false, traceVerified: false, completedAt: new Date()
  }), isCheckViolation,
  "指标未齐且 trace 未核验时数据库不得接受 passed");

  await db.insert(schema.researchEvalRunCases).values({
    publicId: randomUUID(), projectId: project.id, datasetId: dataset.id, evalRunId: run.id,
    evalCaseId: evalCase.id, definitionHash: evalCase.caseHash
  });
  const [runCase] = await db.select().from(schema.researchEvalRunCases)
    .where(drizzle.and(
      drizzle.eq(schema.researchEvalRunCases.evalRunId, run.id),
      drizzle.eq(schema.researchEvalRunCases.evalCaseId, evalCase.id)
    ));
  assert.ok(runCase);

  await assert.rejects(db.insert(schema.researchEvalModelCalls).values({
    publicId: randomUUID(), projectId: project.id, evalRunId: run.id, runCaseId: runCase.id,
    callKind: "judge_ab", callNo: 1, modelAlias: run.judgeModelAlias,
    modelVersion: "judge-v1", providerAlias: "test", promptVersion: "judge.v1",
    schemaVersion: "judge-output.v1", inputHash: hex("3")
  }), isCheckViolation,
  "Judge 调用缺失 order/rubric hash 必须 fail closed");

  await assert.rejects(db.insert(schema.researchEvalModelCalls).values({
    publicId: randomUUID(), projectId: project.id, evalRunId: run.id, runCaseId: runCase.id,
    callKind: "candidate", callNo: 3, modelAlias: run.candidateModelAlias,
    modelVersion: "candidate-v1", providerAlias: "test", promptVersion: "candidate.v1",
    schemaVersion: "candidate-output.v1", inputHash: hex("4")
  }), isCheckViolation,
  "单种调用尝试次数不得超过 2");

  const owner = run.leaseOwner!;
  const createCall = async (input: {
    callKind: "candidate" | "judge_ab" | "judge_ba";
    callNo: 1 | 2;
    inputHash: string;
  }) => {
    const result = await db.insert(schema.researchEvalModelCalls).values({
      publicId: randomUUID(), projectId: project.id, evalRunId: run.id, runCaseId: runCase.id,
      callKind: input.callKind, callNo: input.callNo, status: "running",
      modelAlias: input.callKind === "candidate" ? run.candidateModelAlias : run.judgeModelAlias,
      modelVersion: "governor-v1", providerAlias: "local-no-egress",
      promptVersion: "budget-governor.v1", schemaVersion: "budget-receipt.v1",
      inputHash: input.inputHash,
      ...(input.callKind === "candidate" ? {} : { orderHash: hex("8"), rubricHash: hex("9") }),
      startedAt: new Date()
    });
    return Number(result[0].insertId);
  };
  const reserve = (input: {
    modelCallId: number;
    requestHash: string;
    owner?: string;
    reserved: { inputTokens: number; outputTokens: number; costMicros: number };
  }) => db.transaction((tx) => governor.reserveResearchEvalBudget(tx, {
    executionMode: "zero_external",
    projectId: project.id,
    runId: run.id,
    runCaseId: runCase.id,
    owner: input.owner ?? owner,
    modelCallId: input.modelCallId,
    requestHash: input.requestHash,
    reserved: input.reserved
  }));

  const candidateOne = await createCall({ callKind: "candidate", callNo: 1, inputHash: hex("a") });
  const candidateOneHash = hex("b");
  const concurrent = await Promise.all(Array.from({ length: 20 }, () => reserve({
    modelCallId: candidateOne,
    requestHash: candidateOneHash,
    reserved: { inputTokens: 4_000, outputTokens: 500, costMicros: 40_000 }
  })));
  assert.equal(new Set(concurrent.map((item) => item.reservationId)).size, 1,
    "20 路并发必须只创建一个冻结预留");
  assert.equal(concurrent.filter((item) => !item.replayed).length, 1);
  await assert.rejects(reserve({
    modelCallId: candidateOne,
    requestHash: hex("c"),
    reserved: { inputTokens: 4_000, outputTokens: 500, costMicros: 40_000 }
  }), (error) => error instanceof governor.ResearchEvalBudgetError && error.category === "conflict",
  "同一 prepared/model-call 使用不同 requestHash 必须冲突");

  const candidateTwo = await createCall({ callKind: "candidate", callNo: 2, inputHash: hex("d") });
  const beforeExceeded = await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, run.id));
  const beforeReservationCount = await db.select({ id: schema.researchEvalBudgetReservations.id })
    .from(schema.researchEvalBudgetReservations).where(drizzle.eq(schema.researchEvalBudgetReservations.evalRunId, run.id));
  await assert.rejects(reserve({
    modelCallId: candidateTwo,
    requestHash: hex("e"),
    reserved: { inputTokens: 7_000, outputTokens: 500, costMicros: 40_000 }
  }), (error) => error instanceof governor.ResearchEvalBudgetError && error.category === "budget_exceeded",
  "outstanding 必须与 used 一起占用总预算");
  assert.equal((await db.select({ id: schema.researchEvalBudgetReservations.id })
    .from(schema.researchEvalBudgetReservations)
    .where(drizzle.eq(schema.researchEvalBudgetReservations.evalRunId, run.id))).length, beforeReservationCount.length,
  "超预算拒绝不得创建 reservation");
  assert.deepEqual((await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, run.id)))[0], beforeExceeded[0],
  "超预算拒绝不得改变 run 汇总");

  const firstReservation = concurrent[0]!;
  const actual = { inputTokens: 1_000, outputTokens: 100, costMicros: 10_000 };
  const settle = (settledActual: typeof actual) => db.transaction((tx) => governor.settleResearchEvalBudget(tx, {
    runId: run.id,
    modelCallId: candidateOne,
    reservationId: firstReservation.reservationId,
    owner,
    requestHash: candidateOneHash,
    actual: settledActual
  }));
  assert.equal((await settle(actual)).status, "settled");
  assert.equal((await settle(actual)).status, "replayed");
  await assert.rejects(settle({ ...actual, inputTokens: 999 }),
    (error) => error instanceof governor.ResearchEvalBudgetError && error.category === "conflict",
  "同一 reservation 使用不同实际用量重放必须冲突");
  const afterSettle = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, run.id)))[0]!;
  assert.equal(afterSettle.usedCandidateCalls, 1);
  assert.equal(afterSettle.usedInputTokens, actual.inputTokens);
  assert.equal(afterSettle.usedOutputTokens, actual.outputTokens);
  assert.equal(afterSettle.usedCostMicros, actual.costMicros);
  assert.equal(afterSettle.reservedCandidateCalls, 0);

  const candidateTwoHash = hex("f");
  const secondReservation = await reserve({
    modelCallId: candidateTwo,
    requestHash: candidateTwoHash,
    reserved: { inputTokens: 8_000, outputTokens: 1_900, costMicros: 90_000 }
  });
  const release = () => db.transaction((tx) => governor.releaseResearchEvalBudget(tx, {
    runId: run.id,
    modelCallId: candidateTwo,
    reservationId: secondReservation.reservationId,
    owner,
    requestHash: candidateTwoHash
  }));
  assert.equal((await release()).status, "released");
  assert.equal((await release()).status, "replayed");

  const judgeAb = await createCall({ callKind: "judge_ab", callNo: 1, inputHash: hex("1") });
  const judgeBa = await createCall({ callKind: "judge_ba", callNo: 1, inputHash: hex("2") });
  const judgeRetry = await createCall({ callKind: "judge_ab", callNo: 2, inputHash: hex("3") });
  const beforeWrongLease = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, run.id)))[0]!;
  await assert.rejects(reserve({
    modelCallId: judgeAb,
    requestHash: hex("4"),
    owner: "not-the-lease-owner",
    reserved: { inputTokens: 100, outputTokens: 100, costMicros: 1_000 }
  }), (error) => error instanceof governor.ResearchEvalBudgetError && error.category === "lease_lost");
  assert.deepEqual((await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, run.id)))[0], beforeWrongLease,
  "错误 lease 拒绝不得改变 run 汇总");

  await reserve({ modelCallId: judgeAb, requestHash: hex("4"), reserved: { inputTokens: 100, outputTokens: 100, costMicros: 1_000 } });
  await reserve({ modelCallId: judgeBa, requestHash: hex("5"), reserved: { inputTokens: 100, outputTokens: 100, costMicros: 1_000 } });
  await assert.rejects(reserve({
    modelCallId: judgeRetry,
    requestHash: hex("6"),
    reserved: { inputTokens: 100, outputTokens: 100, costMicros: 1_000 }
  }), (error) => error instanceof governor.ResearchEvalBudgetError && error.category === "budget_exceeded",
  "Judge AB/BA 两个 outstanding 已占满 call-kind 上限");

  const outsider = appRouter.createCaller({
    user: { id: outsiderId, name: "预算越权用户", role: "user" },
    authMethod: "local",
    requestId: `eval-budget-outsider-${marker}`,
    clientAddressHash: "eval-budget-outsider"
  });
  const beforeAcl = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, run.id)))[0]!;
  await assert.rejects(outsider.researchEvals.cancel({
    projectId: project.id,
    runPublicId: run.publicId,
    expectedVersion: run.version
  }));
  assert.deepEqual((await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, run.id)))[0], beforeAcl,
  "非项目成员拒绝不得释放或修改预算");

  assert.equal(await db.transaction((tx) => governor.releaseAllResearchEvalBudgetReservations(tx, {
    runId: run.id
  })), 2);
  const releasedRun = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, run.id)))[0]!;
  assert.equal(releasedRun.reservedJudgeCalls, 0);
  assert.equal(releasedRun.reservedInputTokens, 0);
  assert.equal(releasedRun.reservedOutputTokens, 0);
  assert.equal(releasedRun.reservedCostMicros, 0);
});
