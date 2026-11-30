import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  auditLogs,
  researchEvalBudgetReservations,
  researchEvalModelCalls,
  researchEvalRuns,
  users
} from "../db/schema.js";
import { canonicalResearchEvalHash } from "./research-eval-contract.js";
import { settleResearchEvalBudget } from "./research-eval-budget-governor.js";
import {
  assertResearchEvalProviderDispatchCapability,
  type ResearchEvalProviderDispatchCapability
} from "./research-eval-provider-registry.js";

export const RESEARCH_EVAL_EXTERNAL_DISPATCH_POLICY_VERSION = "research-eval-external-dispatch.v1";

type EvalTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type EvalRunRow = typeof researchEvalRuns.$inferSelect;
type UsageDimensions = { inputTokens: number; outputTokens: number; costMicros: number };

export class ResearchEvalDispatchError extends Error {
  constructor(
    public readonly category: "conflict" | "lease_lost" | "reconcile_required" | "budget_exceeded",
    message: string
  ) {
    super(message);
    this.name = "ResearchEvalDispatchError";
  }
}

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function assertHash(value: string, label: string): void {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new ResearchEvalDispatchError("conflict", `${label}哈希无效`);
  }
}

function assertUsage(value: UsageDimensions): void {
  if (![value.inputTokens, value.outputTokens, value.costMicros]
    .every((item) => Number.isSafeInteger(item) && item >= 0)) {
    throw new ResearchEvalDispatchError("conflict", "评测外发实际用量必须是非负整数");
  }
}

type ExternalDispatchIdentity = {
  modelCallPublicId: string;
  providerAlias: string;
  modelVersion: string;
  inputHash: string;
};

export function researchEvalExternalDispatchReservationRequestHash(input: ExternalDispatchIdentity): string {
  return canonicalResearchEvalHash({
    policyVersion: RESEARCH_EVAL_EXTERNAL_DISPATCH_POLICY_VERSION,
    purpose: "external_budget_reservation",
    ...input
  });
}

function providerRequestKey(input: ExternalDispatchIdentity): string {
  return canonicalResearchEvalHash({
    policyVersion: RESEARCH_EVAL_EXTERNAL_DISPATCH_POLICY_VERSION,
    purpose: "provider_idempotency_key",
    modelCallPublicId: input.modelCallPublicId,
    providerAlias: input.providerAlias,
    modelVersion: input.modelVersion,
    inputHash: input.inputHash
  });
}

async function lockActiveDispatchLedger(tx: EvalTransaction, input: {
  projectId: number;
  runId: number;
  runCaseId: number;
  modelCallId: number;
  reservationId: number;
  owner: string;
  reservationRequestHash: string;
}) {
  const [run] = await tx.select().from(researchEvalRuns)
    .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
  const now = new Date();
  if (!run || run.projectId !== input.projectId || run.status !== "running"
    || run.leaseOwner !== input.owner || !run.leaseExpiresAt || run.leaseExpiresAt <= now) {
    throw new ResearchEvalDispatchError("lease_lost", "评测外发租约已失效");
  }
  const [reservation] = await tx.select().from(researchEvalBudgetReservations).where(and(
    eq(researchEvalBudgetReservations.id, input.reservationId),
    eq(researchEvalBudgetReservations.projectId, input.projectId),
    eq(researchEvalBudgetReservations.evalRunId, input.runId),
    eq(researchEvalBudgetReservations.runCaseId, input.runCaseId),
    eq(researchEvalBudgetReservations.modelCallId, input.modelCallId)
  )).for("update").limit(1);
  const [modelCall] = await tx.select().from(researchEvalModelCalls).where(and(
    eq(researchEvalModelCalls.id, input.modelCallId),
    eq(researchEvalModelCalls.projectId, input.projectId),
    eq(researchEvalModelCalls.evalRunId, input.runId),
    eq(researchEvalModelCalls.runCaseId, input.runCaseId)
  )).for("update").limit(1);
  if (!reservation || !modelCall || reservation.requestHash !== input.reservationRequestHash) {
    throw new ResearchEvalDispatchError("conflict", "评测外发与预算冻结血缘不一致");
  }
  return { run, reservation, modelCall };
}

