import { randomUUID } from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  researchEvalBudgetReservations,
  researchEvalModelCalls,
  researchEvalRuns
} from "../db/schema.js";

export type ResearchEvalBudgetTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type ResearchEvalBudgetCallKind = typeof researchEvalModelCalls.$inferSelect.callKind;
export type ResearchEvalBudgetExecutionMode = "zero_external" | "external_guarded";

export class ResearchEvalBudgetError extends Error {
  constructor(
    public readonly category: "conflict" | "lease_lost" | "budget_exceeded",
    message: string
  ) {
    super(message);
    this.name = "ResearchEvalBudgetError";
  }
}

type ReservedDimensions = {
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
};

type ReservationIdentity = {
  runId: number;
  modelCallId: number;
  owner: string;
  requestHash: string;
};

export type ResearchEvalBudgetReservation = {
  reservationId: number;
  requestHash: string;
  callKind: ResearchEvalBudgetCallKind;
  reserved: ReservedDimensions;
  replayed: boolean;
};

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function insertedId(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { insertId?: number } | undefined)?.insertId ?? 0);
  return Number((result as { insertId?: number } | undefined)?.insertId ?? 0);
}

function assertHash(value: string): void {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new ResearchEvalBudgetError("conflict", "评测预算请求哈希无效");
  }
}

function assertReservedDimensions(value: ReservedDimensions): void {
  if (![value.inputTokens, value.outputTokens, value.costMicros]
    .every((item) => Number.isSafeInteger(item) && item > 0)) {
    throw new ResearchEvalBudgetError("conflict", "评测预算预留必须为正整数");
  }
}

function assertActualDimensions(value: ReservedDimensions): void {
  if (![value.inputTokens, value.outputTokens, value.costMicros]
    .every((item) => Number.isSafeInteger(item) && item >= 0)) {
    throw new ResearchEvalBudgetError("conflict", "评测预算实际用量必须为非负整数");
  }
}

async function lockActiveRun(tx: ResearchEvalBudgetTransaction, input: { runId: number; owner: string }) {
  const [run] = await tx.select().from(researchEvalRuns)
    .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
  const now = new Date();
  if (!run || run.status !== "running" || run.leaseOwner !== input.owner
    || !run.leaseExpiresAt || run.leaseExpiresAt <= now) {
    throw new ResearchEvalBudgetError("lease_lost", "评测预算租约已失效");
  }
  return run;
}

function sameReservedDimensions(row: typeof researchEvalBudgetReservations.$inferSelect, value: ReservedDimensions) {
  return row.reservedInputTokens === value.inputTokens
    && row.reservedOutputTokens === value.outputTokens
    && row.reservedCostMicros === value.costMicros;
}

