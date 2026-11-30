import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const hex = (value: string) => value.repeat(64).slice(0, 64);

test("P0-00C 外发许可只发放一次，未知费用悲观结算且租约接管不重复外发", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "外发许可集成测试只能运行在隔离 MySQL");
  const [{ db, pool }, schema, drizzle, governor, dispatch, providerRegistry, store] = await Promise.all([
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/research-eval-budget-governor.ts"),
    import("../src/lib/research-eval-dispatch-guard.ts"),
    import("../src/lib/research-eval-provider-registry.ts"),
    import("../src/lib/research-eval-store.ts")
  ]);
  const marker = randomUUID();
  const previousNodeEnvironment = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  const providerCapability = providerRegistry.createResearchEvalProviderDispatchCapabilityTestAdapter();
  const ownerId = 989_451;
  let projectId = 0;
  const runPublicIds: string[] = [];

  t.after(async () => {
    if (projectId) {
      await db.delete(schema.researchEvalBudgetReservations)
        .where(drizzle.eq(schema.researchEvalBudgetReservations.projectId, projectId));
      await db.delete(schema.researchEvalJudgePairs)
        .where(drizzle.eq(schema.researchEvalJudgePairs.projectId, projectId));
      await db.delete(schema.researchEvalMetrics)
        .where(drizzle.eq(schema.researchEvalMetrics.projectId, projectId));
      await db.delete(schema.researchEvalModelCalls)
        .where(drizzle.eq(schema.researchEvalModelCalls.projectId, projectId));
      await db.delete(schema.researchEvalRunCases)
        .where(drizzle.eq(schema.researchEvalRunCases.projectId, projectId));
      await db.delete(schema.researchEvalRuns)
        .where(drizzle.eq(schema.researchEvalRuns.projectId, projectId));
      await db.delete(schema.researchEvalCases)
        .where(drizzle.eq(schema.researchEvalCases.projectId, projectId));
      await db.delete(schema.researchEvalDatasets)
        .where(drizzle.eq(schema.researchEvalDatasets.projectId, projectId));
      await db.delete(schema.projectMembers).where(drizzle.eq(schema.projectMembers.projectId, projectId));
      await db.delete(schema.researchProjects).where(drizzle.eq(schema.researchProjects.id, projectId));
    }
    if (runPublicIds.length) {
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.targetId, runPublicIds));
    }
    await db.delete(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, ownerId));
    await removeResearchTestUsers([ownerId]);
    await pool.end();
    if (previousNodeEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnvironment;
  });

  await seedResearchTestUsers([{ id: ownerId }]);
  const projectCreated = await db.insert(schema.researchProjects).values({ ownerId, title: `dispatch ${marker}` });
  projectId = Number(projectCreated[0].insertId);
  await db.insert(schema.projectMembers).values({ projectId, userId: ownerId, role: "owner" });
  const datasetCreated = await db.insert(schema.researchEvalDatasets).values({
    publicId: randomUUID(), projectId, name: "外发许可隔离夹具",
    datasetVersion: `dispatch-${marker}`, schemaVersion: "research-eval-dispatch.v1",
    maturity: "canary", status: "published", version: 1, manifestHash: hex("a"),
    manifestDocument: { externalProcessing: false, purpose: "dispatch-ledger-prerequisite" },
    fixtureBundleHash: hex("b"), caseCount: 5, sourceCommit: "c".repeat(40),
    migrationHead: "0048_messy_pete_wisdom", createdBy: ownerId,
    publishedBy: ownerId, publishedAt: new Date()
  });
  const datasetId = Number(datasetCreated[0].insertId);
  const caseIds: number[] = [];
  for (let ordinal = 0; ordinal < 5; ordinal += 1) {
    const created = await db.insert(schema.researchEvalCases).values({
      publicId: randomUUID(), projectId, datasetId, caseKey: `dispatch-${ordinal}`,
      caseVersion: "v1", taskKind: "single_turn", ordinal,
      caseHash: hex(String(ordinal + 1)), fixtureHash: hex(String(ordinal + 4)),
      definitionDocument: { externalProcessing: false, ordinal }
    });
    caseIds.push(Number(created[0].insertId));
  }

  async function createPreparedRun(ordinal: number) {
    const owner = `dispatch-owner-${randomUUID()}`;
    const runPublicId = randomUUID();
    runPublicIds.push(runPublicId);
    const runCreated = await db.insert(schema.researchEvalRuns).values({
      publicId: runPublicId, projectId, datasetId, datasetHash: hex("a"), status: "running",
      phase: "candidate", requestKey: randomUUID(), requestHash: hex(String(ordinal + 7)),
      candidateModelAlias: "candidate-external-v1", judgeModelAlias: "judge-external-v1",
      processingPolicyVersion: dispatch.RESEARCH_EVAL_EXTERNAL_DISPATCH_POLICY_VERSION,
      versionBundleHash: hex("d"), fixtureBundleHash: hex("b"), sourceCommit: "c".repeat(40),
      migrationHead: "0048_messy_pete_wisdom", runtimeImageDigest: `sha256:${hex("e")}`,
      confirmedBy: ownerId, candidateConfirmedAt: new Date(), judgeConfirmedAt: new Date(),
      maxCandidateCalls: 1, maxJudgeCalls: 2, maxInputTokens: 100,
      maxOutputTokens: 50, maxCostMicros: 1_000, maxWallTimeMs: 60_000,
      createdBy: ownerId, leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + 600_000),
      heartbeatAt: new Date(), startedAt: new Date()
    });
    const runId = Number(runCreated[0].insertId);
    const runCaseCreated = await db.insert(schema.researchEvalRunCases).values({
      publicId: randomUUID(), projectId, datasetId, evalRunId: runId,
      evalCaseId: caseIds[ordinal]!, status: "running", attempt: 1,
      definitionHash: hex(String(ordinal + 1)), startedAt: new Date()
    });
    const runCaseId = Number(runCaseCreated[0].insertId);
    const modelCallPublicId = randomUUID();
    const modelCallCreated = await db.insert(schema.researchEvalModelCalls).values({
      publicId: modelCallPublicId, projectId, evalRunId: runId, runCaseId,
      callKind: "candidate", callNo: 1, status: "running", modelAlias: "candidate-external-v1",
      modelVersion: "candidate-2026-08", providerAlias: "provider-canary-no-network",
      promptVersion: "dispatch-canary.v1", schemaVersion: "dispatch-receipt.v1",
      inputHash: hex(String(ordinal + 1)), startedAt: new Date()
    });
    const modelCallId = Number(modelCallCreated[0].insertId);
    const reservationRequestHash = dispatch.researchEvalExternalDispatchReservationRequestHash({
      modelCallPublicId,
      providerAlias: "provider-canary-no-network",
      modelVersion: "candidate-2026-08",
      inputHash: hex(String(ordinal + 1))
    });
    const reservation = await db.transaction((tx) => governor.reserveResearchEvalBudget(tx, {
      executionMode: "external_guarded",
      projectId, runId, runCaseId, modelCallId, owner, requestHash: reservationRequestHash,
      reserved: { inputTokens: 100, outputTokens: 50, costMicros: 1_000 }
    }));
    return {
      projectId, runId, runCaseId, modelCallId, owner,
      reservationId: reservation.reservationId, reservationRequestHash, runPublicId
    };
  }

  const unknownRun = await createPreparedRun(0);
  const armInput = {
    executionMode: "external_guarded" as const,
    providerCapability,
    ...unknownRun
  };
  await assert.rejects(dispatch.armResearchEvalExternalDispatch({
    ...armInput,
    reservationRequestHash: hex("0")
  }), (error) => error instanceof dispatch.ResearchEvalDispatchError && error.category === "conflict",
  "没有提交到受控外发策略的预算不得换取外发许可");
  const concurrentArm = await Promise.all(Array.from({ length: 20 }, () =>
    dispatch.armResearchEvalExternalDispatch(armInput)));
  assert.equal(concurrentArm.filter((result) => result.mayDispatch).length, 1,
    "20路并发只能领取一次可外发许可");
  assert.equal(concurrentArm.filter((result) => result.status === "already_armed").length, 19);
  const permit = concurrentArm.find((result) => result.mayDispatch);
  assert.ok(permit?.mayDispatch);
  assert.match(permit.dispatchNonce, /^[0-9a-f-]{36}$/);
  assert.match(permit.providerRequestKey, /^[0-9a-f]{64}$/);
  await assert.rejects(dispatch.armResearchEvalExternalDispatch({ ...armInput, owner: "other-worker" }),
    (error) => error instanceof dispatch.ResearchEvalDispatchError && error.category === "lease_lost");

  const unknownResults = await Promise.all(Array.from({ length: 20 }, () =>
    dispatch.markResearchEvalExternalDispatchUnknown({
      ...unknownRun,
      dispatchNonce: permit.dispatchNonce,
      providerRequestKey: permit.providerRequestKey
    })));
  assert.equal(unknownResults.filter((result) => result === "unknown").length, 1);
  assert.equal(unknownResults.filter((result) => result === "replayed").length, 19);
  const pessimisticCall = (await db.select().from(schema.researchEvalModelCalls)
    .where(drizzle.eq(schema.researchEvalModelCalls.id, unknownRun.modelCallId)))[0]!;
  const pessimisticReservation = (await db.select().from(schema.researchEvalBudgetReservations)
    .where(drizzle.eq(schema.researchEvalBudgetReservations.id, unknownRun.reservationId)))[0]!;
  const pessimisticRun = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, unknownRun.runId)))[0]!;
  assert.equal(pessimisticCall.dispatchState, "unknown");
  assert.equal(pessimisticCall.usageSource, "pessimistic");
  assert.equal(pessimisticCall.costMicros, 1_000);
  assert.equal(pessimisticReservation.actualCostMicros, 1_000);
  assert.equal(pessimisticRun.reservedCandidateCalls, 0);
  assert.equal(pessimisticRun.usedCandidateCalls, 1);
  assert.equal(pessimisticRun.usedCostMicros, 1_000);

  const reconciliationHash = hex("f");
  await assert.rejects(dispatch.reconcileResearchEvalExternalDispatch({
    projectId, runId: unknownRun.runId, modelCallId: unknownRun.modelCallId,
    reservationId: unknownRun.reservationId, dispatchNonce: permit.dispatchNonce,
    providerRequestKey: permit.providerRequestKey, reconciliationHash,
    actual: { inputTokens: 12, outputTokens: 3, costMicros: 120 }, actorId: ownerId
  }), (error) => error instanceof dispatch.ResearchEvalDispatchError && error.category === "conflict",
  "普通项目 owner 不能冒充管理员确认外发账单");
  await db.update(schema.users).set({ role: "admin" }).where(drizzle.eq(schema.users.id, ownerId));
  const reconciled = await dispatch.reconcileResearchEvalExternalDispatch({
    projectId, runId: unknownRun.runId, modelCallId: unknownRun.modelCallId,
    reservationId: unknownRun.reservationId, dispatchNonce: permit.dispatchNonce,
    providerRequestKey: permit.providerRequestKey, reconciliationHash,
    actual: { inputTokens: 12, outputTokens: 3, costMicros: 120 }, actorId: ownerId
  });
  assert.equal(reconciled, "reconciled");
  assert.equal(await dispatch.reconcileResearchEvalExternalDispatch({
    projectId, runId: unknownRun.runId, modelCallId: unknownRun.modelCallId,
    reservationId: unknownRun.reservationId, dispatchNonce: permit.dispatchNonce,
    providerRequestKey: permit.providerRequestKey, reconciliationHash,
    actual: { inputTokens: 12, outputTokens: 3, costMicros: 120 }, actorId: ownerId
  }), "replayed");
  const afterReconcile = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, unknownRun.runId)))[0]!;
  assert.equal(afterReconcile.usedCandidateCalls, 1, "对账不能抹掉已经发生的外发尝试");
  assert.equal(afterReconcile.usedCostMicros, 120);
  await assert.rejects(dispatch.reconcileResearchEvalExternalDispatch({
    projectId, runId: unknownRun.runId, modelCallId: unknownRun.modelCallId,
    reservationId: unknownRun.reservationId, dispatchNonce: permit.dispatchNonce,
    providerRequestKey: permit.providerRequestKey, reconciliationHash: hex("9"),
    actual: { inputTokens: 12, outputTokens: 3, costMicros: 120 }, actorId: ownerId
  }), (error) => error instanceof dispatch.ResearchEvalDispatchError && error.category === "conflict");

  const successRun = await createPreparedRun(1);
  const successPermit = await dispatch.armResearchEvalExternalDispatch({
    executionMode: "external_guarded", providerCapability, ...successRun
  });
  assert.ok(successPermit.mayDispatch);
  assert.equal(await dispatch.settleResearchEvalExternalDispatch({
    ...successRun,
    dispatchNonce: successPermit.dispatchNonce,
    providerRequestKey: successPermit.providerRequestKey,
    receiptHash: hex("7"), outputHash: hex("8"),
    actual: { inputTokens: 20, outputTokens: 5, costMicros: 200 }
  }), "settled");
  const settledCall = (await db.select().from(schema.researchEvalModelCalls)
    .where(drizzle.eq(schema.researchEvalModelCalls.id, successRun.modelCallId)))[0]!;
  assert.equal(settledCall.dispatchState, "settled");
  assert.equal(settledCall.usageSource, "measured");
  assert.equal(settledCall.status, "succeeded");

  const takeoverRun = await createPreparedRun(2);
  const takeoverPermit = await dispatch.armResearchEvalExternalDispatch({
    executionMode: "external_guarded", providerCapability, ...takeoverRun
  });
  assert.ok(takeoverPermit.mayDispatch);
  await db.update(schema.researchEvalRuns).set({ leaseExpiresAt: new Date(Date.now() - 2_000) })
    .where(drizzle.eq(schema.researchEvalRuns.id, takeoverRun.runId));
  const claimed = await store.claimResearchEvalRun(`takeover-${marker}`, 60_000);
  assert.equal(claimed, null, "租约接管不得重新取得已发放的外发许可");
  const afterTakeover = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, takeoverRun.runId)))[0]!;
  const takeoverCall = (await db.select().from(schema.researchEvalModelCalls)
    .where(drizzle.eq(schema.researchEvalModelCalls.id, takeoverRun.modelCallId)))[0]!;
  assert.equal(afterTakeover.status, "failed");
  assert.equal(afterTakeover.errorCategory, "dispatch_unknown");
  assert.equal(afterTakeover.usedCostMicros, 1_000);
  assert.equal(takeoverCall.dispatchState, "unknown");

  const failedRun = await createPreparedRun(3);
  const failedPermit = await dispatch.armResearchEvalExternalDispatch({
    executionMode: "external_guarded", providerCapability, ...failedRun
  });
  assert.ok(failedPermit.mayDispatch);
  assert.equal(await store.failResearchEvalRun({
    runId: failedRun.runId, owner: failedRun.owner, category: "provider_timeout"
  }), true);
  const afterFailure = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, failedRun.runId)))[0]!;
  const failedCall = (await db.select().from(schema.researchEvalModelCalls)
    .where(drizzle.eq(schema.researchEvalModelCalls.id, failedRun.modelCallId)))[0]!;
  assert.equal(afterFailure.status, "failed");
  assert.equal(afterFailure.reservedCandidateCalls, 0);
  assert.equal(afterFailure.usedCandidateCalls, 1);
  assert.equal(afterFailure.usedCostMicros, 1_000,
    "已经发放许可的超时调用不得按未发生释放预算");
  assert.equal(failedCall.dispatchState, "unknown");

  const cancelledRun = await createPreparedRun(4);
  const cancelledPermit = await dispatch.armResearchEvalExternalDispatch({
    executionMode: "external_guarded", providerCapability, ...cancelledRun
  });
  assert.ok(cancelledPermit.mayDispatch);
  const cancelled = await store.cancelResearchEvalRun({
    projectId,
    runPublicId: cancelledRun.runPublicId,
    expectedVersion: 1,
    actorId: ownerId,
    audit: {
      actor: { id: ownerId, name: "评测外发测试用户", role: "user" },
      action: "research_eval.cancel",
      targetType: "research_eval_run",
      targetId: cancelledRun.runPublicId,
      before: { version: 1 },
      after: { status: "cancelled" }
    }
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.reservedCandidateCalls, 0);
  assert.equal(cancelled.usedCandidateCalls, 1);
  assert.equal(cancelled.usedCostMicros, 1_000);
  const cancelledCall = (await db.select().from(schema.researchEvalModelCalls)
    .where(drizzle.eq(schema.researchEvalModelCalls.id, cancelledRun.modelCallId)))[0]!;
  assert.equal(cancelledCall.dispatchState, "unknown");
  assert.equal(cancelledCall.status, "failed",
    "取消运行不能把已经可能外发的调用覆盖成普通 cancelled");

  await assert.rejects(store.loadResearchEvalReport(projectId, unknownRun.runPublicId), (error) => {
    assert.ok(error instanceof store.ResearchEvalStoreError);
    assert.equal(error.category, "conflict", "运行中的评测不得生成正式报告");
    const publicText = String(error.message);
    assert.equal(publicText.includes(permit.dispatchNonce), false);
    assert.equal(publicText.includes(permit.providerRequestKey), false);
    assert.equal(publicText.includes(reconciliationHash), false);
    return true;
  });
});