export type ResearchEvalExternalDispatchPermit = {
  status: "permit";
  mayDispatch: true;
  dispatchNonce: string;
  providerRequestKey: string;
} | {
  status: "already_armed";
  mayDispatch: false;
  dispatchNonce: null;
  providerRequestKey: null;
};

/**
 * Mints exactly one persistent dispatch permit. A replay never returns the
 * nonce/key again, so a second worker cannot interpret an expired lease as
 * permission to send another provider request.
 */
export async function armResearchEvalExternalDispatch(input: {
  executionMode: "external_guarded";
  providerCapability: ResearchEvalProviderDispatchCapability;
  projectId: number;
  runId: number;
  runCaseId: number;
  modelCallId: number;
  reservationId: number;
  owner: string;
  reservationRequestHash: string;
}): Promise<ResearchEvalExternalDispatchPermit> {
  if (input.executionMode !== "external_guarded") {
    throw new ResearchEvalDispatchError("conflict", "评测外发必须使用受控 provider 模式");
  }
  return db.transaction(async (tx) => {
    const { reservation, modelCall } = await lockActiveDispatchLedger(tx, input);
    try {
      assertResearchEvalProviderDispatchCapability(input.providerCapability, {
        providerAlias: modelCall.providerAlias,
        modelVersion: modelCall.modelVersion
      });
    } catch {
      throw new ResearchEvalDispatchError("conflict", "评测外发必须使用服务端签发的 provider 幂等能力");
    }
    if (reservation.status !== "reserved") {
      throw new ResearchEvalDispatchError("conflict", "评测外发前预算必须保持冻结");
    }
    const requestKey = providerRequestKey({
      modelCallPublicId: modelCall.publicId,
      providerAlias: modelCall.providerAlias,
      modelVersion: modelCall.modelVersion,
      inputHash: modelCall.inputHash
    });
    const expectedReservationRequestHash = researchEvalExternalDispatchReservationRequestHash({
      modelCallPublicId: modelCall.publicId,
      providerAlias: modelCall.providerAlias,
      modelVersion: modelCall.modelVersion,
      inputHash: modelCall.inputHash
    });
    if (input.reservationRequestHash !== expectedReservationRequestHash) {
      throw new ResearchEvalDispatchError("conflict", "评测外发预算没有提交到受控外发策略");
    }
    if (modelCall.dispatchState === "armed") {
      if (modelCall.dispatchOwner === input.owner && modelCall.providerRequestKey === requestKey) {
        return { status: "already_armed", mayDispatch: false, dispatchNonce: null, providerRequestKey: null };
      }
      throw new ResearchEvalDispatchError("reconcile_required", "已有外发许可，必须先完成对账");
    }
    if (modelCall.dispatchState !== "none" || modelCall.status !== "running") {
      throw new ResearchEvalDispatchError("conflict", "评测模型调用不能再次取得外发许可");
    }
    const dispatchNonce = randomUUID();
    const startedAt = new Date();
    const updated = await tx.update(researchEvalModelCalls).set({
      dispatchState: "armed",
      dispatchNonce,
      providerRequestKey: requestKey,
      dispatchOwner: input.owner,
      dispatchStartedAt: startedAt
    }).where(and(
      eq(researchEvalModelCalls.id, modelCall.id),
      eq(researchEvalModelCalls.status, "running"),
      eq(researchEvalModelCalls.dispatchState, "none")
    ));
    if (affectedRows(updated) !== 1) {
      throw new ResearchEvalDispatchError("conflict", "评测外发许可已被并发领取");
    }
    return { status: "permit", mayDispatch: true, dispatchNonce, providerRequestKey: requestKey };
  });
}

