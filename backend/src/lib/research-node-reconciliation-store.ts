import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  agentRunEvents, agentRunResearchBindings, agentRuns, agentRunSteps, auditLogs,
  projectMembers, researchPlanNodeRuns, researchProjects, researchReplanGenerationJobs
} from "../db/schema.js";
import { buildAuditRecord } from "./audit.js";
import {
  hasResearchNodeUsageOverrun, readResearchNodeBudgetLedger, researchNodeUsageSchema, ResearchNodeBudgetError, assertResearchGenerationBudgetLinks
} from "./research-node-budget-store.js";
import type { Context, SessionUser } from "../trpc.js";

const positiveId = z.number().int().positive().max(2_147_483_647);
export const researchModelCallsInput = z.object({
  id: z.string().uuid(), afterId: z.number().int().min(0).max(2_147_483_647).default(0),
  limit: z.number().int().min(1).max(50).default(20)
}).strict();
export const researchModelReconciliationInput = z.object({
  id: z.string().uuid(), callId: positiveId, expectedRunVersion: z.number().int().min(0).max(2_147_483_646),
  requestKey: z.string().uuid(), decision: z.enum(["receipt", "reservation"]),
  reference: z.string().trim().min(3).max(160).refine((value) => !/[\u0000-\u001f\u007f]/.test(value)),
  confirmReviewed: z.literal(true), usage: researchNodeUsageSchema.optional()
}).strict().superRefine((value, ctx) => {
  if ((value.decision === "receipt") !== (value.usage !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["usage"], message: "回执核对必须填写实际用量，保留预留额时不能改写用量" });
  }
});

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Entry = ReturnType<typeof readResearchNodeBudgetLedger>["entries"][number];
type Run = typeof agentRuns.$inferSelect;

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function identity(id: string, userId: number) {
  const [row] = await db.select({ runId: agentRuns.id, projectId: agentRunResearchBindings.projectId })
    .from(agentRuns).innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .where(and(eq(agentRuns.publicId, id), eq(agentRuns.userId, userId))).limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "科研任务不存在" });
  return row;
}

async function lockRun(tx: Transaction, expected: Awaited<ReturnType<typeof identity>>, userId: number, write: boolean) {
  const lock = write ? "update" : "share";
  const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
    .where(eq(researchProjects.id, expected.projectId)).for(lock).limit(1);
  const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
    .where(and(eq(projectMembers.projectId, expected.projectId), eq(projectMembers.userId, userId))).for(lock).limit(1);
  if (!project || !member || !["owner", "editor", "reviewer", "viewer"].includes(member.role)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "科研任务不存在" });
  }
  const canWrite = member.role === "owner" || member.role === "editor";
  if (write && !canWrite) throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权核对调用用量" });
  if (write && project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再核对" });
  const [run] = await tx.select().from(agentRuns)
    .where(and(eq(agentRuns.id, expected.runId), eq(agentRuns.userId, userId))).for(lock).limit(1);
  const [binding] = await tx.select().from(agentRunResearchBindings)
    .where(and(eq(agentRunResearchBindings.runId, expected.runId), eq(agentRunResearchBindings.projectId, expected.projectId)))
    .for(lock).limit(1);
  if (!run || !binding) throw new TRPCError({ code: "NOT_FOUND", message: "科研任务不存在" });
  return { run, binding, canWrite: canWrite && project.status === "active" };
}

function stopped(run: Run) {
  return ["paused", "failed", "cancelled"].includes(run.status) && run.leaseOwner === null && run.leaseExpiresAt === null;
}

function elapsed(entry: Entry, now: number) {
  // MySQL DATETIME drops fractional seconds; never release the barrier early due to rounding.
  return Number.isFinite(entry.step.startedAt.getTime()) && now >= entry.step.startedAt.getTime() + entry.args.reservedWallTimeMs + 1_000;
}

function projectLedger(rows: Array<typeof agentRunSteps.$inferSelect>, runId: number, projectId: number) {
  try {
    const history = readResearchNodeBudgetLedger(rows, runId);
    if (history.entries.some((entry) => entry.args.projectId !== projectId)) throw new Error("Mismatched project");
    return history;
  } catch {
    throw new TRPCError({ code: "CONFLICT", message: "调用用量记录无法校验，请联系维护人员" });
  }
}

type Generation = typeof researchReplanGenerationJobs.$inferSelect;
function generationFor(entry: Entry, generations: Generation[], projectId: number) {
  if (entry.args.schemaVersion === 1) return null;
  const args = entry.args;
  const job = generations.find((item) => item.id === args.generationId);
  if (!job || job.runId !== args.runId || job.projectId !== projectId || job.basePlanVersionId !== args.planVersionId
    || job.callStepId !== entry.step.id || job.inputHash !== args.inputHash || job.leaseEpoch < args.leaseEpoch
    || job.dispatchState === "unarmed") {
    throw new TRPCError({ code: "CONFLICT", message: "调用与重做方案生成任务的归属无法校验" });
  }
  return job;
}
function generationStopped(job: Generation | null) {
  return job === null || (["failed", "cancelled", "stale"].includes(job.status)
    && job.leaseOwner === null && job.leaseExpiresAt === null && job.completedAt !== null);
}

