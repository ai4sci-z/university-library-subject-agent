import { and, asc, eq, max } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  agentRunResearchBindings, agentRuns, agentRunSteps, projectMembers,
  researchPlanNodeRuns, researchPlanVersions, researchProjects, researchReplanGenerationJobs
} from "../db/schema.js";
import { validateResearchPlan } from "./research-plan-contract.js";
import type { AgentRunTransaction as Tx } from "./agent-run-store.js";
import { assertGeneratedPlanContentVisible } from "./research-generated-plan-visibility.js";

export class ResearchNodeBudgetError extends Error {
  constructor(
    public readonly category: "budget_exceeded" | "lease_lost" | "conflict" | "dispatch_unknown",
    message: string
  ) {
    super(message);
    this.name = "ResearchNodeBudgetError";
  }
}

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveCount = count.refine((value) => value > 0);
const id = z.number().int().positive().max(2_147_483_647);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const nodeKeySchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/);
const dimensionsSchema = z.object({ inputTokens: count, outputTokens: count, costMicros: count }).strict();
const reservedSchema = dimensionsSchema.refine((value) =>
  Number.isSafeInteger(value.inputTokens + value.outputTokens) && value.inputTokens + value.outputTokens > 0);
const usageSchema = dimensionsSchema.extend({ reasoningTokens: count }).strict().refine((value) =>
  value.reasoningTokens <= value.outputTokens && Number.isSafeInteger(value.inputTokens + value.outputTokens));
export { usageSchema as researchNodeUsageSchema };
const limitsSchema = z.object({ maxTokens: positiveCount, maxCostMicros: count, maxWallTimeMs: positiveCount.optional() });
const frozenLimitsSchema = limitsSchema.extend({ maxWallTimeMs: positiveCount });
const argsV1Schema = z.object({
  schemaVersion: z.literal(1), projectId: id, runId: id, planVersionId: id, nodeRunId: id,
  nodeKey: nodeKeySchema, nodeVersion: id, executionInputHash: hash,
  owner: label.refine((value) => value.length <= 64), modelAlias: label, promptVersion: label,
  requestHash: hash, reserved: reservedSchema, reservedWallTimeMs: id
}).strict();
export const replanBudgetArgsSchema = z.object({
  schemaVersion: z.literal(2), purpose: z.literal("replan_generation"),
  projectId: id, runId: id, planVersionId: id, generationId: id, leaseEpoch: id, inputHash: hash,
  owner: label.refine((value) => value.length <= 64), modelAlias: label, promptVersion: label,
  requestHash: hash, reserved: reservedSchema, reservedWallTimeMs: id
}).strict();
export type ReplanBudgetArgsV2 = z.infer<typeof replanBudgetArgsSchema>;
const argsSchema = z.discriminatedUnion("schemaVersion", [argsV1Schema, replanBudgetArgsSchema]);
const resultSchema = z.discriminatedUnion("accounting", [
  z.object({ schemaVersion: z.literal(1), accounting: z.literal("unknown") }).strict(),
  z.object({ schemaVersion: z.literal(1), accounting: z.literal("verified"), usage: usageSchema }).strict(),
  z.object({
    schemaVersion: z.literal(2), accounting: z.literal("reconciled"), usage: usageSchema,
    reconciliation: z.object({
      decision: z.enum(["receipt", "reservation"]), actorId: id,
      confirmedAt: z.string().datetime(), requestKey: z.string().uuid(), requestHash: hash, referenceHash: hash
    }).strict()
  }).strict()
]);
const unknownResult = { schemaVersion: 1, accounting: "unknown" } as const;

type Dimensions = z.infer<typeof dimensionsSchema>;
type Usage = z.infer<typeof usageSchema>;
type Step = typeof agentRunSteps.$inferSelect;
export type ResearchNodeBudgetUsage = Dimensions & { unknownCalls: number; activeWallTimeMs: number };

function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ResearchNodeBudgetError("conflict", "Invalid research budget metadata");
  return parsed.data;
}

