import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;
const hex = (value: string) => value.repeat(64).slice(0, 64);

test("S2 governor 对不同调用的 reserve/settle/release 竞态保持五维预算原子", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "预算 governor 只能运行在隔离 MySQL");
  const [{ db, pool }, schema, drizzle, governor] = await Promise.all([
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm"),
    import("../src/lib/research-eval-budget-governor.ts")
  ]);
  const marker = randomUUID();
  const ownerId = 989_401;
  let projectId = 0;
  t.after(async () => {
    if (projectId) {
      await db.delete(schema.researchEvalBudgetReservations).where(drizzle.eq(schema.researchEvalBudgetReservations.projectId, projectId));
      await db.delete(schema.researchEvalModelCalls).where(drizzle.eq(schema.researchEvalModelCalls.projectId, projectId));
      await db.delete(schema.researchEvalRunCases).where(drizzle.eq(schema.researchEvalRunCases.projectId, projectId));
      await db.delete(schema.researchEvalRuns).where(drizzle.eq(schema.researchEvalRuns.projectId, projectId));
      await db.delete(schema.researchEvalCases).where(drizzle.eq(schema.researchEvalCases.projectId, projectId));
      await db.delete(schema.researchEvalDatasets).where(drizzle.eq(schema.researchEvalDatasets.projectId, projectId));
      await db.delete(schema.projectMembers).where(drizzle.eq(schema.projectMembers.projectId, projectId));
      await db.delete(schema.researchProjects).where(drizzle.eq(schema.researchProjects.id, projectId));
    }
    await removeResearchTestUsers([ownerId]);
    await pool.end();
  });

  await seedResearchTestUsers([{ id: ownerId }]);
  const projectCreated = await db.insert(schema.researchProjects).values({ ownerId, title: `S2 governor ${marker}` });
  projectId = Number(projectCreated[0].insertId);
  await db.insert(schema.projectMembers).values({ projectId, userId: ownerId, role: "owner" });
  const datasetCreated = await db.insert(schema.researchEvalDatasets).values({
    publicId: randomUUID(), projectId, name: "S2 zero-external governor fixture",
    datasetVersion: `s2-${marker}`, schemaVersion: "research-eval-budget-s2.v1",
    maturity: "canary", status: "draft", version: 1, manifestHash: hex("a"),
    manifestDocument: { externalProcessing: false, purpose: "budget-ledger-only" },
    fixtureBundleHash: hex("b"), caseCount: 24, sourceCommit: "c".repeat(40),
    migrationHead: "0045_research_eval_budget_governor", createdBy: ownerId
  });
  const datasetId = Number(datasetCreated[0].insertId);
  const caseIds: number[] = [];
  for (let ordinal = 0; ordinal < 24; ordinal += 1) {
    const created = await db.insert(schema.researchEvalCases).values({
      publicId: randomUUID(), projectId, datasetId, caseKey: `s2-budget-${ordinal}`,
      caseVersion: "v1", taskKind: "single_turn", ordinal,
      caseHash: hex((ordinal % 10).toString()), fixtureHash: hex(((ordinal + 1) % 10).toString()),
      definitionDocument: { externalProcessing: false, ordinal }
    });
    caseIds.push(Number(created[0].insertId));
  }

  async function createRun(callCount: number, maxCandidateCalls = callCount) {
    const owner = `s2-owner-${randomUUID()}`;
    const created = await db.insert(schema.researchEvalRuns).values({
      publicId: randomUUID(), projectId, datasetId, datasetHash: hex("a"), status: "running",
      phase: "candidate", requestKey: randomUUID(), requestHash: hex("d"),
      candidateModelAlias: "s2-candidate-ledger", judgeModelAlias: "s2-judge-ledger",
      processingPolicyVersion: "s2-zero-external-budget.v1", versionBundleHash: hex("e"),
      fixtureBundleHash: hex("b"), sourceCommit: "c".repeat(40),
      migrationHead: "0045_research_eval_budget_governor", runtimeImageDigest: `sha256:${hex("f")}`,
      confirmedBy: ownerId, candidateConfirmedAt: new Date(), judgeConfirmedAt: new Date(),
      maxCandidateCalls, maxJudgeCalls: 2, maxInputTokens: maxCandidateCalls * 10,
      maxOutputTokens: maxCandidateCalls * 5, maxCostMicros: maxCandidateCalls * 100,
      maxWallTimeMs: 60_000, createdBy: ownerId, leaseOwner: owner,
      leaseExpiresAt: new Date(Date.now() + 600_000), heartbeatAt: new Date(), startedAt: new Date()
    });
    const runId = Number(created[0].insertId);
    const calls: Array<{ runCaseId: number; modelCallId: number; requestHash: string }> = [];
    for (let index = 0; index < callCount; index += 1) {
      const runCaseCreated = await db.insert(schema.researchEvalRunCases).values({
        publicId: randomUUID(), projectId, datasetId, evalRunId: runId,
        evalCaseId: caseIds[index]!, status: "running", attempt: 1,
        definitionHash: hex((index % 10).toString()), startedAt: new Date()
      });
      const runCaseId = Number(runCaseCreated[0].insertId);
      const callCreated = await db.insert(schema.researchEvalModelCalls).values({
        publicId: randomUUID(), projectId, evalRunId: runId, runCaseId,
        callKind: "candidate", callNo: 1, status: "running", modelAlias: "s2-candidate-ledger",
        modelVersion: "s2-v1", providerAlias: "local-no-egress", promptVersion: "s2-budget.v1",
        schemaVersion: "s2-budget-receipt.v1", inputHash: hex(((index + 2) % 10).toString()), startedAt: new Date()
      });
      calls.push({ runCaseId, modelCallId: Number(callCreated[0].insertId), requestHash: hex(((index + 3) % 10).toString()) });
    }
    return { runId, owner, calls };
  }

  const capacityRun = await createRun(24, 20);
  const distinctCalls = capacityRun.calls;
  const reserveResults = await Promise.allSettled(distinctCalls.map((call) => db.transaction((tx) =>
    governor.reserveResearchEvalBudget(tx, {
      executionMode: "zero_external",
      projectId, runId: capacityRun.runId, runCaseId: call.runCaseId, modelCallId: call.modelCallId,
      owner: capacityRun.owner, requestHash: call.requestHash,
      reserved: { inputTokens: 10, outputTokens: 5, costMicros: 100 }
    }))));
  const reserved = reserveResults.flatMap((result, index) => result.status === "fulfilled"
    ? [{ call: distinctCalls[index]!, reservation: result.value }] : []);
  assert.equal(reserved.length, 20, "24 个不同调用争抢20份余额时必须恰好20个成功");
  assert.equal(reserveResults.filter((result) => result.status === "rejected"
    && result.reason instanceof governor.ResearchEvalBudgetError
    && result.reason.category === "budget_exceeded").length, 4);
  const afterReserve = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, capacityRun.runId)))[0]!;
  assert.equal(afterReserve.reservedCandidateCalls, 20);
  assert.equal(afterReserve.reservedInputTokens, 200);

  const settleResults = await Promise.all(reserved.map(({ call, reservation }) => db.transaction((tx) =>
    governor.settleResearchEvalBudget(tx, {
      runId: capacityRun.runId, modelCallId: call.modelCallId, reservationId: reservation.reservationId,
      owner: capacityRun.owner, requestHash: call.requestHash,
      actual: { inputTokens: 1, outputTokens: 1, costMicros: 10 }
    }))));
  assert.equal(settleResults.length, 20);
  const afterSettle = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, capacityRun.runId)))[0]!;
  assert.equal(afterSettle.usedCandidateCalls, 20);
  assert.equal(afterSettle.reservedCandidateCalls, 0);
  assert.equal(afterSettle.reservedInputTokens, 0);
  assert.equal(afterSettle.reservedOutputTokens, 0);
  assert.equal(afterSettle.reservedCostMicros, 0);

  const releaseRun = await createRun(20);
  const releaseReservations = await Promise.all(releaseRun.calls.map((call) => db.transaction((tx) =>
    governor.reserveResearchEvalBudget(tx, {
      executionMode: "zero_external",
      projectId, runId: releaseRun.runId, runCaseId: call.runCaseId, modelCallId: call.modelCallId,
      owner: releaseRun.owner, requestHash: call.requestHash,
      reserved: { inputTokens: 10, outputTokens: 5, costMicros: 100 }
    }))));
  await Promise.all(releaseRun.calls.map((call, index) => db.transaction((tx) =>
    governor.releaseResearchEvalBudget(tx, {
      runId: releaseRun.runId, modelCallId: call.modelCallId,
      reservationId: releaseReservations[index]!.reservationId, owner: releaseRun.owner,
      requestHash: call.requestHash
    }))));
  const afterRelease = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, releaseRun.runId)))[0]!;
  assert.equal(afterRelease.usedCandidateCalls, 0);
  assert.equal(afterRelease.reservedCandidateCalls, 0);
  assert.equal(afterRelease.reservedInputTokens, 0);
  assert.equal(afterRelease.reservedOutputTokens, 0);
  assert.equal(afterRelease.reservedCostMicros, 0);

  const raceRun = await createRun(1);
  const raceCall = raceRun.calls[0]!;
  await assert.rejects(db.transaction((tx) => governor.reserveResearchEvalBudget(tx, {
    executionMode: "external" as never,
    projectId, runId: raceRun.runId, runCaseId: raceCall.runCaseId, modelCallId: raceCall.modelCallId,
    owner: raceRun.owner, requestHash: raceCall.requestHash,
    reserved: { inputTokens: 10, outputTokens: 5, costMicros: 100 }
  })), (error) => error instanceof governor.ResearchEvalBudgetError && error.category === "conflict",
  "任何非零外发模式必须在创建预算明细前 fail closed");
  assert.equal((await db.select({ id: schema.researchEvalBudgetReservations.id })
    .from(schema.researchEvalBudgetReservations)
    .where(drizzle.eq(schema.researchEvalBudgetReservations.evalRunId, raceRun.runId))).length, 0);
  const raceReservation = await db.transaction((tx) => governor.reserveResearchEvalBudget(tx, {
    executionMode: "zero_external",
    projectId, runId: raceRun.runId, runCaseId: raceCall.runCaseId, modelCallId: raceCall.modelCallId,
    owner: raceRun.owner, requestHash: raceCall.requestHash,
    reserved: { inputTokens: 10, outputTokens: 5, costMicros: 100 }
  }));
  const race = await Promise.allSettled([
    db.transaction((tx) => governor.settleResearchEvalBudget(tx, {
      runId: raceRun.runId, modelCallId: raceCall.modelCallId, reservationId: raceReservation.reservationId,
      owner: raceRun.owner, requestHash: raceCall.requestHash,
      actual: { inputTokens: 1, outputTokens: 1, costMicros: 10 }
    })),
    db.transaction((tx) => governor.releaseResearchEvalBudget(tx, {
      runId: raceRun.runId, modelCallId: raceCall.modelCallId, reservationId: raceReservation.reservationId,
      owner: raceRun.owner, requestHash: raceCall.requestHash
    }))
  ]);
  assert.equal(race.filter((result) => result.status === "fulfilled").length, 1,
    "settle/release 竞争只能有一个状态转换成功");
  const afterRace = (await db.select().from(schema.researchEvalRuns)
    .where(drizzle.eq(schema.researchEvalRuns.id, raceRun.runId)))[0]!;
  assert.equal(afterRace.reservedCandidateCalls, 0);
  assert.equal(afterRace.reservedInputTokens, 0);
  assert.equal(afterRace.reservedOutputTokens, 0);
  assert.equal(afterRace.reservedCostMicros, 0);

  await db.update(schema.researchEvalRuns).set({
    status: "failed", leaseOwner: null, leaseExpiresAt: null, completedAt: new Date()
  }).where(drizzle.eq(schema.researchEvalRuns.id, releaseRun.runId));
  await assert.rejects(db.update(schema.researchEvalRuns).set({ reservedCandidateCalls: 1 })
    .where(drizzle.eq(schema.researchEvalRuns.id, releaseRun.runId)),
  "终态 run 的 outstanding counter 必须由数据库拒绝");
});