export async function reserveResearchEvalBudget(tx: ResearchEvalBudgetTransaction, input: ReservationIdentity & {
  executionMode: ResearchEvalBudgetExecutionMode;
  projectId: number;
  runCaseId: number;
  reserved: ReservedDimensions;
}): Promise<ResearchEvalBudgetReservation> {
  if (input.executionMode !== "zero_external" && input.executionMode !== "external_guarded") {
    throw new ResearchEvalBudgetError("conflict", "评测预算执行模式未获授权");
  }
  assertHash(input.requestHash);
  assertReservedDimensions(input.reserved);
  const run = await lockActiveRun(tx, input);
  const [modelCall] = await tx.select().from(researchEvalModelCalls).where(and(
    eq(researchEvalModelCalls.id, input.modelCallId),
    eq(researchEvalModelCalls.projectId, input.projectId),
    eq(researchEvalModelCalls.evalRunId, input.runId),
    eq(researchEvalModelCalls.runCaseId, input.runCaseId)
  )).for("update").limit(1);
  if (!modelCall || modelCall.status !== "running" || run.projectId !== input.projectId) {
    throw new ResearchEvalBudgetError("conflict", "评测模型调用与预算血缘不一致");
  }
  const [existing] = await tx.select().from(researchEvalBudgetReservations)
    .where(eq(researchEvalBudgetReservations.modelCallId, input.modelCallId)).for("update").limit(1);
  if (existing) {
    if (existing.evalRunId === input.runId && existing.projectId === input.projectId
      && existing.runCaseId === input.runCaseId && existing.status === "reserved"
      && existing.requestHash === input.requestHash && sameReservedDimensions(existing, input.reserved)) {
      return {
        reservationId: existing.id,
        requestHash: existing.requestHash,
        callKind: modelCall.callKind,
        reserved: input.reserved,
        replayed: true
      };
    }
    throw new ResearchEvalBudgetError("conflict", "评测模型调用已使用不同预算请求");
  }
  const candidateIncrement = modelCall.callKind === "candidate" ? 1 : 0;
  const judgeIncrement = modelCall.callKind === "candidate" ? 0 : 1;
  if (run.usedCandidateCalls + run.reservedCandidateCalls + candidateIncrement > run.maxCandidateCalls
    || run.usedJudgeCalls + run.reservedJudgeCalls + judgeIncrement > run.maxJudgeCalls
    || run.usedInputTokens + run.reservedInputTokens + input.reserved.inputTokens > run.maxInputTokens
    || run.usedOutputTokens + run.reservedOutputTokens + input.reserved.outputTokens > run.maxOutputTokens
    || run.usedCostMicros + run.reservedCostMicros + input.reserved.costMicros > run.maxCostMicros) {
    throw new ResearchEvalBudgetError("budget_exceeded", "评测预算不足，已在模型适配器执行前拒绝");
  }
  const created = await tx.insert(researchEvalBudgetReservations).values({
    publicId: randomUUID(),
    projectId: input.projectId,
    evalRunId: input.runId,
    runCaseId: input.runCaseId,
    modelCallId: input.modelCallId,
    status: "reserved",
    reservedInputTokens: input.reserved.inputTokens,
    reservedOutputTokens: input.reserved.outputTokens,
    reservedCostMicros: input.reserved.costMicros,
    requestHash: input.requestHash
  });
  const updated = await tx.update(researchEvalRuns).set({
    reservedCandidateCalls: run.reservedCandidateCalls + candidateIncrement,
    reservedJudgeCalls: run.reservedJudgeCalls + judgeIncrement,
    reservedInputTokens: run.reservedInputTokens + input.reserved.inputTokens,
    reservedOutputTokens: run.reservedOutputTokens + input.reserved.outputTokens,
    reservedCostMicros: run.reservedCostMicros + input.reserved.costMicros
  }).where(and(
    eq(researchEvalRuns.id, run.id),
    eq(researchEvalRuns.status, "running"),
    eq(researchEvalRuns.leaseOwner, input.owner)
  ));
  if (affectedRows(updated) !== 1) throw new ResearchEvalBudgetError("lease_lost", "评测预算租约已失效");
  return {
    reservationId: insertedId(created),
    requestHash: input.requestHash,
    callKind: modelCall.callKind,
    reserved: input.reserved,
    replayed: false
  };
}