function assertPermit(modelCall: typeof researchEvalModelCalls.$inferSelect, input: {
  owner: string;
  dispatchNonce: string;
  providerRequestKey: string;
}) {
  if (modelCall.dispatchOwner !== input.owner || modelCall.dispatchNonce !== input.dispatchNonce
    || modelCall.providerRequestKey !== input.providerRequestKey) {
    throw new ResearchEvalDispatchError("conflict", "评测外发许可与冻结 nonce 不一致");
  }
}

export async function settleResearchEvalExternalDispatch(input: {
  projectId: number;
  runId: number;
  runCaseId: number;
  modelCallId: number;
  reservationId: number;
  owner: string;
  reservationRequestHash: string;
  dispatchNonce: string;
  providerRequestKey: string;
  receiptHash: string;
  outputHash: string;
  positionDecision?: "first" | "second" | "tie" | "uncertain" | null;
  actual: UsageDimensions;
}): Promise<"settled" | "replayed"> {
  assertHash(input.receiptHash, "评测外发回执");
  assertHash(input.outputHash, "评测外发输出");
  assertUsage(input.actual);
  return db.transaction(async (tx) => {
    const { modelCall } = await lockActiveDispatchLedger(tx, input);
    assertPermit(modelCall, input);
    if (modelCall.dispatchState === "settled") {
      if (modelCall.receiptHash === input.receiptHash && modelCall.outputHash === input.outputHash
        && modelCall.inputTokens === input.actual.inputTokens
        && modelCall.outputTokens === input.actual.outputTokens
        && modelCall.costMicros === input.actual.costMicros) return "replayed";
      throw new ResearchEvalDispatchError("conflict", "评测外发已经按不同回执结算");
    }
    if (modelCall.dispatchState !== "armed" || modelCall.status !== "running") {
      throw new ResearchEvalDispatchError("conflict", "评测外发不是可结算状态");
    }
    const positionDecision = input.positionDecision ?? null;
    if ((modelCall.callKind === "candidate" && positionDecision !== null)
      || (modelCall.callKind !== "candidate" && positionDecision === null)) {
      throw new ResearchEvalDispatchError("conflict", "评测外发位置判决与调用类型不一致");
    }
    await settleResearchEvalBudget(tx, {
      runId: input.runId,
      modelCallId: input.modelCallId,
      reservationId: input.reservationId,
      owner: input.owner,
      requestHash: input.reservationRequestHash,
      actual: input.actual
    });
    const completedAt = new Date();
    const updated = await tx.update(researchEvalModelCalls).set({
      status: "succeeded",
      receiptHash: input.receiptHash,
      outputHash: input.outputHash,
      positionDecision,
      inputTokens: input.actual.inputTokens,
      outputTokens: input.actual.outputTokens,
      costMicros: input.actual.costMicros,
      completedAt,
      dispatchState: "settled",
      usageSource: "measured"
    }).where(and(
      eq(researchEvalModelCalls.id, modelCall.id),
      eq(researchEvalModelCalls.status, "running"),
      eq(researchEvalModelCalls.dispatchState, "armed")
    ));
    if (affectedRows(updated) !== 1) {
      throw new ResearchEvalDispatchError("conflict", "评测外发已被并发结算");
    }
    return "settled";
  });
}