export async function listOwnedResearchModelCalls(input: z.infer<typeof researchModelCallsInput>, userId: number) {
  const key = await identity(input.id, userId);
  return db.transaction(async (tx) => {
    const { run, canWrite } = await lockRun(tx, key, userId, false);
    const nodes = await tx.select().from(researchPlanNodeRuns).where(eq(researchPlanNodeRuns.runId, run.id))
      .orderBy(asc(researchPlanNodeRuns.id)).for("share");
    const generations = await tx.select().from(researchReplanGenerationJobs).where(eq(researchReplanGenerationJobs.runId, run.id))
      .orderBy(asc(researchReplanGenerationJobs.id)).for("share");
    const rows = await tx.select().from(agentRunSteps).where(and(
      eq(agentRunSteps.runId, run.id), eq(agentRunSteps.kind, "research_model")
    )).orderBy(asc(agentRunSteps.id)).for("share");
    const history = projectLedger(rows, run.id, key.projectId);
    for (const entry of history.entries) generationFor(entry, generations, key.projectId);
    const page = history.entries.filter((entry) => entry.step.id > input.afterId);
    const now = Date.now();
    return {
      items: page.slice(0, input.limit).map((entry) => {
        const generation = generationFor(entry, generations, key.projectId);
        const target = generation ? nodes.find((node) => node.id === generation.targetNodeRunId) : null;
        if (generation && (!target || target.projectId !== key.projectId || target.planId !== generation.planId)) {
          throw new TRPCError({ code: "CONFLICT", message: "重做方案目标节点无法校验" });
        }
        return {
        id: entry.step.id, nodeKey: entry.args.schemaVersion === 1 ? entry.args.nodeKey : target!.nodeKey,
        purpose: entry.args.schemaVersion === 1 ? "node" as const : "replan_generation" as const,
        generationId: generation?.publicId ?? null, modelAlias: entry.args.modelAlias,
        status: entry.step.status, accounting: entry.result.accounting, startedAt: entry.step.startedAt,
        reserved: entry.args.reserved,
        usage: entry.result.accounting === "unknown" ? null : entry.result.usage,
        reconciliation: entry.result.accounting === "reconciled" ? {
          decision: entry.result.reconciliation.decision, confirmedAt: entry.result.reconciliation.confirmedAt
        } : null,
        canReconcile: canWrite && stopped(run) && generationStopped(generation) && entry.result.accounting === "unknown" && elapsed(entry, now)
      }; }),
      nextCursor: page.length > input.limit ? page[input.limit - 1]!.step.id : null, runVersion: run.version
    };
  });
}