export async function settleResearchEvalBudget(tx: ResearchEvalBudgetTransaction, input: ReservationIdentity & {
  reservationId: number;
  actual: ReservedDimensions;
}): Promise<{ status: "settled" | "replayed"; callKind: ResearchEvalBudgetCallKind }> {
  assertHash(input.requestHash);
  assertActualDimensions(input.actual);
  const run = await lockActiveRun(tx, input);
  const [reservation] = await tx.select().from(researchEvalBudgetReservations).where(and(
    eq(researchEvalBudgetReservations.id, input.reservationId),
    eq(researchEvalBudgetReservations.evalRunId, input.runId),
    eq(researchEvalBudgetReservations.modelCallId, input.modelCallId)
  )).for("update").limit(1);
  const [modelCall] = await tx.select().from(researchEvalModelCalls)
    .where(eq(researchEvalModelCalls.id, input.modelCallId)).for("update").limit(1);
  if (!reservation || !modelCall || modelCall.evalRunId !== run.id || reservation.requestHash !== input.requestHash) {
    throw new ResearchEvalBudgetError("conflict", "评测预算结算与冻结请求不一致");
  }
  if (reservation.status === "settled") {
    if (reservation.actualInputTokens === input.actual.inputTokens
      && reservation.actualOutputTokens === input.actual.outputTokens
      && reservation.actualCostMicros === input.actual.costMicros) {
      return { status: "replayed", callKind: modelCall.callKind };
    }
    throw new ResearchEvalBudgetError("conflict", "评测预算已按不同实际用量结算");
  }
  if (reservation.status !== "reserved") {
    throw new ResearchEvalBudgetError("conflict", "已释放的评测预算不能结算");
  }
  if (input.actual.inputTokens > reservation.reservedInputTokens
    || input.actual.outputTokens > reservation.reservedOutputTokens
    || input.actual.costMicros > reservation.reservedCostMicros) {
    throw new ResearchEvalBudgetError("budget_exceeded", "评测实际用量超过冻结预留");
  }
  const candidateDecrement = modelCall.callKind === "candidate" ? 1 : 0;
  const judgeDecrement = modelCall.callKind === "candidate" ? 0 : 1;
  if (run.reservedCandidateCalls < candidateDecrement || run.reservedJudgeCalls < judgeDecrement
    || run.reservedInputTokens < reservation.reservedInputTokens
    || run.reservedOutputTokens < reservation.reservedOutputTokens
    || run.reservedCostMicros < reservation.reservedCostMicros) {
    throw new ResearchEvalBudgetError("conflict", "评测 outstanding 预算账本不一致");
  }
  const now = new Date();
  const settled = await tx.update(researchEvalBudgetReservations).set({
    status: "settled",
    actualInputTokens: input.actual.inputTokens,
    actualOutputTokens: input.actual.outputTokens,
    actualCostMicros: input.actual.costMicros,
    settledAt: now
  }).where(and(
    eq(researchEvalBudgetReservations.id, reservation.id),
    eq(researchEvalBudgetReservations.status, "reserved"),
    eq(researchEvalBudgetReservations.requestHash, input.requestHash)
  ));
  if (affectedRows(settled) !== 1) throw new ResearchEvalBudgetError("conflict", "评测预算已被并发结算");
  const updated = await tx.update(researchEvalRuns).set({
    reservedCandidateCalls: run.reservedCandidateCalls - candidateDecrement,
    reservedJudgeCalls: run.reservedJudgeCalls - judgeDecrement,
    reservedInputTokens: run.reservedInputTokens - reservation.reservedInputTokens,
    reservedOutputTokens: run.reservedOutputTokens - reservation.reservedOutputTokens,
    reservedCostMicros: run.reservedCostMicros - reservation.reservedCostMicros,
    usedCandidateCalls: run.usedCandidateCalls + candidateDecrement,
    usedJudgeCalls: run.usedJudgeCalls + judgeDecrement,
    usedInputTokens: run.usedInputTokens + input.actual.inputTokens,
    usedOutputTokens: run.usedOutputTokens + input.actual.outputTokens,
    usedCostMicros: run.usedCostMicros + input.actual.costMicros
  }).where(and(
    eq(researchEvalRuns.id, run.id),
    eq(researchEvalRuns.status, "running"),
    eq(researchEvalRuns.leaseOwner, input.owner)
  ));
  if (affectedRows(updated) !== 1) throw new ResearchEvalBudgetError("lease_lost", "评测预算租约已失效");
  return { status: "settled", callKind: modelCall.callKind };
}

export async function releaseResearchEvalBudget(tx: ResearchEvalBudgetTransaction, input: ReservationIdentity & {
  reservationId: number;
  settledAt?: Date;
}): Promise<{ status: "released" | "replayed"; callKind: ResearchEvalBudgetCallKind }> {
  assertHash(input.requestHash);
  const run = await lockActiveRun(tx, input);
  const [reservation] = await tx.select().from(researchEvalBudgetReservations).where(and(
    eq(researchEvalBudgetReservations.id, input.reservationId),
    eq(researchEvalBudgetReservations.evalRunId, input.runId),
    eq(researchEvalBudgetReservations.modelCallId, input.modelCallId)
  )).for("update").limit(1);
  const [modelCall] = await tx.select().from(researchEvalModelCalls)
    .where(eq(researchEvalModelCalls.id, input.modelCallId)).for("update").limit(1);
  if (!reservation || !modelCall || modelCall.evalRunId !== run.id || reservation.requestHash !== input.requestHash) {
    throw new ResearchEvalBudgetError("conflict", "评测预算释放与冻结请求不一致");
  }
  if (reservation.status === "released") return { status: "replayed", callKind: modelCall.callKind };
  if (reservation.status !== "reserved") throw new ResearchEvalBudgetError("conflict", "已结算的评测预算不能释放");
  const candidateDecrement = modelCall.callKind === "candidate" ? 1 : 0;
  const judgeDecrement = modelCall.callKind === "candidate" ? 0 : 1;
  if (run.reservedCandidateCalls < candidateDecrement || run.reservedJudgeCalls < judgeDecrement
    || run.reservedInputTokens < reservation.reservedInputTokens
    || run.reservedOutputTokens < reservation.reservedOutputTokens
    || run.reservedCostMicros < reservation.reservedCostMicros) {
    throw new ResearchEvalBudgetError("conflict", "评测 outstanding 预算账本不一致");
  }
  const released = await tx.update(researchEvalBudgetReservations).set({
    status: "released",
    settledAt: input.settledAt ?? new Date()
  }).where(and(
    eq(researchEvalBudgetReservations.id, reservation.id),
    eq(researchEvalBudgetReservations.status, "reserved"),
    eq(researchEvalBudgetReservations.requestHash, input.requestHash)
  ));
  if (affectedRows(released) !== 1) throw new ResearchEvalBudgetError("conflict", "评测预算已被并发释放");
  const updated = await tx.update(researchEvalRuns).set({
    reservedCandidateCalls: run.reservedCandidateCalls - candidateDecrement,
    reservedJudgeCalls: run.reservedJudgeCalls - judgeDecrement,
    reservedInputTokens: run.reservedInputTokens - reservation.reservedInputTokens,
    reservedOutputTokens: run.reservedOutputTokens - reservation.reservedOutputTokens,
    reservedCostMicros: run.reservedCostMicros - reservation.reservedCostMicros
  }).where(and(
    eq(researchEvalRuns.id, run.id),
    eq(researchEvalRuns.status, "running"),
    eq(researchEvalRuns.leaseOwner, input.owner)
  ));
  if (affectedRows(updated) !== 1) throw new ResearchEvalBudgetError("lease_lost", "评测预算租约已失效");
  return { status: "released", callKind: modelCall.callKind };
}