export async function markResearchEvalExternalDispatchUnknown(input: {
  projectId: number;
  runId: number;
  runCaseId: number;
  modelCallId: number;
  reservationId: number;
  owner: string;
  reservationRequestHash: string;
  dispatchNonce: string;
  providerRequestKey: string;
}): Promise<"unknown" | "replayed"> {
  return db.transaction(async (tx) => {
    const { reservation, modelCall } = await lockActiveDispatchLedger(tx, input);
    assertPermit(modelCall, input);
    if (modelCall.dispatchState === "unknown" && reservation.status === "settled") return "replayed";
    if (modelCall.dispatchState !== "armed" || modelCall.status !== "running"
      || reservation.status !== "reserved") {
      throw new ResearchEvalDispatchError("conflict", "评测外发不能标记为未知");
    }
    const pessimistic = {
      inputTokens: reservation.reservedInputTokens,
      outputTokens: reservation.reservedOutputTokens,
      costMicros: reservation.reservedCostMicros
    };
    await settleResearchEvalBudget(tx, {
      runId: input.runId,
      modelCallId: input.modelCallId,
      reservationId: input.reservationId,
      owner: input.owner,
      requestHash: input.reservationRequestHash,
      actual: pessimistic
    });
    const completedAt = new Date();
    const updated = await tx.update(researchEvalModelCalls).set({
      status: "failed",
      errorCategory: "dispatch_unknown",
      inputTokens: pessimistic.inputTokens,
      outputTokens: pessimistic.outputTokens,
      costMicros: pessimistic.costMicros,
      completedAt,
      dispatchState: "unknown",
      usageSource: "pessimistic"
    }).where(and(
      eq(researchEvalModelCalls.id, modelCall.id),
      eq(researchEvalModelCalls.status, "running"),
      eq(researchEvalModelCalls.dispatchState, "armed")
    ));
    if (affectedRows(updated) !== 1) throw new ResearchEvalDispatchError("conflict", "评测外发未知态已被并发收口");
    return "unknown";
  });
}

/**
 * Reconciles a pessimistically charged unknown dispatch. It may only reduce
 * usage; the call remains failed because no provider response body is trusted
 * or reconstructed during accounting reconciliation.
 */