function add(left: number, right: number): number {
  const value = left + right;
  if (!Number.isSafeInteger(value)) throw new ResearchNodeBudgetError("conflict", "Research budget accounting overflow");
  return value;
}

function withinReservation(usage: Usage, reserved: Dimensions): boolean {
  return usage.inputTokens <= reserved.inputTokens && usage.outputTokens <= reserved.outputTokens
    && usage.costMicros <= reserved.costMicros;
}

export function hasResearchNodeUsageOverrun(entry: ReturnType<typeof readResearchNodeBudgetLedger>["entries"][number]) {
  return entry.result.accounting !== "unknown" && !withinReservation(entry.result.usage, entry.args.reserved);
}

function parseStep(step: Step, runId: number) {
  const args = checked(argsSchema, step.args);
  const result = checked(resultSchema, step.result);
  checked(id, step.id);
  checked(id, step.ordinal);
  if (step.runId !== runId || args.runId !== runId || step.kind !== "research_model" || step.attempt !== 1
    || step.actionHash !== args.requestHash || step.actionName !== "research_model"
    || !["running", "completed", "failed", "cancelled"].includes(step.status)) {
    throw new ResearchNodeBudgetError("conflict", "Research budget step identity mismatch");
  }
  if (result.accounting === "reconciled") {
    if (!["failed", "cancelled"].includes(step.status) || step.latencyMs !== args.reservedWallTimeMs
      || (result.reconciliation.decision === "reservation" && (
        result.usage.inputTokens !== args.reserved.inputTokens || result.usage.outputTokens !== args.reserved.outputTokens
        || result.usage.costMicros !== args.reserved.costMicros || result.usage.reasoningTokens !== 0
      ))) throw new ResearchNodeBudgetError("conflict", "Research reconciliation receipt is invalid");
  } else if (step.status === "completed") {
    if (result.accounting !== "verified" || !withinReservation(result.usage, args.reserved)
      || !count.safeParse(step.latencyMs).success || step.latencyMs! > args.reservedWallTimeMs) {
      throw new ResearchNodeBudgetError("conflict", "Research budget receipt is invalid");
    }
  } else if (result.accounting !== "unknown") {
    throw new ResearchNodeBudgetError("conflict", "Research budget status and receipt disagree");
  }
  return { step, args, result };
}

const emptyUsage = (): ResearchNodeBudgetUsage => ({
  inputTokens: 0, outputTokens: 0, costMicros: 0, unknownCalls: 0, activeWallTimeMs: 0
});

function accumulate(total: ResearchNodeBudgetUsage, value: Dimensions, unknown: boolean, wallTimeMs: number): void {
  total.inputTokens = add(total.inputTokens, value.inputTokens);
  total.outputTokens = add(total.outputTokens, value.outputTokens);
  add(total.inputTokens, total.outputTokens);
  total.costMicros = add(total.costMicros, value.costMicros);
  total.unknownCalls = add(total.unknownCalls, unknown ? 1 : 0);
  total.activeWallTimeMs = add(total.activeWallTimeMs, wallTimeMs);
}

export function readResearchNodeBudgetLedger(rows: Step[], runId: number) {
  const entries = rows.map((row) => parseStep(row, runId));
  const total = emptyUsage();
  const nodes = new Map<string, ResearchNodeBudgetUsage>();
  const generations = new Map<number, ResearchNodeBudgetUsage>();
  const requests = new Set<string>();
  for (const entry of entries) {
    const requestIdentity = entry.args.schemaVersion === 1
      ? `node:${entry.args.nodeRunId}:${entry.args.nodeVersion}:${entry.args.requestHash}`
      : `generation:${entry.args.generationId}`;
    if (requests.has(requestIdentity)) {
      throw new ResearchNodeBudgetError("conflict", "Duplicate research budget request identity");
    }
    requests.add(requestIdentity);
    const unknown = entry.result.accounting === "unknown";
    const value = entry.result.accounting === "unknown" ? entry.args.reserved : entry.result.usage;
    const wallTimeMs = entry.result.accounting === "verified" ? entry.step.latencyMs! : entry.args.reservedWallTimeMs;
    accumulate(total, value, unknown, wallTimeMs);
    if (entry.args.schemaVersion === 1) {
      const node = nodes.get(entry.args.nodeKey) ?? emptyUsage();
      accumulate(node, value, unknown, wallTimeMs);
      nodes.set(entry.args.nodeKey, node);
    } else {
      const generation = emptyUsage();
      accumulate(generation, value, unknown, wallTimeMs);
      generations.set(entry.args.generationId, generation);
    }
  }
  return { entries, total, nodes, generations };
}