export async function reconcileOwnedResearchModelCall(
  input: z.infer<typeof researchModelReconciliationInput>, actor: SessionUser, context: Context
) {
  const key = await identity(input.id, actor.id);
  const referenceHash = digest(input.reference.normalize("NFKC").trim());
  const requestHash = digest({
    id: input.id, callId: input.callId, expectedRunVersion: input.expectedRunVersion, decision: input.decision,
    referenceHash, usage: input.usage ? {
      inputTokens: input.usage.inputTokens, outputTokens: input.usage.outputTokens,
      reasoningTokens: input.usage.reasoningTokens, costMicros: input.usage.costMicros
    } : null
  });
  return db.transaction(async (tx) => {
    // Same project -> member -> run -> binding -> nodes -> steps order as model dispatch.
    const { run, binding } = await lockRun(tx, key, actor.id, true);
    const nodes = await tx.select().from(researchPlanNodeRuns).where(eq(researchPlanNodeRuns.runId, run.id))
      .orderBy(asc(researchPlanNodeRuns.ordinal)).for("update");
    const generations = await tx.select().from(researchReplanGenerationJobs).where(eq(researchReplanGenerationJobs.runId, run.id))
      .orderBy(asc(researchReplanGenerationJobs.id)).for("update");
    const rows = await tx.select().from(agentRunSteps).where(and(
      eq(agentRunSteps.runId, run.id), eq(agentRunSteps.kind, "research_model")
    )).orderBy(asc(agentRunSteps.id)).for("update");
    const history = projectLedger(rows, run.id, key.projectId);
    for (const entry of history.entries) generationFor(entry, generations, key.projectId);
    const prior = history.entries.find((entry) => entry.result.accounting === "reconciled"
      && entry.result.reconciliation.requestKey === input.requestKey);
    if (prior?.result.accounting === "reconciled") {
      if (prior.result.reconciliation.requestHash !== requestHash || prior.result.reconciliation.actorId !== actor.id) {
        throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同的用量核对" });
      }
      return { row: run, idempotent: true };
    }
    const entry = history.entries.find((candidate) => candidate.step.id === input.callId);
    if (!entry) throw new TRPCError({ code: "NOT_FOUND", message: "调用记录不存在" });
    if (run.version !== input.expectedRunVersion) throw new TRPCError({ code: "CONFLICT", message: "任务状态已变化，请刷新后重新核对" });
    if (entry.result.accounting !== "unknown") throw new TRPCError({ code: "CONFLICT", message: "该调用已经记账，不能重复核对" });
    const generation = generationFor(entry, generations, key.projectId);
    if (!stopped(run) || !generationStopped(generation) || !elapsed(entry, Date.now())) {
      throw new TRPCError({ code: "CONFLICT", message: "请先停止任务，并等待原调用的超时窗口结束后再核对" });
    }
    const args = entry.args;
    const node = args.schemaVersion === 1 ? nodes.find((item) => item.id === args.nodeRunId) : null;
    if (args.schemaVersion === 1 && (!node || node.projectId !== key.projectId || node.planId !== binding.planId
      || node.planVersionId !== args.planVersionId || node.nodeKey !== args.nodeKey)) {
      throw new TRPCError({ code: "CONFLICT", message: "调用与计划节点的归属无法校验" });
    }
    const now = new Date();
    const usage = input.decision === "receipt" ? input.usage! : { ...entry.args.reserved, reasoningTokens: 0 };
    const result = {
      schemaVersion: 2 as const, accounting: "reconciled" as const, usage,
      reconciliation: { decision: input.decision, actorId: actor.id, confirmedAt: now.toISOString(),
        requestKey: input.requestKey, requestHash, referenceHash }
    };
    const replacement = { ...entry.step, result, status: entry.step.status === "cancelled" ? "cancelled" as const : "failed" as const,
      latencyMs: entry.args.reservedWallTimeMs, completedAt: entry.step.completedAt ?? now };
    // Actual overages are recorded honestly. Their accumulated charge blocks later dispatch.
    projectLedger(rows.map((row) => row.id === entry.step.id ? replacement : row), run.id, key.projectId);
    await tx.update(agentRunSteps).set({ result, status: replacement.status, latencyMs: replacement.latencyMs,
      completedAt: replacement.completedAt }).where(eq(agentRunSteps.id, entry.step.id));
    // A receipt-write failure can strand its node in running after the run releases its lease.
    // Repair only that exact abandoned attempt, never a newer or superseded execution.
    if (args.schemaVersion === 1 && node?.status === "running" && node.version === args.nodeVersion
      && node.executionInputHash === args.executionInputHash) {
      await tx.update(researchPlanNodeRuns).set({
        status: "failed", errorCategory: "dispatch_unknown", errorSummary: "调用用量已核对，正文未恢复，可手动重试",
        retryable: false, completedAt: now, version: sql`${researchPlanNodeRuns.version} + 1`
      }).where(eq(researchPlanNodeRuns.id, node.id));
    }
    await tx.update(agentRuns).set({ version: sql`${agentRuns.version} + 1` }).where(eq(agentRuns.id, run.id));
    await tx.insert(auditLogs).values(buildAuditRecord({
      actor, context, action: "research_agent.call_reconcile", targetType: "agent_run", targetId: run.publicId,
      before: { callId: entry.step.id, accounting: "unknown", runVersion: run.version },
      after: { callId: entry.step.id, decision: input.decision, referenceHash, requestHash,
        chargedInput: usage.inputTokens, chargedOutput: usage.outputTokens, chargedReasoning: usage.reasoningTokens,
        costMicros: usage.costMicros, runVersion: run.version + 1 }
    }));
    await tx.insert(agentRunEvents).values({
      runId: run.id, eventType: "status",
      payload: { status: run.status, phase: run.phase, stage: "调用用量已人工核对，任务尚未重试",
        callId: entry.step.id, decision: input.decision }
    });
    return { row: { ...run, version: run.version + 1, updatedAt: now }, idempotent: false };
  });
}

/** Call while holding the run lock, before creating a resume/retry command. */
export async function assertResearchCallsReconciled(tx: Transaction, runId: number, nodeKey?: string) {
  const generations = await tx.select().from(researchReplanGenerationJobs).where(eq(researchReplanGenerationJobs.runId, runId))
    .orderBy(asc(researchReplanGenerationJobs.id)).for("update");
  const rows = await tx.select().from(agentRunSteps).where(and(
    eq(agentRunSteps.runId, runId), eq(agentRunSteps.kind, "research_model")
  )).orderBy(asc(agentRunSteps.id));
  try {
    const history = readResearchNodeBudgetLedger(rows, runId);
    assertResearchGenerationBudgetLinks(history, generations);
    if (history.entries.some(hasResearchNodeUsageOverrun)) {
      throw new TRPCError({ code: "CONFLICT", message: "已核对用量超出原调用预留，当前任务不能继续发送模型请求" });
    }
    if (history.entries.some((entry) => entry.result.accounting === "unknown"
      && (!nodeKey || entry.args.schemaVersion === 2 || entry.args.nodeKey === nodeKey))) {
      throw new TRPCError({ code: "CONFLICT", message: "上次模型调用的用量尚未确认，请先核对调用记录" });
    }
  } catch (error) {
    if (!(error instanceof ResearchNodeBudgetError)) throw error;
    throw new TRPCError({ code: "CONFLICT", message: "调用用量记录无法校验，请联系维护人员" });
  }
}