export async function reconcileResearchEvalExternalDispatch(input: {
  projectId: number;
  runId: number;
  modelCallId: number;
  reservationId: number;
  dispatchNonce: string;
  providerRequestKey: string;
  reconciliationHash: string;
  actual: UsageDimensions;
  actorId: number;
}): Promise<"reconciled" | "replayed"> {
  assertHash(input.reconciliationHash, "评测外发对账");
  assertUsage(input.actual);
  return db.transaction(async (tx) => {
    const [actor] = await tx.select({ id: users.id, role: users.role }).from(users)
      .where(eq(users.id, input.actorId)).for("update").limit(1);
    if (!actor || actor.role !== "admin") {
      throw new ResearchEvalDispatchError("conflict", "只有当前管理员可以确认评测外发账单");
    }
    const [run] = await tx.select().from(researchEvalRuns).where(and(
      eq(researchEvalRuns.id, input.runId),
      eq(researchEvalRuns.projectId, input.projectId)
    )).for("update").limit(1);
    const [reservation] = await tx.select().from(researchEvalBudgetReservations).where(and(
      eq(researchEvalBudgetReservations.id, input.reservationId),
      eq(researchEvalBudgetReservations.evalRunId, input.runId),
      eq(researchEvalBudgetReservations.modelCallId, input.modelCallId)
    )).for("update").limit(1);
    const [modelCall] = await tx.select().from(researchEvalModelCalls).where(and(
      eq(researchEvalModelCalls.id, input.modelCallId),
      eq(researchEvalModelCalls.projectId, input.projectId),
      eq(researchEvalModelCalls.evalRunId, input.runId)
    )).for("update").limit(1);
    if (!run || !reservation || !modelCall || modelCall.dispatchNonce !== input.dispatchNonce
      || modelCall.providerRequestKey !== input.providerRequestKey) {
      throw new ResearchEvalDispatchError("conflict", "评测外发对账血缘不一致");
    }
    if (modelCall.dispatchState === "reconciled") {
      if (modelCall.reconciliationHash === input.reconciliationHash
        && modelCall.inputTokens === input.actual.inputTokens
        && modelCall.outputTokens === input.actual.outputTokens
        && modelCall.costMicros === input.actual.costMicros) return "replayed";
      throw new ResearchEvalDispatchError("conflict", "评测外发已按不同账单对账");
    }
    if (modelCall.dispatchState !== "unknown" || modelCall.status !== "failed"
      || modelCall.usageSource !== "pessimistic" || reservation.status !== "settled"
      || reservation.actualInputTokens !== reservation.reservedInputTokens
      || reservation.actualOutputTokens !== reservation.reservedOutputTokens
      || reservation.actualCostMicros !== reservation.reservedCostMicros) {
      throw new ResearchEvalDispatchError("conflict", "只有悲观结算的未知外发可以对账");
    }
    if (input.actual.inputTokens > reservation.reservedInputTokens
      || input.actual.outputTokens > reservation.reservedOutputTokens
      || input.actual.costMicros > reservation.reservedCostMicros) {
      throw new ResearchEvalDispatchError("budget_exceeded", "评测外发对账用量超过冻结预留");
    }
    const deltas = {
      inputTokens: reservation.actualInputTokens - input.actual.inputTokens,
      outputTokens: reservation.actualOutputTokens - input.actual.outputTokens,
      costMicros: reservation.actualCostMicros - input.actual.costMicros
    };
    if (run.usedInputTokens < deltas.inputTokens || run.usedOutputTokens < deltas.outputTokens
      || run.usedCostMicros < deltas.costMicros) {
      throw new ResearchEvalDispatchError("conflict", "评测外发对账与运行累计预算不一致");
    }
    const reconciledAt = new Date();
    await tx.update(researchEvalBudgetReservations).set({
      actualInputTokens: input.actual.inputTokens,
      actualOutputTokens: input.actual.outputTokens,
      actualCostMicros: input.actual.costMicros
    }).where(eq(researchEvalBudgetReservations.id, reservation.id));
    await tx.update(researchEvalRuns).set({
      usedInputTokens: run.usedInputTokens - deltas.inputTokens,
      usedOutputTokens: run.usedOutputTokens - deltas.outputTokens,
      usedCostMicros: run.usedCostMicros - deltas.costMicros
    }).where(eq(researchEvalRuns.id, run.id));
    const updated = await tx.update(researchEvalModelCalls).set({
      inputTokens: input.actual.inputTokens,
      outputTokens: input.actual.outputTokens,
      costMicros: input.actual.costMicros,
      dispatchState: "reconciled",
      usageSource: "reconciled",
      reconciliationHash: input.reconciliationHash,
      reconciledAt
    }).where(and(
      eq(researchEvalModelCalls.id, modelCall.id),
      eq(researchEvalModelCalls.dispatchState, "unknown")
    ));
    if (affectedRows(updated) !== 1) throw new ResearchEvalDispatchError("conflict", "评测外发已被并发对账");
    await tx.insert(auditLogs).values({
      actorId: input.actorId,
      actorRole: actor.role,
      action: "research_eval.dispatch_reconcile",
      targetType: "research_eval_model_call",
      targetId: modelCall.publicId,
      afterValue: {
        status: "reconciled",
        inputTokens: input.actual.inputTokens,
        outputTokens: input.actual.outputTokens,
        costMicros: input.actual.costMicros
      },
      outcome: "success"
    });
    return "reconciled";
  });
}

/**
 * Caller must already hold the run row lock. Armed means the process may have
 * crossed the network boundary, so lease loss/cancel/fail settles the full
 * reservation instead of releasing it as if no request occurred.
 */