export function assertResearchGenerationBudgetLinks(
  history: ReturnType<typeof readResearchNodeBudgetLedger>,
  generations: Array<typeof researchReplanGenerationJobs.$inferSelect>
) {
  for (const { args, step } of history.entries) {
    if (args.schemaVersion !== 2) continue;
    const job = generations.find((row) => row.id === args.generationId);
    if (!job || job.runId !== args.runId || job.projectId !== args.projectId || job.basePlanVersionId !== args.planVersionId
      || job.inputHash !== args.inputHash || job.callStepId !== step.id || job.leaseEpoch < args.leaseEpoch || job.dispatchState === "unarmed") {
      throw new ResearchNodeBudgetError("conflict", "Research generation accounting identity mismatch");
    }
  }
}

export async function reserveResearchNodeCall(input: {
  projectId: number;
  runId: number;
  planVersionId: number;
  nodeRunId: number;
  nodeVersion: number;
  executionInputHash: string;
  owner: string;
  modelAlias: string;
  promptVersion: string;
  requestHash: string;
  reserved: Dimensions;
  limits: { maxTokens: number; maxCostMicros: number; maxWallTimeMs?: number };
  nodeMaxTokens: number;
  timeoutMs: number;
}): Promise<{ stepId: number }> {
  // Copy only allowed fields before the first await; never persist caller objects.
  const identity = checked(argsV1Schema.omit({ nodeKey: true }), {
    schemaVersion: 1, projectId: input.projectId, runId: input.runId, planVersionId: input.planVersionId,
    nodeRunId: input.nodeRunId, nodeVersion: input.nodeVersion, executionInputHash: input.executionInputHash,
    owner: input.owner, modelAlias: input.modelAlias, promptVersion: input.promptVersion, requestHash: input.requestHash,
    reservedWallTimeMs: input.timeoutMs, reserved: {
      inputTokens: input.reserved?.inputTokens, outputTokens: input.reserved?.outputTokens, costMicros: input.reserved?.costMicros
    }
  });
  const suppliedLimits = checked(limitsSchema, input.limits);
  const nodeMaxTokens = checked(positiveCount, input.nodeMaxTokens);
  // This read only discovers the member key. Recheck its identity under the run lock.
  const [initial] = await db.select({ userId: agentRuns.userId }).from(agentRuns)
    .where(eq(agentRuns.id, identity.runId)).limit(1);
  if (!initial) throw new ResearchNodeBudgetError("conflict", "Research budget run is missing");

  return db.transaction(async (tx) => {
    // All dispatch locks follow project -> member -> run -> binding -> node -> steps.
    const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
      .where(eq(researchProjects.id, identity.projectId)).for("update").limit(1);
    const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers).where(and(
      eq(projectMembers.projectId, identity.projectId), eq(projectMembers.userId, initial.userId)
    )).for("update").limit(1);
    if (project?.status !== "active" || (member?.role !== "owner" && member?.role !== "editor")) {
      throw new ResearchNodeBudgetError("lease_lost", "Research budget write access was revoked");
    }
    const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, identity.runId)).for("update").limit(1);
    if (!run || run.userId !== initial.userId || run.status !== "running" || run.leaseOwner !== identity.owner
      || !run.leaseExpiresAt || run.leaseExpiresAt.getTime() <= Date.now()) {
      throw new ResearchNodeBudgetError("lease_lost", "Research budget lease is no longer active");
    }
    const [binding] = await tx.select().from(agentRunResearchBindings)
      .where(eq(agentRunResearchBindings.runId, identity.runId)).for("update").limit(1);
    if (!binding || binding.projectId !== identity.projectId || binding.planVersionId !== identity.planVersionId) {
      throw new ResearchNodeBudgetError("conflict", "Research budget plan binding changed");
    }
    const [node] = await tx.select().from(researchPlanNodeRuns).where(and(
      eq(researchPlanNodeRuns.id, identity.nodeRunId), eq(researchPlanNodeRuns.runId, identity.runId),
      eq(researchPlanNodeRuns.projectId, identity.projectId), eq(researchPlanNodeRuns.planVersionId, identity.planVersionId)
    )).for("update").limit(1);
    if (!node || node.planId !== binding.planId || node.status !== "running" || node.version !== identity.nodeVersion
      || node.executionInputHash !== identity.executionInputHash || node.maxTokens !== nodeMaxTokens) {
      throw new ResearchNodeBudgetError("conflict", "Research budget node execution changed");
    }
    const args = checked(argsV1Schema, { ...identity, nodeKey: node.nodeKey });
    const frozen = checked(z.object({ researchExecution: z.object({ limits: frozenLimitsSchema }) }), run.state)
      .researchExecution.limits;
    if (suppliedLimits.maxTokens !== frozen.maxTokens || suppliedLimits.maxCostMicros !== frozen.maxCostMicros
      || (suppliedLimits.maxWallTimeMs !== undefined && suppliedLimits.maxWallTimeMs !== frozen.maxWallTimeMs)) {
      throw new ResearchNodeBudgetError("conflict", "Research budget limits differ from the frozen run");
    }
    // Bound plan versions are immutable. No plan lock is acquired after the node lock.
    const [version] = await tx.select().from(researchPlanVersions).where(and(
      eq(researchPlanVersions.id, identity.planVersionId), eq(researchPlanVersions.projectId, identity.projectId),
      eq(researchPlanVersions.planId, node.planId)
    )).limit(1);
    let validated: ReturnType<typeof validateResearchPlan>;
    try {
      validated = validateResearchPlan(version?.planJson);
    } catch {
      throw new ResearchNodeBudgetError("conflict", "Research budget plan is invalid");
    }
    if (!version || version.status !== "approved" || version.contentHash !== binding.planContentHash
      || validated.contentHash !== version.contentHash
      || validated.plan.nodes.find((spec) => spec.key === node.nodeKey)?.budget.maxTokens !== node.maxTokens
      || validated.plan.nodes.find((spec) => spec.key === node.nodeKey)?.budget.maxWallTimeMs !== node.maxWallTimeMs) {
      throw new ResearchNodeBudgetError("conflict", "Research budget plan identity or node budget changed");
    }
    const generations = await tx.select().from(researchReplanGenerationJobs)
      .where(eq(researchReplanGenerationJobs.runId, identity.runId)).orderBy(asc(researchReplanGenerationJobs.id)).for("update");
    await assertGeneratedPlanContentVisible(tx, identity.projectId, identity.planVersionId);
    const rows = await tx.select().from(agentRunSteps).where(and(
      eq(agentRunSteps.runId, identity.runId), eq(agentRunSteps.kind, "research_model")
    )).orderBy(asc(agentRunSteps.id)).for("update");
    const history = readResearchNodeBudgetLedger(rows, identity.runId);
    assertResearchGenerationBudgetLinks(history, generations);
    if (history.entries.some((entry) => entry.args.projectId !== identity.projectId)) {
      throw new ResearchNodeBudgetError("conflict", "Research budget project identity mismatch");
    }
    if (history.entries.some(hasResearchNodeUsageOverrun)) {
      throw new ResearchNodeBudgetError("budget_exceeded", "Reconciled usage exceeded the frozen reservation");
    }
    if (history.entries.some((entry) => (entry.args.schemaVersion === 2 || entry.args.nodeKey === node.nodeKey)
      && entry.result.accounting === "unknown")) {
      throw new ResearchNodeBudgetError("dispatch_unknown", "An armed research call still has no receipt");
    }
    if (history.entries.some((entry) => entry.args.schemaVersion === 1 && entry.args.nodeRunId === identity.nodeRunId
      && entry.args.nodeVersion === identity.nodeVersion && entry.args.requestHash === identity.requestHash)) {
      throw new ResearchNodeBudgetError("conflict", "Research budget request was already armed");
    }
    const nodeUsage = history.nodes.get(node.nodeKey) ?? emptyUsage();
    const reservedTokens = add(identity.reserved.inputTokens, identity.reserved.outputTokens);
    if (add(add(history.total.inputTokens, history.total.outputTokens), reservedTokens)
        > Math.min(frozen.maxTokens, validated.plan.budget.maxTokens)
      || add(history.total.costMicros, identity.reserved.costMicros)
        > Math.min(frozen.maxCostMicros, validated.plan.budget.maxCostMicros)
      || add(add(nodeUsage.inputTokens, nodeUsage.outputTokens), reservedTokens) > node.maxTokens
      || add(history.total.activeWallTimeMs, identity.reservedWallTimeMs)
        > Math.min(frozen.maxWallTimeMs, validated.plan.budget.maxWallTimeMs)
      || add(nodeUsage.activeWallTimeMs, identity.reservedWallTimeMs) > node.maxWallTimeMs) {
      throw new ResearchNodeBudgetError("budget_exceeded", "Research budget exhausted before dispatch");
    }
    const [last] = await tx.select({ ordinal: max(agentRunSteps.ordinal) }).from(agentRunSteps)
      .where(eq(agentRunSteps.runId, identity.runId));
    const ordinal = checked(id, add(checked(count, last?.ordinal ?? 0), 1));
    if (run.leaseExpiresAt.getTime() <= Date.now()) {
      throw new ResearchNodeBudgetError("lease_lost", "Research budget lease expired before arming");
    }
    // Insertion itself arms the call. There is deliberately no unused-reservation release path.
    const created = await tx.insert(agentRunSteps).values({
      runId: identity.runId, ordinal, attempt: 1, kind: "research_model", status: "running",
      actionName: "research_model", actionHash: identity.requestHash, args, result: unknownResult, startedAt: new Date()
    });
    return { stepId: checked(id, Number(created[0].insertId)) };
  });
}