export async function releaseAllResearchEvalBudgetReservations(tx: ResearchEvalBudgetTransaction, input: {
  runId: number;
  settledAt?: Date;
}): Promise<number> {
  const [run] = await tx.select().from(researchEvalRuns)
    .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
  if (!run) throw new ResearchEvalBudgetError("conflict", "评测运行不存在");
  const rows = await tx.select({
    reservation: researchEvalBudgetReservations,
    callKind: researchEvalModelCalls.callKind
  }).from(researchEvalBudgetReservations).innerJoin(researchEvalModelCalls, and(
    eq(researchEvalModelCalls.id, researchEvalBudgetReservations.modelCallId),
    eq(researchEvalModelCalls.evalRunId, researchEvalBudgetReservations.evalRunId),
    eq(researchEvalModelCalls.runCaseId, researchEvalBudgetReservations.runCaseId)
  )).where(and(
    eq(researchEvalBudgetReservations.evalRunId, input.runId),
    eq(researchEvalBudgetReservations.status, "reserved")
  )).for("update");
  const totals = rows.reduce((sum, row) => ({
    candidateCalls: sum.candidateCalls + (row.callKind === "candidate" ? 1 : 0),
    judgeCalls: sum.judgeCalls + (row.callKind === "candidate" ? 0 : 1),
    inputTokens: sum.inputTokens + row.reservation.reservedInputTokens,
    outputTokens: sum.outputTokens + row.reservation.reservedOutputTokens,
    costMicros: sum.costMicros + row.reservation.reservedCostMicros
  }), { candidateCalls: 0, judgeCalls: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 });
  if (run.reservedCandidateCalls !== totals.candidateCalls || run.reservedJudgeCalls !== totals.judgeCalls
    || run.reservedInputTokens !== totals.inputTokens || run.reservedOutputTokens !== totals.outputTokens
    || run.reservedCostMicros !== totals.costMicros) {
    throw new ResearchEvalBudgetError("conflict", "评测 outstanding 预算汇总与预留明细不一致");
  }
  if (!rows.length) return 0;
  const released = await tx.update(researchEvalBudgetReservations).set({
    status: "released",
    settledAt: input.settledAt ?? new Date()
  }).where(and(
    eq(researchEvalBudgetReservations.evalRunId, input.runId),
    eq(researchEvalBudgetReservations.status, "reserved")
  ));
  if (affectedRows(released) !== rows.length) {
    throw new ResearchEvalBudgetError("conflict", "评测预算释放数量与冻结明细不一致");
  }
  const updated = await tx.update(researchEvalRuns).set({
    reservedCandidateCalls: 0,
    reservedJudgeCalls: 0,
    reservedInputTokens: 0,
    reservedOutputTokens: 0,
    reservedCostMicros: 0
  }).where(eq(researchEvalRuns.id, input.runId));
  if (affectedRows(updated) !== 1) throw new ResearchEvalBudgetError("conflict", "评测预算运行汇总不存在");
  return rows.length;
}

export function isResearchEvalBudgetTerminalCallStatus(status: typeof researchEvalModelCalls.$inferSelect.status): boolean {
  return ["succeeded", "failed", "cancelled", "stale"].includes(status);
}