export async function pessimisticallySettleArmedResearchEvalDispatchesAfterRunLock(
  tx: EvalTransaction,
  run: EvalRunRow,
  completedAt = new Date()
): Promise<number> {
  const calls = await tx.select().from(researchEvalModelCalls).where(and(
    eq(researchEvalModelCalls.evalRunId, run.id),
    eq(researchEvalModelCalls.dispatchState, "armed"),
    eq(researchEvalModelCalls.status, "running")
  )).for("update");
  if (!calls.length) return 0;
  const reservations = await tx.select().from(researchEvalBudgetReservations).where(and(
    eq(researchEvalBudgetReservations.evalRunId, run.id),
    inArray(researchEvalBudgetReservations.modelCallId, calls.map((call) => call.id))
  )).for("update");
  if (reservations.length !== calls.length || reservations.some((row) => row.status !== "reserved")) {
    throw new ResearchEvalDispatchError("conflict", "已外发调用与冻结预算明细不一致");
  }
  const callKinds = new Map(calls.map((call) => [call.id, call.callKind]));
  const totals = reservations.reduce((sum, row) => ({
    candidateCalls: sum.candidateCalls + (callKinds.get(row.modelCallId) === "candidate" ? 1 : 0),
    judgeCalls: sum.judgeCalls + (callKinds.get(row.modelCallId) === "candidate" ? 0 : 1),
    inputTokens: sum.inputTokens + row.reservedInputTokens,
    outputTokens: sum.outputTokens + row.reservedOutputTokens,
    costMicros: sum.costMicros + row.reservedCostMicros
  }), { candidateCalls: 0, judgeCalls: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 });
  if (run.reservedCandidateCalls < totals.candidateCalls || run.reservedJudgeCalls < totals.judgeCalls
    || run.reservedInputTokens < totals.inputTokens || run.reservedOutputTokens < totals.outputTokens
    || run.reservedCostMicros < totals.costMicros) {
    throw new ResearchEvalDispatchError("conflict", "已外发调用与运行预算汇总不一致");
  }
  for (const reservation of reservations) {
    const settled = await tx.update(researchEvalBudgetReservations).set({
      status: "settled",
      actualInputTokens: reservation.reservedInputTokens,
      actualOutputTokens: reservation.reservedOutputTokens,
      actualCostMicros: reservation.reservedCostMicros,
      settledAt: completedAt
    }).where(and(
      eq(researchEvalBudgetReservations.id, reservation.id),
      eq(researchEvalBudgetReservations.status, "reserved")
    ));
    if (affectedRows(settled) !== 1) throw new ResearchEvalDispatchError("conflict", "已外发预算被并发结算");
    const callUpdated = await tx.update(researchEvalModelCalls).set({
      status: "failed",
      errorCategory: "dispatch_unknown",
      inputTokens: reservation.reservedInputTokens,
      outputTokens: reservation.reservedOutputTokens,
      costMicros: reservation.reservedCostMicros,
      completedAt,
      dispatchState: "unknown",
      usageSource: "pessimistic"
    }).where(and(
      eq(researchEvalModelCalls.id, reservation.modelCallId),
      eq(researchEvalModelCalls.status, "running"),
      eq(researchEvalModelCalls.dispatchState, "armed")
    ));
    if (affectedRows(callUpdated) !== 1) throw new ResearchEvalDispatchError("conflict", "已外发调用被并发收口");
  }
  const updated = await tx.update(researchEvalRuns).set({
    reservedCandidateCalls: run.reservedCandidateCalls - totals.candidateCalls,
    reservedJudgeCalls: run.reservedJudgeCalls - totals.judgeCalls,
    reservedInputTokens: run.reservedInputTokens - totals.inputTokens,
    reservedOutputTokens: run.reservedOutputTokens - totals.outputTokens,
    reservedCostMicros: run.reservedCostMicros - totals.costMicros,
    usedCandidateCalls: run.usedCandidateCalls + totals.candidateCalls,
    usedJudgeCalls: run.usedJudgeCalls + totals.judgeCalls,
    usedInputTokens: run.usedInputTokens + totals.inputTokens,
    usedOutputTokens: run.usedOutputTokens + totals.outputTokens,
    usedCostMicros: run.usedCostMicros + totals.costMicros
  }).where(eq(researchEvalRuns.id, run.id));
  if (affectedRows(updated) !== 1) throw new ResearchEvalDispatchError("conflict", "已外发预算运行汇总不存在");
  return calls.length;
}