const errorCategories = new Set([
  "auth", "rate_limited", "timeout", "cancelled", "lease_lost", "worker_lost", "budget_exceeded",
  "invalid_response", "invalid_usage", "network_error", "provider_error", "internal_error", "dispatch_unknown"
]);

export async function settleResearchNodeCall(input: {
  stepId: number;
  runId: number;
  requestHash: string;
  usage?: Usage;
  errorCategory?: string;
  latencyMs?: number;
}): Promise<void> {
  const copied = settlementInput(input);
  await db.transaction((tx) => settleResearchModelCallInTransaction(tx, copied));
}

function settlementInput(input: Parameters<typeof settleResearchNodeCall>[0]) {
  const runId = checked(id, input.runId);
  const stepId = checked(id, input.stepId);
  const requestHash = checked(hash, input.requestHash);
  const usage = input.usage === undefined ? undefined : checked(usageSchema, input.usage);
  const latencyMs = input.latencyMs === undefined ? undefined : checked(count, input.latencyMs);
  const errorCategory = input.errorCategory && errorCategories.has(input.errorCategory) ? input.errorCategory : "unknown";
  return { runId, stepId, requestHash, usage, latencyMs, errorCategory };
}

export async function settleResearchModelCallInTransaction(tx: Tx, input: Parameters<typeof settleResearchNodeCall>[0]): Promise<void> {
    const { runId, stepId, requestHash, usage, latencyMs, errorCategory } = settlementInput(input);
    // Settlement takes only the run -> steps suffix. It needs no live lease or write membership.
    const [run] = await tx.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.id, runId)).for("update").limit(1);
    if (!run) throw new ResearchNodeBudgetError("conflict", "Research budget run is missing");
    const [step] = await tx.select().from(agentRunSteps).where(and(
      eq(agentRunSteps.id, stepId), eq(agentRunSteps.runId, runId), eq(agentRunSteps.kind, "research_model")
    )).for("update").limit(1);
    if (!step) throw new ResearchNodeBudgetError("conflict", "Research budget step is missing");
    const entry = parseStep(step, runId);
    if (entry.args.requestHash !== requestHash) {
      throw new ResearchNodeBudgetError("conflict", "Research budget receipt identity mismatch");
    }
    if (entry.result.accounting === "reconciled") {
      // A delayed worker may report its abort, but cannot replace a human accounting decision.
      if (!usage) return;
      throw new ResearchNodeBudgetError("conflict", "Research call was already reconciled");
    }
    if (usage && !withinReservation(usage, entry.args.reserved)) {
      throw new ResearchNodeBudgetError("budget_exceeded", "Research usage exceeds its frozen reservation");
    }
    if (entry.result.accounting === "verified") {
      if (usage && usage.inputTokens === entry.result.usage.inputTokens && usage.outputTokens === entry.result.usage.outputTokens
        && usage.reasoningTokens === entry.result.usage.reasoningTokens && usage.costMicros === entry.result.usage.costMicros
        && (latencyMs === undefined || Math.min(latencyMs, entry.args.reservedWallTimeMs) === step.latencyMs)) return;
      throw new ResearchNodeBudgetError("conflict", "Research budget receipt was already settled differently");
    }
    if (step.status === "failed") {
      // Once an unknown failure is terminal, a late callback cannot lower its conservative charge.
      if (!usage) return;
      throw new ResearchNodeBudgetError("conflict", "Unknown research failure keeps its full reservation");
    }
    const updated = await tx.update(agentRunSteps).set({
      status: usage ? "completed" : "failed",
      result: usage ? { schemaVersion: 1, accounting: "verified", usage } : unknownResult,
      latencyMs: usage ? Math.min(latencyMs ?? checked(count, Math.max(0, Date.now() - step.startedAt.getTime())),
        entry.args.reservedWallTimeMs) : null,
      errorCategory: usage ? null : errorCategory, completedAt: new Date()
    }).where(and(
      eq(agentRunSteps.id, stepId), eq(agentRunSteps.runId, runId), eq(agentRunSteps.kind, "research_model"),
      eq(agentRunSteps.actionHash, requestHash), eq(agentRunSteps.status, step.status)
    ));
    if (updated[0].affectedRows !== 1) {
      throw new ResearchNodeBudgetError("conflict", "Research budget receipt changed concurrently");
    }
}

/** Internal accounting projection; callers enforce run visibility before returning a DTO. */
export async function getResearchNodeBudgetUsage(runId: number, nodeKey?: string): Promise<ResearchNodeBudgetUsage & {
  byNode: Record<string, ResearchNodeBudgetUsage>;
}> {
  checked(id, runId);
  if (nodeKey !== undefined) checked(nodeKeySchema, nodeKey);
  const rows = await db.select().from(agentRunSteps).where(and(
    eq(agentRunSteps.runId, runId), eq(agentRunSteps.kind, "research_model")
  )).orderBy(asc(agentRunSteps.id));
  // Validate the entire run even when projecting a single node; damaged rows are never skipped.
  const history = readResearchNodeBudgetLedger(rows, runId);
  if (history.entries.some((entry) => entry.args.schemaVersion === 2)) {
    const generations = await db.select().from(researchReplanGenerationJobs).where(eq(researchReplanGenerationJobs.runId, runId));
    assertResearchGenerationBudgetLinks(history, generations);
  }
  return { ...(nodeKey === undefined ? history.total : history.nodes.get(nodeKey) ?? emptyUsage()),
    byNode: Object.fromEntries(history.nodes) };
}
