import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  agentRunResearchBindings,
  agentRuns,
  auditLogs,
  projectMembers,
  researchEvalBudgetReservations,
  researchEvalCases,
  researchEvalCaseTraces,
  researchEvalDatasets,
  researchEvalJudgePairs,
  researchEvalMetrics,
  researchEvalModelCalls,
  researchEvalRunCases,
  researchEvalRuns,
  researchProjects
} from "../db/schema.js";
import type { AuditInput } from "./audit.js";
import { buildAuditRecord } from "./audit.js";
import {
  loadResearchEvalRuntimeIdentity,
  RESEARCH_EVAL_CANARY_CANDIDATE_ALIAS,
  RESEARCH_EVAL_CANARY_CASES,
  RESEARCH_EVAL_CANARY_DATASET_VERSION,
  RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH,
  RESEARCH_EVAL_CANARY_JUDGE_ALIAS,
  RESEARCH_EVAL_CANARY_MANIFEST,
  RESEARCH_EVAL_CANARY_MANIFEST_HASH,
  RESEARCH_EVAL_CANARY_PROCESSING_POLICY,
  RESEARCH_EVAL_CANARY_SCHEMA_VERSION,
  researchEvalCanaryVersionBundleHash,
  researchEvalSha256,
  stableResearchEvalJson,
  type ResearchEvalCanaryCaseDefinition,
  type ResearchEvalRuntimeIdentity
} from "./research-eval-canary.js";
import {
  RESEARCH_EVAL_SEED_CASE,
  RESEARCH_EVAL_SEED_CASE_HASH,
  RESEARCH_EVAL_SEED_CASE_KEY,
  RESEARCH_EVAL_SEED_CASE_VERSION,
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH,
  RESEARCH_EVAL_SEED_DATASET_HASH,
  RESEARCH_EVAL_SEED_DATASET_VERSION,
  RESEARCH_EVAL_SEED_FIXTURE_BUNDLE_HASH,
  RESEARCH_EVAL_SEED_FIXTURE_HASH,
  RESEARCH_EVAL_SEED_MANIFEST,
  RESEARCH_EVAL_SEED_PROCESSING_POLICY_VERSION,
  normalizeResearchEvalSeedGoal,
  researchEvalSeedSha256
} from "./research-eval-seed-dataset.js";
import {
  RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS,
  RESEARCH_EVAL_JUDGE_CANARY_CASE,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_KEY,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS,
  RESEARCH_EVAL_JUDGE_CANARY_MANIFEST,
  RESEARCH_EVAL_JUDGE_CANARY_MANIFEST_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_METRIC_DEFINITIONS,
  RESEARCH_EVAL_JUDGE_CANARY_MODEL_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_PROMPT_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_PROVIDER_ALIAS,
  RESEARCH_EVAL_JUDGE_CANARY_RECEIPT_SCHEMA_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_HASH,
  isResearchEvalJudgeCanaryEnvironmentAllowed,
  prepareResearchEvalJudgeCanaryLedger
} from "./research-eval-judge-canary.js";
import {
  assertResearchEvalJudgeCanaryExecutionResult,
  type ResearchEvalJudgeCanaryExecutionResult
} from "./research-eval-judge-canary-executor.js";
import {
  assertResearchEvalTraceModelCallResult,
  createResearchEvalProductTraceInputHash,
  RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION,
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
  RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER,
  RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION,
  type ResearchEvalProductTraceInput,
  type ResearchEvalTraceModelCallResult
} from "./research-eval-model.js";
import {
  deriveResearchEvalSeedMetrics,
  RESEARCH_EVAL_SEED_METRIC_DEFINITIONS
} from "./research-eval-executor.js";
import {
  releaseAllResearchEvalBudgetReservations,
  reserveResearchEvalBudget,
  settleResearchEvalBudget
} from "./research-eval-budget-governor.js";
import { pessimisticallySettleArmedResearchEvalDispatchesAfterRunLock } from "./research-eval-dispatch-guard.js";
import {
  RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION,
  researchEvalResearchBindingHash,
  type ResearchEvalProductLineageReceipt
} from "./research-eval-product-lineage.js";
import { inspectResearchEvalProductLineageWithReader } from "./research-eval-product-lineage-store.js";
import {
  collectAsyncMatchesInOrder,
  DEFAULT_BOUNDED_ASYNC_CONCURRENCY
} from "./bounded-async-collect.js";
import {
  buildResearchEvalProductBatchDataset,
  createResearchEvalProductBatchFixtureHash,
  RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND,
  RESEARCH_EVAL_PRODUCT_BATCH_DATASET_VERSION_BASE,
  RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES,
  RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES,
  RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
  ResearchEvalProductBatchError,
  type ResearchEvalProductBatchBundle,
  type ResearchEvalProductBatchSource
} from "./research-eval-product-batch.js";
import {
  resolveResearchEvalDatasetDescriptor,
  resolveResearchEvalHistoricalDatasetDescriptor,
  ResearchEvalDatasetRegistryError,
  type ResearchEvalDatasetDescriptor
} from "./research-eval-dataset-registry.js";
import {
  assertResearchEvalZeroExternalCapability,
  issueResearchEvalZeroExternalCapability,
  type ResearchEvalZeroExternalCapability,
  type ResearchEvalZeroExternalIdentity
} from "./research-eval-zero-external-capability.js";

export type ResearchEvalRunRow = typeof researchEvalRuns.$inferSelect;
export type ResearchEvalDatasetKind = "canary" | "seed" | "judge_canary" | typeof RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND;
type EvalTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ResearchEvalBudgetCeiling = Pick<ResearchEvalRunRow,
  "maxCandidateCalls" | "maxJudgeCalls" | "maxInputTokens" | "maxOutputTokens" | "maxCostMicros" | "maxWallTimeMs">;

const RESEARCH_EVAL_SEED_PROCESSING_POLICY = RESEARCH_EVAL_SEED_PROCESSING_POLICY_VERSION;
const RESEARCH_EVAL_SEED_JUDGE_ALIAS = "server-rule-evaluator";

type SeedBindingSnapshot = {
  agentRunId: number;
  agentRunPublicId: string;
  bindingVersion: number;
  bindingHash: string;
  goal: string;
  answer: string;
};

type FrozenProductLineageSnapshot = {
  contractVersion: typeof RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION;
  manifestHash: string;
  sourceCount: number;
  claimCount: number;
  evidenceCount: number;
  artifactCount: number;
};

type SeedTraceSnapshot = Pick<SeedBindingSnapshot, "agentRunId" | "bindingVersion" | "bindingHash"> & {
  productLineage: FrozenProductLineageSnapshot | null;
};

export type ProductBatchBindingSnapshot = SeedBindingSnapshot & {
  productLineage: FrozenProductLineageSnapshot;
};

type ProductBatchTraceSnapshot = Pick<ProductBatchBindingSnapshot,
  "agentRunId" | "bindingVersion" | "bindingHash" | "productLineage">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function normalizeResearchEvalProductBatchRunSelection(
  values: readonly string[]
): readonly string[] {
  if (!Array.isArray(values) || values.length < RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES
    || values.length > RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES) {
    throw new ResearchEvalStoreError(
      "conflict",
      `产品批量评测必须选择 ${RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES}–${RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES} 个运行`
    );
  }
  if (values.some((value) => typeof value !== "string" || !UUID.test(value))) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测运行 ID 必须是 UUID");
  }
  const sorted = [...values].sort();
  if (new Set(sorted).size !== sorted.length) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测不能重复选择同一运行");
  }
  return Object.freeze(sorted);
}

type ProductBatchCaseSelection = {
  id: number;
  ordinal: number;
  status: typeof researchEvalRunCases.$inferSelect.status;
};

export function selectResearchEvalProductBatchRunCase(
  cases: readonly ProductBatchCaseSelection[]
): ProductBatchCaseSelection | null {
  const byOrdinal = (left: ProductBatchCaseSelection, right: ProductBatchCaseSelection) => left.ordinal - right.ordinal;
  return [...cases].filter((item) => item.status === "running").sort(byOrdinal)[0]
    ?? [...cases].filter((item) => item.status === "pending").sort(byOrdinal)[0]
    ?? null;
}

export function resolveResearchEvalProductBatchRunOutcome(
  statuses: readonly (typeof researchEvalRunCases.$inferSelect.status)[]
): "progressed" | "completed" | "failed" {
  if (statuses.length === 0) throw new ResearchEvalStoreError("conflict", "产品批量评测用例账本不能为空");
  if (statuses.includes("running")) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测结算后不能残留 running 用例");
  }
  if (statuses.includes("pending")) return "progressed";
  return statuses.every((status) => status === "passed") ? "completed" : "failed";
}

export function alignResearchEvalProductBatchBindingsToCases(
  cases: readonly { fixtureHash: string }[],
  bindings: readonly ProductBatchBindingSnapshot[]
): readonly ProductBatchBindingSnapshot[] {
  const bindingByFixture = new Map(bindings.map((snapshot) => [
    createResearchEvalProductBatchFixtureHash(productBatchSource(snapshot)),
    snapshot
  ]));
  const aligned = cases.map((item) => bindingByFixture.get(item.fixtureHash) ?? null);
  if (cases.length !== bindings.length || bindingByFixture.size !== bindings.length
    || aligned.some((item) => item === null)) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测 fixture 与 trace 映射不完整");
  }
  return Object.freeze(aligned as ProductBatchBindingSnapshot[]);
}

type ProductBatchSafeReportCase = {
  status: typeof researchEvalRunCases.$inferSelect.status;
  trace: { verified: boolean; scope: "infrastructure" | "ledger" | "agent_binding" | "product_lineage" };
  metrics: readonly { evaluatorType: string; name: string; passed: boolean }[];
};

type ProductBatchSafeReportCall = {
  callKind: typeof researchEvalModelCalls.$inferSelect.callKind;
  status: typeof researchEvalModelCalls.$inferSelect.status;
  dispatchState: typeof researchEvalModelCalls.$inferSelect.dispatchState;
  usageSource: typeof researchEvalModelCalls.$inferSelect.usageSource;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
};

export function createResearchEvalProductBatchSafeSummary(input: {
  caseCount: number;
  cases: readonly ProductBatchSafeReportCase[];
  calls: readonly ProductBatchSafeReportCall[];
}) {
  if (!Number.isSafeInteger(input.caseCount) || input.caseCount < RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES
    || input.caseCount > RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES || input.cases.length !== input.caseCount) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测报告 case 数量不自洽");
  }
  if (input.calls.some((call) => call.callKind !== "candidate" || call.dispatchState !== "none"
    || call.usageSource !== "none" || call.inputTokens !== 0 || call.outputTokens !== 0
    || call.costMicros !== 0)) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测零外发调用账本已漂移");
  }
  const scored = input.cases.filter((item) => item.status === "passed" || item.status === "failed");
  const expectedMetrics = new Set(RESEARCH_EVAL_SEED_METRIC_DEFINITIONS
    .map((definition) => `${definition.evaluatorType}:${definition.metricName}`));
  const metricsValid = input.cases.every((item) => {
    if (item.trace.scope !== "product_lineage") return false;
    if (item.status !== "passed" && item.status !== "failed") return item.metrics.length === 0;
    if (!item.trace.verified || item.metrics.length !== RESEARCH_EVAL_SEED_METRIC_DEFINITIONS.length) return false;
    const names = new Set(item.metrics.map((metric) => `${metric.evaluatorType}:${metric.name}`));
    if (names.size !== expectedMetrics.size || [...expectedMetrics].some((name) => !names.has(name))) return false;
    return item.status === "passed"
      ? item.metrics.every((metric) => metric.passed)
      : item.metrics.some((metric) => !metric.passed);
  });
  const succeededCalls = input.calls.filter((call) => call.status === "succeeded").length;
  const runningCalls = input.calls.filter((call) => call.status === "running").length;
  const runningCases = input.cases.filter((item) => item.status === "running").length;
  if (!metricsValid || succeededCalls !== scored.length || runningCalls !== runningCases) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测报告调用、指标或用例聚合不自洽");
  }
  const terminal = input.cases.filter((item) => item.status !== "pending" && item.status !== "running");
  return Object.freeze({
    datasetKind: RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND,
    caseCount: input.caseCount,
    terminalCases: terminal.length,
    passedCases: terminal.filter((item) => item.status === "passed").length,
    failedCases: terminal.filter((item) => item.status !== "passed").length,
    traceVerifiedCases: input.cases.filter((item) => item.trace.verified).length,
    candidateCalls: input.calls.length,
    externalProcessing: false as const,
    externalModelCalls: 0 as const,
    realJudgeCalls: 0 as const,
    goldEligible: false as const,
    original32Coverage: 0 as const,
    usage: Object.freeze({ inputTokens: 0 as const, outputTokens: 0 as const, costMicros: 0 as const })
  });
}

export class ResearchEvalStoreError extends Error {
  constructor(
    public readonly category: "not_found" | "forbidden" | "archived" | "configuration" | "conflict" | "lease_lost",
    message: string
  ) {
    super(message);
    this.name = "ResearchEvalStoreError";
  }
}

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function insertedId(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { insertId?: number } | undefined)?.insertId ?? 0);
  return Number((result as { insertId?: number } | undefined)?.insertId ?? 0);
}

function seedGoalMatches(goal: string): boolean {
  return researchEvalSeedSha256(normalizeResearchEvalSeedGoal(goal))
    === RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH;
}

function frozenProductLineage(receipt: ResearchEvalProductLineageReceipt): FrozenProductLineageSnapshot {
  return {
    contractVersion: receipt.summary.contractVersion,
    manifestHash: receipt.manifestHash,
    sourceCount: receipt.summary.sourceCount,
    claimCount: receipt.summary.claimCount,
    evidenceCount: receipt.summary.evidenceCount,
    artifactCount: receipt.summary.artifactCount
  };
}

function productLineageMatches(
  left: FrozenProductLineageSnapshot,
  right: FrozenProductLineageSnapshot
): boolean {
  return left.contractVersion === right.contractVersion
    && left.manifestHash === right.manifestHash
    && left.sourceCount === right.sourceCount
    && left.claimCount === right.claimCount
    && left.evidenceCount === right.evidenceCount
    && left.artifactCount === right.artifactCount;
}

async function inspectProductLineageInTransaction(
  tx: EvalTransaction,
  input: { projectId: number; agentRunId: number }
): Promise<FrozenProductLineageSnapshot | null> {
  const inspected = await inspectResearchEvalProductLineageWithReader({
    reader: tx,
    projectId: input.projectId,
    agentRunId: input.agentRunId,
    lockRows: true
  });
  return inspected.status === "ready" ? frozenProductLineage(inspected.receipt) : null;
}

async function assertProductLineageCurrent(
  tx: EvalTransaction,
  input: { projectId: number; agentRunId: number; frozen: FrozenProductLineageSnapshot | null }
): Promise<void> {
  if (!input.frozen) return;
  const current = await inspectProductLineageInTransaction(tx, input);
  if (!current || !productLineageMatches(current, input.frozen)) {
    throw new ResearchEvalStoreError("conflict", "科研 Agent 完整产品血缘已变化");
  }
}

function frozenProductLineageFromTrace(trace: Pick<typeof researchEvalCaseTraces.$inferSelect,
  "traceScope" | "lineageContractVersion" | "lineageManifestHash" | "lineageSourceCount"
  | "lineageClaimCount" | "lineageEvidenceCount" | "lineageArtifactCount">): FrozenProductLineageSnapshot | null {
  if (trace.traceScope === "agent_binding") return null;
  if (trace.lineageContractVersion !== RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION
    || trace.lineageManifestHash === null
    || trace.lineageSourceCount === null
    || trace.lineageClaimCount === null
    || trace.lineageEvidenceCount === null
    || trace.lineageArtifactCount === null) {
    throw new ResearchEvalStoreError("conflict", "种子评测完整产品血缘账本不完整");
  }
  return {
    contractVersion: trace.lineageContractVersion,
    manifestHash: trace.lineageManifestHash,
    sourceCount: trace.lineageSourceCount,
    claimCount: trace.lineageClaimCount,
    evidenceCount: trace.lineageEvidenceCount,
    artifactCount: trace.lineageArtifactCount
  };
}

async function lockSeedBinding(tx: EvalTransaction, input: {
  projectId: number;
  actorId: number;
  agentRunPublicId: string;
}): Promise<SeedBindingSnapshot> {
  const [selected] = await tx.select({
    runId: agentRuns.id,
    runPublicId: agentRuns.publicId,
    userId: agentRuns.userId,
    status: agentRuns.status,
    goal: agentRuns.goal,
    answer: agentRuns.answer,
    binding: agentRunResearchBindings
  }).from(agentRuns).innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .where(and(
      eq(agentRuns.publicId, input.agentRunPublicId),
      eq(agentRuns.userId, input.actorId),
      eq(agentRunResearchBindings.projectId, input.projectId)
    )).for("update").limit(1);
  if (!selected) throw new ResearchEvalStoreError("not_found", "可评测科研 Agent 运行不存在");
  if (selected.status !== "completed" && selected.status !== "partial") {
    throw new ResearchEvalStoreError("conflict", "科研 Agent 运行尚未形成可评测终态");
  }
  if (!selected.answer?.trim() || !seedGoalMatches(selected.goal)) {
    throw new ResearchEvalStoreError("conflict", "科研 Agent 运行与产品范围保持种子单例不匹配");
  }
  return {
    agentRunId: selected.runId,
    agentRunPublicId: selected.runPublicId,
    bindingVersion: selected.binding.version,
    bindingHash: researchEvalResearchBindingHash(selected.binding),
    goal: selected.goal,
    answer: selected.answer
  };
}

async function assertSeedBindingCurrent(tx: EvalTransaction, input: {
  projectId: number;
  actorId: number;
  snapshot: Pick<SeedBindingSnapshot, "agentRunId" | "bindingVersion" | "bindingHash">;
}): Promise<SeedBindingSnapshot> {
  const [selected] = await tx.select({
    runId: agentRuns.id,
    runPublicId: agentRuns.publicId,
    userId: agentRuns.userId,
    status: agentRuns.status,
    goal: agentRuns.goal,
    answer: agentRuns.answer,
    binding: agentRunResearchBindings
  }).from(agentRuns).innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .where(and(
      eq(agentRuns.id, input.snapshot.agentRunId),
      eq(agentRuns.userId, input.actorId),
      eq(agentRunResearchBindings.projectId, input.projectId)
    )).for("update").limit(1);
  if (!selected || (selected.status !== "completed" && selected.status !== "partial")
    || !selected.answer?.trim() || !seedGoalMatches(selected.goal)
    || selected.binding.version !== input.snapshot.bindingVersion
    || researchEvalResearchBindingHash(selected.binding) !== input.snapshot.bindingHash) {
    throw new ResearchEvalStoreError("conflict", "科研 Agent 评测绑定已变化");
  }
  return {
    agentRunId: selected.runId,
    agentRunPublicId: selected.runPublicId,
    bindingVersion: selected.binding.version,
    bindingHash: input.snapshot.bindingHash,
    goal: selected.goal,
    answer: selected.answer
  };
}

export async function listEligibleResearchEvalSeedRuns(input: {
  projectId: number;
  actorId: number;
  limit?: number;
}) {
  const rows = await db.select({
    publicId: agentRuns.publicId,
    status: agentRuns.status,
    goal: agentRuns.goal,
    answer: agentRuns.answer,
    createdAt: agentRuns.createdAt
  }).from(agentRuns).innerJoin(agentRunResearchBindings, and(
    eq(agentRunResearchBindings.runId, agentRuns.id),
    eq(agentRunResearchBindings.projectId, input.projectId)
  )).where(and(
    eq(agentRuns.userId, input.actorId),
    or(eq(agentRuns.status, "completed"), eq(agentRuns.status, "partial"))
  )).orderBy(desc(agentRuns.createdAt)).limit(Math.max(1, Math.min(100, input.limit ?? 50)));
  return rows.filter((row) => Boolean(row.answer?.trim()) && seedGoalMatches(row.goal)).map((row) => ({
    publicId: row.publicId,
    status: row.status as "completed" | "partial",
    createdAt: row.createdAt
  }));
}

export async function listEligibleResearchEvalProductBatchRuns(input: {
  projectId: number;
  actorId: number;
  limit?: number;
}) {
  const limit = Math.max(RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES,
    Math.min(RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES, input.limit ?? RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES));
  const rows = await db.select({
    id: agentRuns.id,
    publicId: agentRuns.publicId,
    status: agentRuns.status,
    goal: agentRuns.goal,
    answer: agentRuns.answer,
    createdAt: agentRuns.createdAt
  }).from(agentRuns).innerJoin(agentRunResearchBindings, and(
    eq(agentRunResearchBindings.runId, agentRuns.id),
    eq(agentRunResearchBindings.projectId, input.projectId)
  )).where(and(
    eq(agentRuns.userId, input.actorId),
    or(eq(agentRuns.status, "completed"), eq(agentRuns.status, "partial"))
  )).orderBy(desc(agentRuns.createdAt), desc(agentRuns.id))
    .limit(RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES * 4);
  const candidates = rows.filter((row) => Boolean(row.answer?.trim()) && seedGoalMatches(row.goal));
  return collectAsyncMatchesInOrder(candidates, {
    concurrency: DEFAULT_BOUNDED_ASYNC_CONCURRENCY,
    limit
  }, async (row) => {
    const lineage = await inspectResearchEvalProductLineageWithReader({
      reader: db,
      projectId: input.projectId,
      agentRunId: row.id,
      lockRows: false
    });
    if (lineage.status !== "ready") return null;
    return {
      publicId: row.publicId,
      status: row.status as "completed" | "partial",
      createdAt: row.createdAt,
      productLineageReady: true as const
    };
  });
}

async function lockProjectWriter(tx: EvalTransaction, projectId: number, userId: number) {
  const [row] = await tx.select({
    projectStatus: researchProjects.status,
    projectVersion: researchProjects.version,
    memberRole: projectMembers.role
  }).from(researchProjects).innerJoin(projectMembers, and(
    eq(projectMembers.projectId, researchProjects.id),
    eq(projectMembers.userId, userId)
  )).where(eq(researchProjects.id, projectId)).for("update").limit(1);
  if (!row) throw new ResearchEvalStoreError("not_found", "科研评测项目不存在");
  if (row.projectStatus !== "active") throw new ResearchEvalStoreError("archived", "科研项目已归档");
  if (row.memberRole !== "owner" && row.memberRole !== "editor") {
    throw new ResearchEvalStoreError("forbidden", "当前项目角色无权运行评测");
  }
  return row;
}

function caseDefinitionHash(definition: ResearchEvalCanaryCaseDefinition): string {
  return researchEvalSha256({
    caseKey: definition.caseKey,
    taskKind: definition.taskKind,
    code: definition.code,
    metric: definition.metric,
    tracePolicy: definition.tracePolicy
  });
}

function caseFixtureHash(definition: ResearchEvalCanaryCaseDefinition): string {
  return researchEvalSha256({ code: definition.code, tracePolicy: definition.tracePolicy });
}

async function ensureCanaryDataset(tx: EvalTransaction, input: {
  projectId: number;
  actorId: number;
  identity: ResearchEvalRuntimeIdentity;
}) {
  const [existing] = await tx.select().from(researchEvalDatasets).where(and(
    eq(researchEvalDatasets.projectId, input.projectId),
    eq(researchEvalDatasets.datasetVersion, RESEARCH_EVAL_CANARY_DATASET_VERSION)
  )).for("update").limit(1);
  if (existing) {
    if (existing.status !== "published" || existing.manifestHash !== RESEARCH_EVAL_CANARY_MANIFEST_HASH
      || existing.fixtureBundleHash !== RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH
      || existing.caseCount !== RESEARCH_EVAL_CANARY_CASES.length
      || existing.schemaVersion !== RESEARCH_EVAL_CANARY_SCHEMA_VERSION) {
      throw new ResearchEvalStoreError("conflict", "评测数据集已变化，请由管理员重新发布");
    }
    return existing;
  }
  const now = new Date();
  const created = await tx.insert(researchEvalDatasets).values({
    publicId: randomUUID(),
    projectId: input.projectId,
    name: "科研评测基础设施金丝雀",
    datasetVersion: RESEARCH_EVAL_CANARY_DATASET_VERSION,
    schemaVersion: RESEARCH_EVAL_CANARY_SCHEMA_VERSION,
    maturity: "canary",
    status: "published",
    version: 1,
    manifestHash: RESEARCH_EVAL_CANARY_MANIFEST_HASH,
    manifestDocument: RESEARCH_EVAL_CANARY_MANIFEST,
    fixtureBundleHash: RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH,
    caseCount: RESEARCH_EVAL_CANARY_CASES.length,
    sourceCommit: input.identity.sourceCommit,
    migrationHead: input.identity.migrationHead,
    createdBy: input.actorId,
    publishedBy: input.actorId,
    publishedAt: now
  });
  const datasetId = insertedId(created);
  for (const definition of RESEARCH_EVAL_CANARY_CASES) {
    await tx.insert(researchEvalCases).values({
      publicId: randomUUID(),
      projectId: input.projectId,
      datasetId,
      caseKey: definition.caseKey,
      caseVersion: "1",
      taskKind: definition.taskKind,
      ordinal: definition.ordinal,
      caseHash: caseDefinitionHash(definition),
      fixtureHash: caseFixtureHash(definition),
      definitionDocument: definition
    });
  }
  const [dataset] = await tx.select().from(researchEvalDatasets).where(eq(researchEvalDatasets.id, datasetId)).limit(1);
  if (!dataset) throw new ResearchEvalStoreError("conflict", "评测数据集发布失败");
  return dataset;
}

async function ensureSeedDataset(tx: EvalTransaction, input: {
  projectId: number;
  actorId: number;
  identity: ResearchEvalRuntimeIdentity;
}) {
  const [existing] = await tx.select().from(researchEvalDatasets).where(and(
    eq(researchEvalDatasets.projectId, input.projectId),
    eq(researchEvalDatasets.datasetVersion, RESEARCH_EVAL_SEED_DATASET_VERSION)
  )).for("update").limit(1);
  if (existing) {
    if (existing.status !== "published" || existing.maturity !== "seed"
      || existing.manifestHash !== RESEARCH_EVAL_SEED_DATASET_HASH
      || existing.fixtureBundleHash !== RESEARCH_EVAL_SEED_FIXTURE_BUNDLE_HASH
      || existing.caseCount !== 1 || existing.schemaVersion !== RESEARCH_EVAL_SEED_MANIFEST.schemaVersion) {
      throw new ResearchEvalStoreError("conflict", "种子评测数据集已变化，请由管理员重新发布");
    }
    return existing;
  }
  const now = new Date();
  const created = await tx.insert(researchEvalDatasets).values({
    publicId: randomUUID(),
    projectId: input.projectId,
    name: RESEARCH_EVAL_SEED_MANIFEST.name,
    datasetVersion: RESEARCH_EVAL_SEED_DATASET_VERSION,
    schemaVersion: RESEARCH_EVAL_SEED_MANIFEST.schemaVersion,
    maturity: "seed",
    status: "published",
    version: 1,
    manifestHash: RESEARCH_EVAL_SEED_DATASET_HASH,
    manifestDocument: RESEARCH_EVAL_SEED_MANIFEST,
    fixtureBundleHash: RESEARCH_EVAL_SEED_FIXTURE_BUNDLE_HASH,
    caseCount: 1,
    sourceCommit: input.identity.sourceCommit,
    migrationHead: input.identity.migrationHead,
    createdBy: input.actorId,
    publishedBy: input.actorId,
    publishedAt: now
  });
  const datasetId = insertedId(created);
  await tx.insert(researchEvalCases).values({
    publicId: randomUUID(),
    projectId: input.projectId,
    datasetId,
    caseKey: RESEARCH_EVAL_SEED_CASE_KEY,
    caseVersion: RESEARCH_EVAL_SEED_CASE_VERSION,
    taskKind: RESEARCH_EVAL_SEED_CASE.taskKind,
    ordinal: 0,
    caseHash: RESEARCH_EVAL_SEED_CASE_HASH,
    fixtureHash: RESEARCH_EVAL_SEED_FIXTURE_HASH,
    definitionDocument: RESEARCH_EVAL_SEED_CASE
  });
  const [dataset] = await tx.select().from(researchEvalDatasets).where(eq(researchEvalDatasets.id, datasetId)).limit(1);
  if (!dataset) throw new ResearchEvalStoreError("conflict", "种子评测数据集发布失败");
  return dataset;
}

async function ensureJudgeCanaryDataset(tx: EvalTransaction, input: {
  projectId: number;
  actorId: number;
  identity: ResearchEvalRuntimeIdentity;
}) {
  const [existing] = await tx.select().from(researchEvalDatasets).where(and(
    eq(researchEvalDatasets.projectId, input.projectId),
    eq(researchEvalDatasets.datasetVersion, RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION)
  )).for("update").limit(1);
  if (existing) {
    if (existing.status !== "published" || existing.maturity !== "canary"
      || existing.manifestHash !== RESEARCH_EVAL_JUDGE_CANARY_MANIFEST_HASH
      || existing.fixtureBundleHash !== RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH
      || existing.caseCount !== 1 || existing.schemaVersion !== RESEARCH_EVAL_JUDGE_CANARY_MANIFEST.schemaVersion) {
      throw new ResearchEvalStoreError("conflict", "Judge 账本金丝雀数据集已变化");
    }
    return existing;
  }
  const now = new Date();
  const created = await tx.insert(researchEvalDatasets).values({
    publicId: randomUUID(),
    projectId: input.projectId,
    name: RESEARCH_EVAL_JUDGE_CANARY_MANIFEST.name,
    datasetVersion: RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
    schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_MANIFEST.schemaVersion,
    maturity: "canary",
    status: "published",
    version: 1,
    manifestHash: RESEARCH_EVAL_JUDGE_CANARY_MANIFEST_HASH,
    manifestDocument: RESEARCH_EVAL_JUDGE_CANARY_MANIFEST,
    fixtureBundleHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH,
    caseCount: 1,
    sourceCommit: input.identity.sourceCommit,
    migrationHead: input.identity.migrationHead,
    createdBy: input.actorId,
    publishedBy: input.actorId,
    publishedAt: now
  });
  const datasetId = insertedId(created);
  await tx.insert(researchEvalCases).values({
    publicId: randomUUID(),
    projectId: input.projectId,
    datasetId,
    caseKey: RESEARCH_EVAL_JUDGE_CANARY_CASE_KEY,
    caseVersion: RESEARCH_EVAL_JUDGE_CANARY_CASE_VERSION,
    taskKind: RESEARCH_EVAL_JUDGE_CANARY_CASE.taskKind,
    ordinal: 0,
    caseHash: RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
    fixtureHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
    definitionDocument: RESEARCH_EVAL_JUDGE_CANARY_CASE
  });
  const [dataset] = await tx.select().from(researchEvalDatasets).where(eq(researchEvalDatasets.id, datasetId)).limit(1);
  if (!dataset) throw new ResearchEvalStoreError("conflict", "Judge 账本金丝雀数据集发布失败");
  return dataset;
}

function productBatchSource(snapshot: ProductBatchBindingSnapshot): ResearchEvalProductBatchSource {
  return {
    goal: snapshot.goal,
    answer: snapshot.answer,
    bindingHash: snapshot.bindingHash,
    productLineage: snapshot.productLineage
  };
}

function productBatchCaseRows(cases: readonly typeof researchEvalCases.$inferSelect[]) {
  return cases.map((row) => ({
    caseKey: row.caseKey,
    caseVersion: row.caseVersion,
    taskKind: row.taskKind,
    ordinal: row.ordinal,
    caseHash: row.caseHash,
    fixtureHash: row.fixtureHash,
    definitionDocument: row.definitionDocument
  }));
}

function resolveStoredDatasetDescriptor(input: {
  dataset: typeof researchEvalDatasets.$inferSelect;
  cases: readonly typeof researchEvalCases.$inferSelect[];
  allowRetired?: boolean;
}): ResearchEvalDatasetDescriptor {
  try {
    const resolver = input.allowRetired
      ? resolveResearchEvalHistoricalDatasetDescriptor
      : resolveResearchEvalDatasetDescriptor;
    return resolver({
      dataset: {
        status: input.dataset.status,
        datasetVersion: input.dataset.datasetVersion,
        schemaVersion: input.dataset.schemaVersion,
        maturity: input.dataset.maturity,
        manifestHash: input.dataset.manifestHash,
        manifestDocument: input.dataset.manifestDocument,
        fixtureBundleHash: input.dataset.fixtureBundleHash,
        caseCount: input.dataset.caseCount
      },
      cases: productBatchCaseRows(input.cases)
    });
  } catch (error) {
    if (error instanceof ResearchEvalDatasetRegistryError) {
      throw new ResearchEvalStoreError("conflict", `评测数据集或用例账本已漂移：${error.message}`);
    }
    throw error;
  }
}

async function loadStoredDatasetDescriptor(
  tx: EvalTransaction,
  input: { projectId: number; datasetId: number; lockRows?: boolean; allowRetired?: boolean }
): Promise<ResearchEvalDatasetDescriptor> {
  let datasetQuery = tx.select().from(researchEvalDatasets).where(and(
    eq(researchEvalDatasets.projectId, input.projectId),
    eq(researchEvalDatasets.id, input.datasetId)
  )).limit(1);
  if (input.lockRows) datasetQuery = datasetQuery.for("update") as typeof datasetQuery;
  const [dataset] = await datasetQuery;
  if (!dataset) throw new ResearchEvalStoreError("conflict", "评测数据集账本不存在");
  let casesQuery = tx.select().from(researchEvalCases).where(and(
    eq(researchEvalCases.projectId, input.projectId),
    eq(researchEvalCases.datasetId, input.datasetId)
  )).orderBy(asc(researchEvalCases.ordinal));
  if (input.lockRows) casesQuery = casesQuery.for("update") as typeof casesQuery;
  const cases = await casesQuery;
  return resolveStoredDatasetDescriptor({ dataset, cases, allowRetired: input.allowRetired });
}

async function ensureProductBatchDataset(tx: EvalTransaction, input: {
  projectId: number;
  actorId: number;
  identity: ResearchEvalRuntimeIdentity;
  bundle: Readonly<ResearchEvalProductBatchBundle>;
}) {
  const [existing] = await tx.select().from(researchEvalDatasets).where(and(
    eq(researchEvalDatasets.projectId, input.projectId),
    eq(researchEvalDatasets.datasetVersion, input.bundle.datasetVersion)
  )).for("update").limit(1);
  if (existing) {
    const cases = await tx.select().from(researchEvalCases).where(and(
      eq(researchEvalCases.projectId, input.projectId),
      eq(researchEvalCases.datasetId, existing.id)
    )).orderBy(asc(researchEvalCases.ordinal)).for("update");
    const descriptor = resolveStoredDatasetDescriptor({ dataset: existing, cases });
    if (descriptor.datasetKind !== RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
      || descriptor.datasetHash !== input.bundle.manifestHash
      || descriptor.fixtureBundleHash !== input.bundle.fixtureBundleHash
      || descriptor.datasetVersion !== input.bundle.datasetVersion
      || descriptor.caseCount !== input.bundle.cases.length) {
      throw new ResearchEvalStoreError("conflict", "产品批量评测数据集内容寻址发生冲突");
    }
    return existing;
  }
  const now = new Date();
  const created = await tx.insert(researchEvalDatasets).values({
    publicId: randomUUID(),
    projectId: input.projectId,
    name: input.bundle.manifest.name,
    datasetVersion: input.bundle.datasetVersion,
    schemaVersion: input.bundle.manifest.schemaVersion,
    maturity: "seed",
    status: "published",
    version: 1,
    manifestHash: input.bundle.manifestHash,
    manifestDocument: input.bundle.manifest,
    fixtureBundleHash: input.bundle.fixtureBundleHash,
    caseCount: input.bundle.cases.length,
    sourceCommit: input.identity.sourceCommit,
    migrationHead: input.identity.migrationHead,
    createdBy: input.actorId,
    publishedBy: input.actorId,
    publishedAt: now
  });
  const datasetId = insertedId(created);
  for (const item of input.bundle.cases) {
    await tx.insert(researchEvalCases).values({
      publicId: randomUUID(),
      projectId: input.projectId,
      datasetId,
      caseKey: item.caseKey,
      caseVersion: item.caseVersion,
      taskKind: item.taskKind,
      ordinal: item.ordinal,
      caseHash: item.caseHash,
      fixtureHash: item.fixtureHash,
      definitionDocument: item.definitionDocument
    });
  }
  const [dataset] = await tx.select().from(researchEvalDatasets).where(eq(researchEvalDatasets.id, datasetId)).limit(1);
  if (!dataset) throw new ResearchEvalStoreError("conflict", "产品批量评测数据集发布失败");
  const cases = await tx.select().from(researchEvalCases)
    .where(eq(researchEvalCases.datasetId, datasetId)).orderBy(asc(researchEvalCases.ordinal));
  resolveStoredDatasetDescriptor({ dataset, cases });
  return dataset;
}

async function lockProductBatchBindings(tx: EvalTransaction, input: {
  projectId: number;
  actorId: number;
  agentRunPublicIds: readonly string[];
}): Promise<readonly ProductBatchBindingSnapshot[]> {
  const publicIds = normalizeResearchEvalProductBatchRunSelection(input.agentRunPublicIds);
  const snapshots: ProductBatchBindingSnapshot[] = [];
  for (const agentRunPublicId of publicIds) {
    const binding = await lockSeedBinding(tx, { ...input, agentRunPublicId });
    const productLineage = await inspectProductLineageInTransaction(tx, {
      projectId: input.projectId,
      agentRunId: binding.agentRunId
    });
    if (!productLineage) {
      throw new ResearchEvalStoreError("conflict", "产品批量评测只接受完整 product lineage 运行");
    }
    snapshots.push({ ...binding, productLineage });
  }
  return snapshots;
}

async function lockProductBatchTraceSnapshots(tx: EvalTransaction, input: {
  projectId: number;
  actorId: number;
  snapshots: readonly ProductBatchTraceSnapshot[];
}): Promise<readonly ProductBatchBindingSnapshot[]> {
  if (input.snapshots.length < RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES
    || input.snapshots.length > RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测 trace 数量已漂移");
  }
  const sorted = [...input.snapshots].sort((left, right) => left.agentRunId - right.agentRunId);
  if (new Set(sorted.map((item) => item.agentRunId)).size !== sorted.length
    || new Set(sorted.map((item) => item.bindingHash)).size !== sorted.length) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测 trace 重复");
  }
  const current: ProductBatchBindingSnapshot[] = [];
  for (const snapshot of sorted) {
    const binding = await assertSeedBindingCurrent(tx, {
      projectId: input.projectId,
      actorId: input.actorId,
      snapshot
    });
    await assertProductLineageCurrent(tx, {
      projectId: input.projectId,
      agentRunId: binding.agentRunId,
      frozen: snapshot.productLineage
    });
    current.push({ ...binding, productLineage: snapshot.productLineage });
  }
  return current;
}

function datasetKindFromHash(hash: string): ResearchEvalDatasetKind | null {
  if (hash === RESEARCH_EVAL_CANARY_MANIFEST_HASH) return "canary";
  if (hash === RESEARCH_EVAL_SEED_DATASET_HASH) return "seed";
  if (hash === RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH) return "judge_canary";
  return null;
}

function datasetKindFromRun(row: Pick<ResearchEvalRunRow, "datasetHash" | "processingPolicyVersion">): ResearchEvalDatasetKind | null {
  if (row.processingPolicyVersion === RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION) {
    return RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND;
  }
  return datasetKindFromHash(row.datasetHash);
}

export function describeResearchEvalRunDataset(row: ResearchEvalRunRow) {
  const kind = datasetKindFromRun(row);
  if (kind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND) {
    throw new ResearchEvalStoreError("configuration", "产品批量评测必须从持久化 descriptor 读取");
  }
  if (kind === "seed") return {
    datasetKind: "seed" as const,
    datasetVersion: RESEARCH_EVAL_SEED_DATASET_VERSION,
    maturity: "seed" as const,
    caseCount: 1,
    externalProcessing: false,
    goldEligible: false
  };
  if (kind === "judge_canary") return {
    datasetKind: "judge_canary" as const,
    datasetVersion: RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
    maturity: "canary" as const,
    caseCount: 1,
    externalProcessing: false,
    goldEligible: false
  };
  if (kind !== "canary") throw new ResearchEvalStoreError("configuration", "评测数据集版本不受支持");
  return {
    datasetKind: "canary" as const,
    datasetVersion: RESEARCH_EVAL_CANARY_DATASET_VERSION,
    maturity: "canary" as const,
    caseCount: RESEARCH_EVAL_CANARY_CASES.length,
    externalProcessing: false,
    goldEligible: false
  };
}

function describeDatasetFromDescriptor(
  row: ResearchEvalRunRow,
  descriptor: ResearchEvalDatasetDescriptor
) {
  const kind = datasetKindFromRun(row);
  if (!kind || descriptor.datasetKind !== kind || descriptor.datasetHash !== row.datasetHash
    || descriptor.processingPolicyVersion !== row.processingPolicyVersion
    || descriptor.fixtureBundleHash !== row.fixtureBundleHash) {
    throw new ResearchEvalStoreError("conflict", "评测运行与持久化 dataset descriptor 已漂移");
  }
  return {
    datasetKind: descriptor.datasetKind,
    // 动态 batch 的持久化版本包含 fixture bundle 的内容寻址前缀，只用于
    // 服务端完整性校验。公开 DTO 只返回稳定合同版本，避免跨接口暴露内容指纹。
    datasetVersion: descriptor.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
      ? RESEARCH_EVAL_PRODUCT_BATCH_DATASET_VERSION_BASE
      : descriptor.datasetVersion,
    maturity: descriptor.maturity,
    caseCount: descriptor.caseCount,
    externalProcessing: false as const,
    goldEligible: false as const,
    realJudgeCalls: 0 as const,
    original32Coverage: 0 as const
  };
}

function createResearchEvalRunProgress(
  row: ResearchEvalRunRow,
  descriptor: ResearchEvalDatasetDescriptor,
  statuses: readonly (typeof researchEvalRunCases.$inferSelect.status)[]
) {
  const counts = {
    pending: statuses.filter((status) => status === "pending").length,
    running: statuses.filter((status) => status === "running").length,
    passed: statuses.filter((status) => status === "passed").length,
    failed: statuses.filter((status) => status === "failed").length,
    error: statuses.filter((status) => status === "error").length,
    cancelled: statuses.filter((status) => status === "cancelled").length,
    stale: statuses.filter((status) => status === "stale").length
  };
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
  const terminal = counts.passed + counts.failed + counts.error + counts.cancelled + counts.stale;
  const active = counts.pending + counts.running;
  const runShapeValid = total === descriptor.caseCount && counts.running <= 1
    && (row.status === "running" || counts.running === 0)
    && ((row.status === "queued" || row.status === "running") || active === 0)
    && (row.status !== "completed" || counts.passed === total)
    && (row.status !== "failed" || (active === 0 && counts.passed < total));
  if (!runShapeValid) {
    throw new ResearchEvalStoreError("conflict", "评测运行 progress 状态桶与用例账本不一致");
  }
  return { total, terminal, active, ...counts };
}

export type ResearchEvalRunView = {
  run: ResearchEvalRunRow;
  dataset: ReturnType<typeof describeDatasetFromDescriptor>;
  progress: ReturnType<typeof createResearchEvalRunProgress>;
};

async function loadResearchEvalRunViewsInTransaction(
  tx: EvalTransaction,
  rows: readonly ResearchEvalRunRow[]
): Promise<ResearchEvalRunView[]> {
  if (rows.length === 0) return [];
  const datasetIds = [...new Set(rows.map((row) => row.datasetId))];
  const runIds = rows.map((row) => row.id);
  const datasets = await tx.select().from(researchEvalDatasets)
    .where(inArray(researchEvalDatasets.id, datasetIds));
  const cases = await tx.select().from(researchEvalCases).where(inArray(researchEvalCases.datasetId, datasetIds))
    .orderBy(asc(researchEvalCases.datasetId), asc(researchEvalCases.ordinal));
  const runCases = await tx.select({ evalRunId: researchEvalRunCases.evalRunId, status: researchEvalRunCases.status })
    .from(researchEvalRunCases).where(inArray(researchEvalRunCases.evalRunId, runIds));
  const datasetById = new Map(datasets.map((dataset) => [dataset.id, dataset]));
  const casesByDatasetId = new Map<number, Array<typeof researchEvalCases.$inferSelect>>();
  for (const item of cases) {
    const grouped = casesByDatasetId.get(item.datasetId) ?? [];
    grouped.push(item);
    casesByDatasetId.set(item.datasetId, grouped);
  }
  const statusesByRunId = new Map<number, Array<typeof researchEvalRunCases.$inferSelect.status>>();
  for (const item of runCases) {
    const grouped = statusesByRunId.get(item.evalRunId) ?? [];
    grouped.push(item.status);
    statusesByRunId.set(item.evalRunId, grouped);
  }
  return rows.map((row) => {
    const dataset = datasetById.get(row.datasetId);
    if (!dataset || dataset.projectId !== row.projectId) {
      throw new ResearchEvalStoreError("conflict", "评测运行 dataset 血缘不存在");
    }
    const descriptor = resolveStoredDatasetDescriptor({
      dataset,
      cases: casesByDatasetId.get(row.datasetId) ?? [],
      allowRetired: row.status !== "queued" && row.status !== "running"
    });
    return {
      run: row,
      dataset: describeDatasetFromDescriptor(row, descriptor),
      progress: createResearchEvalRunProgress(row, descriptor, statusesByRunId.get(row.id) ?? [])
    };
  });
}

export async function listResearchEvalRunViews(projectId: number, limit = 50): Promise<ResearchEvalRunView[]> {
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(researchEvalRuns).where(eq(researchEvalRuns.projectId, projectId))
      .orderBy(desc(researchEvalRuns.createdAt)).limit(limit);
    return loadResearchEvalRunViewsInTransaction(tx, rows);
  });
}

export async function findResearchEvalRunView(
  projectId: number,
  publicId: string
): Promise<ResearchEvalRunView | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(researchEvalRuns).where(and(
      eq(researchEvalRuns.projectId, projectId),
      eq(researchEvalRuns.publicId, publicId)
    )).limit(1);
    if (!row) return null;
    return (await loadResearchEvalRunViewsInTransaction(tx, [row]))[0] ?? null;
  });
}

function runRequestHash(input: {
  projectId: number;
  datasetHash: string;
  identity: ResearchEvalRuntimeIdentity;
  datasetKind: ResearchEvalDatasetKind;
  agentRunPublicId?: string;
  retryOf?: string;
  budgetCeiling: ResearchEvalBudgetCeiling;
}) {
  return researchEvalSha256({
    projectId: input.projectId,
    datasetHash: input.datasetHash,
    datasetKind: input.datasetKind,
    versionBundleHash: input.datasetKind === "canary"
      ? researchEvalCanaryVersionBundleHash(input.identity)
      : researchEvalSha256({
        datasetHash: input.datasetHash,
        sourceCommit: input.identity.sourceCommit,
        migrationHead: input.identity.migrationHead,
        runtimeImageDigest: input.identity.runtimeImageDigest,
        processingPolicyVersion: input.datasetKind === "seed"
          ? RESEARCH_EVAL_SEED_PROCESSING_POLICY
          : input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
            ? RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION
            : RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION
      }),
    processingPolicyVersion: input.datasetKind === "canary"
      ? RESEARCH_EVAL_CANARY_PROCESSING_POLICY
      : input.datasetKind === "seed"
        ? RESEARCH_EVAL_SEED_PROCESSING_POLICY
        : input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
          ? RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION
          : RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION,
    agentRunPublicId: input.agentRunPublicId ?? null,
    retryOf: input.retryOf ?? null,
    budgetCeiling: input.budgetCeiling
  });
}

function initialBudgetCeiling(datasetKind: ResearchEvalDatasetKind, caseCount = 1): ResearchEvalBudgetCeiling {
  const productBatch = datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND;
  const productAttempts = productBatch ? caseCount * 2 : 1;
  return {
    maxCandidateCalls: productAttempts,
    maxJudgeCalls: 2,
    maxInputTokens: productBatch ? 8_192 * productAttempts
      : datasetKind === "seed" ? 8_192 : datasetKind === "judge_canary" ? 3 : 1,
    maxOutputTokens: productBatch ? 2_048 * productAttempts
      : datasetKind === "seed" ? 2_048 : datasetKind === "judge_canary" ? 3 : 1,
    maxCostMicros: productBatch ? 1_000_000 * productAttempts
      : datasetKind === "seed" ? 1_000_000 : datasetKind === "judge_canary" ? 3 : 1,
    maxWallTimeMs: productBatch ? 120_000 * productAttempts
      : datasetKind === "seed" ? 120_000 : 60_000
  };
}

function remainingRetryBudget(source: ResearchEvalRunRow, minimumCandidateCalls = 1): ResearchEvalBudgetCeiling {
  const remaining = {
    maxCandidateCalls: source.maxCandidateCalls - source.usedCandidateCalls,
    maxJudgeCalls: source.maxJudgeCalls - source.usedJudgeCalls,
    maxInputTokens: source.maxInputTokens - source.usedInputTokens,
    maxOutputTokens: source.maxOutputTokens - source.usedOutputTokens,
    maxCostMicros: source.maxCostMicros - source.usedCostMicros,
    maxWallTimeMs: source.maxWallTimeMs - source.activeWallTimeMs
  };
  if (remaining.maxCandidateCalls < minimumCandidateCalls || remaining.maxJudgeCalls < 2
    || remaining.maxInputTokens < 1 || remaining.maxOutputTokens < 1
    || remaining.maxCostMicros < 1 || remaining.maxWallTimeMs < 1_000) {
    throw new ResearchEvalStoreError("conflict", "评测重试血缘的剩余额度不足");
  }
  return remaining;
}

async function createRunInTransaction(tx: EvalTransaction, input: {
  projectId: number;
  actorId: number;
  requestKey: string;
  identity: ResearchEvalRuntimeIdentity;
  datasetKind: ResearchEvalDatasetKind;
  agentRunPublicId?: string;
  agentRunPublicIds?: readonly string[];
  seedTraceSnapshot?: SeedTraceSnapshot;
  productBatchTraceSnapshots?: readonly ProductBatchTraceSnapshot[];
  expectedDatasetHash?: string;
  retryOf?: string;
  retryOfRunId?: number;
  budgetCeiling?: ResearchEvalBudgetCeiling;
  audit: AuditInput;
}) {
  if (input.datasetKind === "judge_canary" && !isResearchEvalJudgeCanaryEnvironmentAllowed()) {
    throw new ResearchEvalStoreError("configuration", "Judge 账本金丝雀仅允许本地零外发环境");
  }
  await lockProjectWriter(tx, input.projectId, input.actorId);
  let productBatchBindings: readonly ProductBatchBindingSnapshot[] = [];
  let productBatchBundle: Readonly<ResearchEvalProductBatchBundle> | null = null;
  if (input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND) {
    productBatchBindings = input.productBatchTraceSnapshots
      ? await lockProductBatchTraceSnapshots(tx, {
        projectId: input.projectId,
        actorId: input.actorId,
        snapshots: input.productBatchTraceSnapshots
      })
      : await lockProductBatchBindings(tx, {
        projectId: input.projectId,
        actorId: input.actorId,
        agentRunPublicIds: input.agentRunPublicIds ?? []
      });
    try {
      productBatchBundle = buildResearchEvalProductBatchDataset(productBatchBindings.map(productBatchSource));
    } catch (error) {
      if (error instanceof ResearchEvalProductBatchError) {
        throw new ResearchEvalStoreError("conflict", "产品批量评测来源不符合冻结数据集合同");
      }
      throw error;
    }
    if (input.expectedDatasetHash && productBatchBundle.manifestHash !== input.expectedDatasetHash) {
      throw new ResearchEvalStoreError("conflict", "产品批量评测重试来源已漂移");
    }
  }
  const dataset = input.datasetKind === "seed"
    ? await ensureSeedDataset(tx, input)
    : input.datasetKind === "judge_canary"
      ? await ensureJudgeCanaryDataset(tx, input)
      : input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND && productBatchBundle
        ? await ensureProductBatchDataset(tx, { ...input, bundle: productBatchBundle })
        : await ensureCanaryDataset(tx, input);
  const budgetCeiling = input.budgetCeiling ?? initialBudgetCeiling(input.datasetKind, dataset.caseCount);
  const requestHash = runRequestHash({
    projectId: input.projectId,
    datasetHash: dataset.manifestHash,
    identity: input.identity,
    datasetKind: input.datasetKind,
    agentRunPublicId: input.datasetKind === "seed" ? input.agentRunPublicId : undefined,
    retryOf: input.retryOf,
    budgetCeiling
  });
  const [existing] = await tx.select().from(researchEvalRuns).where(and(
    eq(researchEvalRuns.createdBy, input.actorId),
    eq(researchEvalRuns.requestKey, input.requestKey)
  )).for("update").limit(1);
  if (existing) {
    if (existing.projectId !== input.projectId || existing.requestHash !== requestHash) {
      throw new ResearchEvalStoreError("conflict", "评测请求键已用于不同请求");
    }
    return { run: existing, replayed: true };
  }
  if (input.retryOfRunId !== undefined) {
    const [existingRetry] = await tx.select({ publicId: researchEvalRuns.publicId })
      .from(researchEvalRuns)
      .where(eq(researchEvalRuns.retryOfRunId, input.retryOfRunId))
      .for("update")
      .limit(1);
    if (existingRetry) {
      throw new ResearchEvalStoreError("conflict", "该评测运行已创建过重试；请继续使用既有重试运行");
    }
  }
  let seedBinding: SeedBindingSnapshot | null = null;
  let productLineage: FrozenProductLineageSnapshot | null = null;
  if (input.datasetKind === "seed") {
    seedBinding = input.seedTraceSnapshot
      ? await assertSeedBindingCurrent(tx, {
        projectId: input.projectId,
        actorId: input.actorId,
        snapshot: input.seedTraceSnapshot
      })
      : await lockSeedBinding(tx, {
        projectId: input.projectId,
        actorId: input.actorId,
        agentRunPublicId: input.agentRunPublicId ?? ""
      });
    if (input.seedTraceSnapshot) {
      await assertProductLineageCurrent(tx, {
        projectId: input.projectId,
        agentRunId: seedBinding.agentRunId,
        frozen: input.seedTraceSnapshot.productLineage
      });
      productLineage = input.seedTraceSnapshot.productLineage;
    } else {
      productLineage = await inspectProductLineageInTransaction(tx, {
        projectId: input.projectId,
        agentRunId: seedBinding.agentRunId
      });
    }
  }
  if (input.datasetKind === "seed" || input.datasetKind === "judge_canary"
    || input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND) {
    const activeDatasetScope = input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
      ? eq(researchEvalRuns.processingPolicyVersion, RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION)
      : eq(researchEvalRuns.datasetId, dataset.id);
    const [active] = await tx.select({ publicId: researchEvalRuns.publicId })
      .from(researchEvalRuns).where(and(
        eq(researchEvalRuns.projectId, input.projectId),
        activeDatasetScope,
        or(eq(researchEvalRuns.status, "queued"), eq(researchEvalRuns.status, "running"))
      )).for("update").limit(1);
    if (active) throw new ResearchEvalStoreError("conflict", input.datasetKind === "seed"
      ? "该项目已有运行中的种子评测"
      : input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
        ? "该项目已有运行中的同批产品评测"
        : "该项目已有运行中的 Judge 账本金丝雀");
  }
  const now = new Date();
  const publicId = randomUUID();
  const created = await tx.insert(researchEvalRuns).values({
    publicId,
    projectId: input.projectId,
    datasetId: dataset.id,
    datasetHash: dataset.manifestHash,
    status: "queued",
    phase: "prepare",
    version: 1,
    requestKey: input.requestKey,
    requestHash,
    retryOfRunId: input.retryOfRunId,
    candidateModelAlias: input.datasetKind === "seed" || input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
      ? RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS
      : input.datasetKind === "judge_canary"
        ? RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS : RESEARCH_EVAL_CANARY_CANDIDATE_ALIAS,
    judgeModelAlias: input.datasetKind === "seed" || input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
      ? RESEARCH_EVAL_SEED_JUDGE_ALIAS
      : input.datasetKind === "judge_canary"
        ? RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS : RESEARCH_EVAL_CANARY_JUDGE_ALIAS,
    processingPolicyVersion: input.datasetKind === "seed"
      ? RESEARCH_EVAL_SEED_PROCESSING_POLICY
      : input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
        ? RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION
      : input.datasetKind === "judge_canary"
        ? RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION : RESEARCH_EVAL_CANARY_PROCESSING_POLICY,
    versionBundleHash: input.datasetKind === "canary"
      ? researchEvalCanaryVersionBundleHash(input.identity)
      : researchEvalSha256({
        datasetHash: dataset.manifestHash,
        sourceCommit: input.identity.sourceCommit,
        migrationHead: input.identity.migrationHead,
        runtimeImageDigest: input.identity.runtimeImageDigest,
        processingPolicyVersion: input.datasetKind === "seed"
          ? RESEARCH_EVAL_SEED_PROCESSING_POLICY
          : input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
            ? RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION
            : RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION
      }),
    fixtureBundleHash: dataset.fixtureBundleHash,
    sourceCommit: input.identity.sourceCommit,
    migrationHead: input.identity.migrationHead,
    runtimeImageDigest: input.identity.runtimeImageDigest,
    confirmedBy: input.actorId,
    candidateConfirmedAt: now,
    judgeConfirmedAt: now,
    ...budgetCeiling,
    createdBy: input.actorId,
    // queued means immediately claimable. DATETIME(0) rounds sub-second values,
    // so persisting new Date() here can make a newly committed run look up to one
    // second in the future. NULL is the canonical "ready now" value; non-null is
    // reserved for an intentional backoff.
    nextAttemptAt: null
  });
  const runId = insertedId(created);
  const cases = await tx.select().from(researchEvalCases)
    .where(and(eq(researchEvalCases.projectId, input.projectId), eq(researchEvalCases.datasetId, dataset.id)))
    .orderBy(asc(researchEvalCases.ordinal));
  if (cases.length !== dataset.caseCount) {
    throw new ResearchEvalStoreError("conflict", "评测用例账本不完整");
  }
  const alignedProductBatchBindings = input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
    ? alignResearchEvalProductBatchBindingsToCases(cases, productBatchBindings) : [];
  for (let caseIndex = 0; caseIndex < cases.length; caseIndex += 1) {
    const evalCase = cases[caseIndex]!;
    const createdCase = await tx.insert(researchEvalRunCases).values({
      publicId: randomUUID(),
      projectId: input.projectId,
      datasetId: dataset.id,
      evalRunId: runId,
      evalCaseId: evalCase.id,
      status: "pending",
      version: 1,
      attempt: 0,
      maxAttempts: 2,
      definitionHash: evalCase.caseHash
    });
    const productBatchBinding = alignedProductBatchBindings[caseIndex] ?? null;
    const tracedBinding: SeedBindingSnapshot | ProductBatchBindingSnapshot | null = seedBinding ?? productBatchBinding;
    const tracedProductLineage: FrozenProductLineageSnapshot | null = seedBinding
      ? productLineage : productBatchBinding?.productLineage ?? null;
    if (input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND && !tracedBinding) {
      throw new ResearchEvalStoreError("conflict", "产品批量评测 fixture 与 trace 映射不完整");
    }
    if (tracedBinding) {
      await tx.insert(researchEvalCaseTraces).values({
        projectId: input.projectId,
        evalRunId: runId,
        runCaseId: insertedId(createdCase),
        agentRunId: tracedBinding.agentRunId,
        bindingVersion: tracedBinding.bindingVersion,
        bindingHash: tracedBinding.bindingHash,
        traceScope: tracedProductLineage ? "product_lineage" : "agent_binding",
        lineageContractVersion: tracedProductLineage?.contractVersion ?? null,
        lineageManifestHash: tracedProductLineage?.manifestHash ?? null,
        lineageSourceCount: tracedProductLineage?.sourceCount ?? null,
        lineageClaimCount: tracedProductLineage?.claimCount ?? null,
        lineageEvidenceCount: tracedProductLineage?.evidenceCount ?? null,
        lineageArtifactCount: tracedProductLineage?.artifactCount ?? null,
        verifiedAt: now
      });
    }
  }
  await tx.insert(auditLogs).values({
    ...buildAuditRecord(input.audit),
    targetId: publicId,
    afterValue: {
      datasetVersion: dataset.datasetVersion,
      maturity: input.datasetKind === "seed" || input.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
        ? "seed" : "canary",
      datasetKind: input.datasetKind,
      externalProcessing: false,
      caseCount: cases.length,
      budgetCeiling,
      ...(input.retryOf ? { retryOf: input.retryOf } : {})
    }
  });
  const [run] = await tx.select().from(researchEvalRuns).where(eq(researchEvalRuns.id, runId)).limit(1);
  if (!run) throw new ResearchEvalStoreError("conflict", "评测运行创建失败");
  return { run, replayed: false };
}

export async function createOrReuseResearchEvalRun(input: {
  projectId: number;
  actorId: number;
  requestKey: string;
  datasetKind?: ResearchEvalDatasetKind;
  agentRunPublicId?: string;
  agentRunPublicIds?: readonly string[];
  audit: AuditInput;
  environment?: NodeJS.ProcessEnv;
}) {
  const identity = loadResearchEvalRuntimeIdentity(input.environment);
  return db.transaction((tx) => createRunInTransaction(tx, {
    ...input,
    identity,
    datasetKind: input.datasetKind ?? "canary"
  }));
}

export async function retryResearchEvalRun(input: {
  projectId: number;
  runPublicId: string;
  expectedVersion: number;
  actorId: number;
  requestKey: string;
  audit: AuditInput;
  environment?: NodeJS.ProcessEnv;
}) {
  const identity = loadResearchEvalRuntimeIdentity(input.environment);
  return db.transaction(async (tx) => {
    await lockProjectWriter(tx, input.projectId, input.actorId);
    const [source] = await tx.select().from(researchEvalRuns).where(and(
      eq(researchEvalRuns.projectId, input.projectId),
      eq(researchEvalRuns.publicId, input.runPublicId)
    )).for("update").limit(1);
    if (!source) throw new ResearchEvalStoreError("not_found", "评测运行不存在");
    if (source.version !== input.expectedVersion || (source.status !== "failed" && source.status !== "cancelled" && source.status !== "stale")) {
      throw new ResearchEvalStoreError("conflict", "评测运行状态已变化");
    }
    const sourceKind = datasetKindFromRun(source);
    if (!sourceKind) throw new ResearchEvalStoreError("conflict", "评测数据集版本不受支持");
    let agentRunPublicId: string | undefined;
    let seedTraceSnapshot: SeedTraceSnapshot | undefined;
    let productBatchTraceSnapshots: readonly ProductBatchTraceSnapshot[] | undefined;
    let productBatchCaseCount = 1;
    if (sourceKind === "seed") {
      const [trace] = await tx.select({
        agentRunId: researchEvalCaseTraces.agentRunId,
        bindingVersion: researchEvalCaseTraces.bindingVersion,
        bindingHash: researchEvalCaseTraces.bindingHash,
        traceScope: researchEvalCaseTraces.traceScope,
        lineageContractVersion: researchEvalCaseTraces.lineageContractVersion,
        lineageManifestHash: researchEvalCaseTraces.lineageManifestHash,
        lineageSourceCount: researchEvalCaseTraces.lineageSourceCount,
        lineageClaimCount: researchEvalCaseTraces.lineageClaimCount,
        lineageEvidenceCount: researchEvalCaseTraces.lineageEvidenceCount,
        lineageArtifactCount: researchEvalCaseTraces.lineageArtifactCount,
        publicId: agentRuns.publicId
      })
        .from(researchEvalCaseTraces)
        .innerJoin(agentRuns, eq(agentRuns.id, researchEvalCaseTraces.agentRunId))
        .where(eq(researchEvalCaseTraces.evalRunId, source.id)).limit(1);
      if (!trace) throw new ResearchEvalStoreError("conflict", "种子评测追踪不存在");
      agentRunPublicId = trace.publicId;
      seedTraceSnapshot = {
        agentRunId: trace.agentRunId,
        bindingVersion: trace.bindingVersion,
        bindingHash: trace.bindingHash,
        productLineage: frozenProductLineageFromTrace(trace)
      };
    }
    if (sourceKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND) {
      const descriptor = await loadStoredDatasetDescriptor(tx, {
        projectId: source.projectId,
        datasetId: source.datasetId,
        lockRows: true
      });
      if (descriptor.datasetKind !== RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
        || descriptor.datasetHash !== source.datasetHash
        || descriptor.fixtureBundleHash !== source.fixtureBundleHash
        || descriptor.processingPolicyVersion !== source.processingPolicyVersion) {
        throw new ResearchEvalStoreError("conflict", "产品批量评测重试数据集已漂移");
      }
      const traces = await tx.select({
        agentRunId: researchEvalCaseTraces.agentRunId,
        bindingVersion: researchEvalCaseTraces.bindingVersion,
        bindingHash: researchEvalCaseTraces.bindingHash,
        traceScope: researchEvalCaseTraces.traceScope,
        lineageContractVersion: researchEvalCaseTraces.lineageContractVersion,
        lineageManifestHash: researchEvalCaseTraces.lineageManifestHash,
        lineageSourceCount: researchEvalCaseTraces.lineageSourceCount,
        lineageClaimCount: researchEvalCaseTraces.lineageClaimCount,
        lineageEvidenceCount: researchEvalCaseTraces.lineageEvidenceCount,
        lineageArtifactCount: researchEvalCaseTraces.lineageArtifactCount,
        ordinal: researchEvalCases.ordinal
      }).from(researchEvalCaseTraces).innerJoin(researchEvalRunCases, and(
        eq(researchEvalRunCases.projectId, researchEvalCaseTraces.projectId),
        eq(researchEvalRunCases.evalRunId, researchEvalCaseTraces.evalRunId),
        eq(researchEvalRunCases.id, researchEvalCaseTraces.runCaseId)
      )).innerJoin(researchEvalCases, and(
        eq(researchEvalCases.projectId, researchEvalRunCases.projectId),
        eq(researchEvalCases.datasetId, researchEvalRunCases.datasetId),
        eq(researchEvalCases.id, researchEvalRunCases.evalCaseId)
      )).where(eq(researchEvalCaseTraces.evalRunId, source.id))
        .orderBy(asc(researchEvalCases.ordinal)).for("update");
      if (traces.length !== descriptor.caseCount) {
        throw new ResearchEvalStoreError("conflict", "产品批量评测重试 trace 账本不完整");
      }
      productBatchTraceSnapshots = traces.map((trace) => {
        const productLineage = frozenProductLineageFromTrace(trace);
        if (!productLineage) {
          throw new ResearchEvalStoreError("conflict", "产品批量评测重试缺少完整 product lineage");
        }
        return {
          agentRunId: trace.agentRunId,
          bindingVersion: trace.bindingVersion,
          bindingHash: trace.bindingHash,
          productLineage
        };
      });
      productBatchCaseCount = descriptor.caseCount;
    }
    return createRunInTransaction(tx, {
      projectId: input.projectId,
      actorId: input.actorId,
      requestKey: input.requestKey,
      identity,
      datasetKind: sourceKind,
      agentRunPublicId,
      seedTraceSnapshot,
      productBatchTraceSnapshots,
      expectedDatasetHash: sourceKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
        ? source.datasetHash : undefined,
      retryOf: source.publicId,
      retryOfRunId: source.id,
      budgetCeiling: remainingRetryBudget(source, productBatchCaseCount),
      audit: input.audit
    });
  });
}

export async function listResearchEvalRuns(projectId: number, limit = 50) {
  return db.select().from(researchEvalRuns).where(eq(researchEvalRuns.projectId, projectId))
    .orderBy(desc(researchEvalRuns.createdAt)).limit(limit);
}

export async function findResearchEvalRun(projectId: number, publicId: string) {
  const [row] = await db.select().from(researchEvalRuns).where(and(
    eq(researchEvalRuns.projectId, projectId),
    eq(researchEvalRuns.publicId, publicId)
  )).limit(1);
  return row ?? null;
}

async function terminalizePendingJudgePairs(
  tx: EvalTransaction,
  input: { runId: number; status: "error" | "stale"; reason: string; completedAt: Date }
) {
  const pairs = await tx.select().from(researchEvalJudgePairs).where(and(
    eq(researchEvalJudgePairs.evalRunId, input.runId),
    eq(researchEvalJudgePairs.status, "pending")
  )).for("update");
  for (const pair of pairs) {
    const resultHash = researchEvalSha256({
      schema: "research-eval-judge-pair-terminal.v1",
      pairPublicId: pair.publicId,
      status: input.status,
      reason: input.reason.slice(0, 64)
    });
    const updated = await tx.update(researchEvalJudgePairs).set({
      status: input.status,
      outcome: null,
      resultHash,
      completedAt: input.completedAt
    }).where(and(
      eq(researchEvalJudgePairs.id, pair.id),
      eq(researchEvalJudgePairs.status, "pending")
    ));
    if (affectedRows(updated) !== 1) throw new ResearchEvalStoreError("conflict", "Judge 评审对状态已变化");
  }
}

async function failExpiredRunWithUnknownDispatch(
  tx: EvalTransaction,
  run: ResearchEvalRunRow,
  now: Date
): Promise<boolean> {
  const unknownCount = await pessimisticallySettleArmedResearchEvalDispatchesAfterRunLock(tx, run, now);
  if (unknownCount === 0) return false;
  await releaseAllResearchEvalBudgetReservations(tx, { runId: run.id, settledAt: now });
  await terminalizePendingJudgePairs(tx, {
    runId: run.id,
    status: "error",
    reason: "dispatch_unknown",
    completedAt: now
  });
  await tx.update(researchEvalModelCalls).set({
    status: "failed",
    errorCategory: "dispatch_unknown",
    completedAt: now
  }).where(and(
    eq(researchEvalModelCalls.evalRunId, run.id),
    or(eq(researchEvalModelCalls.status, "pending"), eq(researchEvalModelCalls.status, "running"))
  ));
  await tx.update(researchEvalRunCases).set({
    status: "error",
    failureCode: "dispatch_unknown",
    completedAt: now,
    version: sql`${researchEvalRunCases.version} + 1`
  }).where(and(
    eq(researchEvalRunCases.evalRunId, run.id),
    or(eq(researchEvalRunCases.status, "pending"), eq(researchEvalRunCases.status, "running"))
  ));
  const updated = await tx.update(researchEvalRuns).set({
    status: "failed",
    phase: "report",
    errorCategory: "dispatch_unknown",
    completedAt: now,
    leaseOwner: null,
    leaseExpiresAt: null,
    heartbeatAt: now,
    nextAttemptAt: null,
    version: run.version + 1
  }).where(and(
    eq(researchEvalRuns.id, run.id),
    eq(researchEvalRuns.version, run.version),
    eq(researchEvalRuns.status, "running")
  ));
  if (affectedRows(updated) !== 1) throw new ResearchEvalStoreError("conflict", "未知外发运行状态已变化");
  await tx.insert(auditLogs).values({
    actorId: null,
    actorRole: "system",
    action: "research_eval.dispatch_unknown",
    targetType: "research_eval_run",
    targetId: run.publicId,
    afterValue: { status: "failed", failureCode: "dispatch_unknown", unknownDispatches: unknownCount },
    outcome: "failure",
    reason: "dispatch_unknown"
  });
  return true;
}

export async function cancelResearchEvalRun(input: {
  projectId: number;
  runPublicId: string;
  expectedVersion: number;
  actorId: number;
  audit: AuditInput;
}) {
  return db.transaction(async (tx) => {
    await lockProjectWriter(tx, input.projectId, input.actorId);
    const [run] = await tx.select().from(researchEvalRuns).where(and(
      eq(researchEvalRuns.projectId, input.projectId),
      eq(researchEvalRuns.publicId, input.runPublicId)
    )).for("update").limit(1);
    if (!run) throw new ResearchEvalStoreError("not_found", "评测运行不存在");
    if (run.version !== input.expectedVersion || (run.status !== "queued" && run.status !== "running")) {
      throw new ResearchEvalStoreError("conflict", "评测运行状态已变化");
    }
    const now = new Date();
    await pessimisticallySettleArmedResearchEvalDispatchesAfterRunLock(tx, run, now);
    await releaseAllResearchEvalBudgetReservations(tx, { runId: run.id, settledAt: now });
    await terminalizePendingJudgePairs(tx, {
      runId: run.id,
      status: "stale",
      reason: "cancelled_by_user",
      completedAt: now
    });
    await tx.update(researchEvalModelCalls).set({
      status: "cancelled",
      errorCategory: "cancelled_by_user",
      completedAt: now
    }).where(and(
      eq(researchEvalModelCalls.evalRunId, run.id),
      or(eq(researchEvalModelCalls.status, "pending"), eq(researchEvalModelCalls.status, "running"))
    ));
    await tx.update(researchEvalRunCases).set({ status: "cancelled", completedAt: now, version: sql`${researchEvalRunCases.version} + 1` })
      .where(and(
        eq(researchEvalRunCases.evalRunId, run.id),
        or(eq(researchEvalRunCases.status, "pending"), eq(researchEvalRunCases.status, "running"))
      ));
    const updated = await tx.update(researchEvalRuns).set({
      status: "cancelled",
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: now,
      completedAt: now,
      nextAttemptAt: null,
      version: run.version + 1
    }).where(and(eq(researchEvalRuns.id, run.id), eq(researchEvalRuns.version, run.version)));
    if (affectedRows(updated) !== 1) throw new ResearchEvalStoreError("conflict", "评测运行状态已变化");
    await tx.insert(auditLogs).values({ ...buildAuditRecord(input.audit), targetId: run.publicId });
    const [result] = await tx.select().from(researchEvalRuns).where(eq(researchEvalRuns.id, run.id)).limit(1);
    return result!;
  });
}

async function markResearchEvalRunStale(tx: EvalTransaction, run: ResearchEvalRunRow, failureCode: string, now = new Date()) {
  await pessimisticallySettleArmedResearchEvalDispatchesAfterRunLock(tx, run, now);
  await releaseAllResearchEvalBudgetReservations(tx, { runId: run.id, settledAt: now });
  await terminalizePendingJudgePairs(tx, {
    runId: run.id,
    status: "stale",
    reason: failureCode,
    completedAt: now
  });
  await tx.update(researchEvalModelCalls).set({
    status: "stale",
    errorCategory: failureCode.slice(0, 64),
    completedAt: now
  }).where(and(
    eq(researchEvalModelCalls.evalRunId, run.id),
    or(eq(researchEvalModelCalls.status, "pending"), eq(researchEvalModelCalls.status, "running"))
  ));
  await tx.update(researchEvalRunCases).set({
    status: "stale",
    failureCode,
    completedAt: now,
    version: sql`${researchEvalRunCases.version} + 1`
  }).where(and(
    eq(researchEvalRunCases.evalRunId, run.id),
    or(eq(researchEvalRunCases.status, "pending"), eq(researchEvalRunCases.status, "running"))
  ));
  const updated = await tx.update(researchEvalRuns).set({
    status: "stale",
    phase: "report",
    errorCategory: failureCode.slice(0, 64),
    completedAt: now,
    leaseOwner: null,
    leaseExpiresAt: null,
    heartbeatAt: now,
    nextAttemptAt: null,
    version: run.version + 1
  }).where(and(
    eq(researchEvalRuns.id, run.id),
    eq(researchEvalRuns.version, run.version),
    or(eq(researchEvalRuns.status, "queued"), eq(researchEvalRuns.status, "running"))
  ));
  return affectedRows(updated) === 1;
}

export async function claimResearchEvalRun(
  owner: string,
  leaseMs = 30_000,
  target?: Readonly<{ projectId: number; runPublicId: string }>
) {
  const databaseNow = sql`CURRENT_TIMESTAMP`;
  // The first candidate query is intentionally cheap and outside the
  // transaction. Multiple workers may observe the same row. After the winner
  // claims it, losers continue to the next eligible row instead of returning
  // idle while work remains. The bounded loop also drains stale ACL/dataset rows.
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const [candidate] = await db.select({ id: researchEvalRuns.id, projectId: researchEvalRuns.projectId, confirmedBy: researchEvalRuns.confirmedBy })
      .from(researchEvalRuns).where(and(
        target ? and(
          eq(researchEvalRuns.projectId, target.projectId),
          eq(researchEvalRuns.publicId, target.runPublicId)
        ) : undefined,
        or(eq(researchEvalRuns.status, "queued"), and(eq(researchEvalRuns.status, "running"), lte(researchEvalRuns.leaseExpiresAt, databaseNow))),
        or(isNull(researchEvalRuns.nextAttemptAt), lte(researchEvalRuns.nextAttemptAt, databaseNow))
      )).orderBy(asc(researchEvalRuns.createdAt), asc(researchEvalRuns.id)).limit(1);
    if (!candidate) return null;
    const now = new Date();
    const claimed = await db.transaction(async (tx) => {
      try {
        await lockProjectWriter(tx, candidate.projectId, candidate.confirmedBy);
      } catch (error) {
        const [run] = await tx.select().from(researchEvalRuns).where(eq(researchEvalRuns.id, candidate.id)).for("update").limit(1);
        if (run && (run.status === "queued" || run.status === "running")) {
          await markResearchEvalRunStale(tx, run, "authorization_or_project_stale");
        }
        if (error instanceof ResearchEvalStoreError) return null;
        throw error;
      }
      const [run] = await tx.select().from(researchEvalRuns).where(eq(researchEvalRuns.id, candidate.id)).for("update").limit(1);
      if (!run || (run.status !== "queued" && run.status !== "running")) return null;
      if (target && (run.projectId !== target.projectId || run.publicId !== target.runPublicId)) return null;
      if (run.status === "running" && run.leaseExpiresAt && run.leaseExpiresAt <= now
        && await failExpiredRunWithUnknownDispatch(tx, run, now)) {
        return null;
      }
      const [dataset] = await tx.select().from(researchEvalDatasets).where(and(
        eq(researchEvalDatasets.projectId, run.projectId),
        eq(researchEvalDatasets.id, run.datasetId)
      )).for("update").limit(1);
      if (!dataset || dataset.status !== "published" || dataset.manifestHash !== run.datasetHash
        || dataset.fixtureBundleHash !== run.fixtureBundleHash) {
        await markResearchEvalRunStale(tx, run, "dataset_stale", now);
        return null;
      }
      const updated = await tx.update(researchEvalRuns).set({
        status: "running", phase: "prepare", leaseOwner: owner,
        leaseExpiresAt: new Date(now.getTime() + leaseMs), heartbeatAt: now,
        startedAt: run.startedAt ?? now, nextAttemptAt: null, errorCategory: null, version: run.version + 1
      }).where(and(
        eq(researchEvalRuns.id, run.id),
        eq(researchEvalRuns.version, run.version),
        or(eq(researchEvalRuns.status, "queued"), and(
          eq(researchEvalRuns.status, "running"),
          lte(researchEvalRuns.leaseExpiresAt, databaseNow)
        )),
        or(isNull(researchEvalRuns.nextAttemptAt), lte(researchEvalRuns.nextAttemptAt, databaseNow))
      ));
      if (affectedRows(updated) !== 1) return null;
      const [locked] = await tx.select().from(researchEvalRuns).where(eq(researchEvalRuns.id, run.id)).limit(1);
      return locked ?? null;
    });
    if (claimed) return claimed;
  }
  return null;
}

export async function renewResearchEvalLease(runId: number, owner: string, leaseMs = 30_000) {
  const now = new Date();
  const result = await db.update(researchEvalRuns).set({
    heartbeatAt: now,
    leaseExpiresAt: new Date(now.getTime() + leaseMs)
  }).where(and(eq(researchEvalRuns.id, runId), eq(researchEvalRuns.status, "running"), eq(researchEvalRuns.leaseOwner, owner)));
  return affectedRows(result) === 1;
}

export type ResearchEvalSeedPreparation = null | { status: "stale" } | {
  status: "ready";
  kind?: "seed";
  datasetHash: string;
  candidateModelAlias: string;
  runCaseId: number;
  modelCallId: number;
  inputHash: string;
  reservationId: number;
  reservationRequestHash: string;
  trace: ResearchEvalProductTraceInput;
};

export async function prepareResearchEvalSeedExecution(input: {
  runId: number;
  owner: string;
}): Promise<ResearchEvalSeedPreparation> {
  return db.transaction(async (tx) => {
    const [identity] = await tx.select({
      projectId: researchEvalRuns.projectId,
      confirmedBy: researchEvalRuns.confirmedBy
    }).from(researchEvalRuns).where(eq(researchEvalRuns.id, input.runId)).limit(1);
    if (!identity) throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
    try {
      await lockProjectWriter(tx, identity.projectId, identity.confirmedBy);
    } catch (error) {
      if (!(error instanceof ResearchEvalStoreError)) throw error;
      const [stale] = await tx.select().from(researchEvalRuns)
        .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
      if (!stale || stale.status !== "running" || stale.leaseOwner !== input.owner) {
        throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
      }
      await markResearchEvalRunStale(tx, stale, "authorization_or_project_stale");
      return { status: "stale" };
    }
    const [run] = await tx.select().from(researchEvalRuns)
      .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
    const now = new Date();
    if (!run || run.status !== "running" || run.leaseOwner !== input.owner
      || !run.leaseExpiresAt || run.leaseExpiresAt <= now) {
      throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
    }
    if (datasetKindFromHash(run.datasetHash) !== "seed") return null;
    const [row] = await tx.select({
      runCase: researchEvalRunCases,
      evalCase: researchEvalCases,
      trace: researchEvalCaseTraces
    }).from(researchEvalRunCases).innerJoin(researchEvalCases, and(
      eq(researchEvalCases.projectId, researchEvalRunCases.projectId),
      eq(researchEvalCases.datasetId, researchEvalRunCases.datasetId),
      eq(researchEvalCases.id, researchEvalRunCases.evalCaseId)
    )).innerJoin(researchEvalCaseTraces, and(
      eq(researchEvalCaseTraces.projectId, researchEvalRunCases.projectId),
      eq(researchEvalCaseTraces.evalRunId, researchEvalRunCases.evalRunId),
      eq(researchEvalCaseTraces.runCaseId, researchEvalRunCases.id)
    )).where(and(
      eq(researchEvalRunCases.evalRunId, run.id),
      eq(researchEvalCases.caseKey, RESEARCH_EVAL_SEED_CASE_KEY)
    )).for("update").limit(1);
    if (!row || (row.runCase.status !== "pending" && row.runCase.status !== "running")
      || row.evalCase.caseHash !== RESEARCH_EVAL_SEED_CASE_HASH
      || row.evalCase.fixtureHash !== RESEARCH_EVAL_SEED_FIXTURE_HASH
      || row.runCase.definitionHash !== RESEARCH_EVAL_SEED_CASE_HASH) {
      await markResearchEvalRunStale(tx, run, "seed_case_stale", now);
      return { status: "stale" };
    }
    let binding: SeedBindingSnapshot;
    try {
      binding = await assertSeedBindingCurrent(tx, {
        projectId: run.projectId,
        actorId: run.confirmedBy,
        snapshot: {
          agentRunId: row.trace.agentRunId,
          bindingVersion: row.trace.bindingVersion,
          bindingHash: row.trace.bindingHash
        }
      });
    } catch (error) {
      if (!(error instanceof ResearchEvalStoreError)) throw error;
      await markResearchEvalRunStale(tx, run, "agent_binding_stale", now);
      return { status: "stale" };
    }
    try {
      await assertProductLineageCurrent(tx, {
        projectId: run.projectId,
        agentRunId: binding.agentRunId,
        frozen: frozenProductLineageFromTrace(row.trace)
      });
    } catch (error) {
      if (!(error instanceof ResearchEvalStoreError)) throw error;
      await markResearchEvalRunStale(tx, run, "product_lineage_stale", now);
      return { status: "stale" };
    }
    const trace: ResearchEvalProductTraceInput = {
      agentRunId: binding.agentRunId,
      bindingVersion: binding.bindingVersion,
      bindingHash: binding.bindingHash,
      goal: binding.goal,
      answer: binding.answer
    };
    const inputHash = createResearchEvalProductTraceInputHash(trace);
    const callNo = row.runCase.status === "running" ? row.runCase.attempt : row.runCase.attempt + 1;
    const reservationRequestHash = researchEvalSha256({ runRequestHash: run.requestHash, inputHash, callNo });
    if (row.runCase.status === "running") {
      const [modelCall] = await tx.select().from(researchEvalModelCalls).where(and(
        eq(researchEvalModelCalls.evalRunId, run.id),
        eq(researchEvalModelCalls.runCaseId, row.runCase.id),
        eq(researchEvalModelCalls.callKind, "candidate"),
        eq(researchEvalModelCalls.callNo, callNo),
        eq(researchEvalModelCalls.status, "running"),
        eq(researchEvalModelCalls.inputHash, inputHash)
      )).for("update").limit(1);
      if (!modelCall) throw new ResearchEvalStoreError("conflict", "种子评测 prepared 账本不完整");
      const reservation = await reserveResearchEvalBudget(tx, {
        executionMode: "zero_external",
        projectId: run.projectId,
        runId: run.id,
        runCaseId: row.runCase.id,
        modelCallId: modelCall.id,
        owner: input.owner,
        requestHash: reservationRequestHash,
        reserved: { inputTokens: 1, outputTokens: 1, costMicros: 1 }
      });
      if (!reservation.replayed) throw new ResearchEvalStoreError("conflict", "种子评测 prepared 重放未命中冻结预留");
      return {
        status: "ready",
        kind: "seed",
        datasetHash: run.datasetHash,
        candidateModelAlias: run.candidateModelAlias,
        runCaseId: row.runCase.id,
        modelCallId: modelCall.id,
        inputHash,
        reservationId: reservation.reservationId,
        reservationRequestHash: reservation.requestHash,
        trace
      };
    }
    const caseUpdated = await tx.update(researchEvalRunCases).set({
      status: "running",
      attempt: callNo,
      startedAt: now,
      version: row.runCase.version + 1
    }).where(and(
      eq(researchEvalRunCases.id, row.runCase.id),
      eq(researchEvalRunCases.version, row.runCase.version),
      eq(researchEvalRunCases.status, "pending")
    ));
    if (affectedRows(caseUpdated) !== 1) throw new ResearchEvalStoreError("lease_lost", "评测用例已被其他 worker 接管");
    const createdCall = await tx.insert(researchEvalModelCalls).values({
      publicId: randomUUID(),
      projectId: run.projectId,
      evalRunId: run.id,
      runCaseId: row.runCase.id,
      callKind: "candidate",
      callNo,
      status: "running",
      modelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
      modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
      providerAlias: RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER,
      promptVersion: RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION,
      schemaVersion: RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION,
      inputHash,
      startedAt: now
    });
    const modelCallId = insertedId(createdCall);
    const reservation = await reserveResearchEvalBudget(tx, {
      executionMode: "zero_external",
      projectId: run.projectId,
      runId: run.id,
      runCaseId: row.runCase.id,
      modelCallId,
      owner: input.owner,
      requestHash: reservationRequestHash,
      reserved: { inputTokens: 1, outputTokens: 1, costMicros: 1 }
    });
    const runUpdated = await tx.update(researchEvalRuns).set({
      phase: "candidate",
      version: run.version + 1
    }).where(and(
      eq(researchEvalRuns.id, run.id),
      eq(researchEvalRuns.version, run.version),
      eq(researchEvalRuns.status, "running"),
      eq(researchEvalRuns.leaseOwner, input.owner)
    ));
    if (affectedRows(runUpdated) !== 1) throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
    return {
      status: "ready",
      kind: "seed",
      datasetHash: run.datasetHash,
      candidateModelAlias: run.candidateModelAlias,
      runCaseId: row.runCase.id,
      modelCallId,
      inputHash,
      reservationId: reservation.reservationId,
      reservationRequestHash: reservation.requestHash,
      trace
    };
  });
}

export type ResearchEvalProductBatchPreparation = null | { status: "stale" } | {
  status: "ready";
  kind: typeof RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND;
  datasetHash: string;
  caseHash: string;
  fixtureHash: string;
  candidateModelAlias: string;
  runCaseId: number;
  modelCallId: number;
  inputHash: string;
  reservationId: number;
  reservationRequestHash: string;
  trace: ResearchEvalProductTraceInput;
  capability: ResearchEvalZeroExternalCapability;
  identity: ResearchEvalZeroExternalIdentity;
};

export async function prepareResearchEvalProductBatchExecution(input: {
  runId: number;
  owner: string;
}): Promise<ResearchEvalProductBatchPreparation> {
  return db.transaction(async (tx) => {
    const [identityRow] = await tx.select({
      projectId: researchEvalRuns.projectId,
      confirmedBy: researchEvalRuns.confirmedBy
    }).from(researchEvalRuns).where(eq(researchEvalRuns.id, input.runId)).limit(1);
    if (!identityRow) throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
    try {
      await lockProjectWriter(tx, identityRow.projectId, identityRow.confirmedBy);
    } catch (error) {
      if (!(error instanceof ResearchEvalStoreError)) throw error;
      const [stale] = await tx.select().from(researchEvalRuns)
        .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
      if (!stale || stale.status !== "running" || stale.leaseOwner !== input.owner) {
        throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
      }
      await markResearchEvalRunStale(tx, stale, "authorization_or_project_stale");
      return { status: "stale" };
    }
    const [run] = await tx.select().from(researchEvalRuns)
      .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
    const now = new Date();
    if (!run || run.status !== "running" || run.leaseOwner !== input.owner
      || !run.leaseExpiresAt || run.leaseExpiresAt <= now) {
      throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
    }
    if (datasetKindFromRun(run) !== RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND) return null;
    let descriptor: ResearchEvalDatasetDescriptor;
    try {
      descriptor = await loadStoredDatasetDescriptor(tx, {
        projectId: run.projectId,
        datasetId: run.datasetId,
        lockRows: true
      });
    } catch (error) {
      if (!(error instanceof ResearchEvalStoreError)) throw error;
      await markResearchEvalRunStale(tx, run, "product_batch_dataset_stale", now);
      return { status: "stale" };
    }
    if (descriptor.datasetKind !== RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
      || descriptor.datasetHash !== run.datasetHash
      || descriptor.fixtureBundleHash !== run.fixtureBundleHash
      || descriptor.processingPolicyVersion !== run.processingPolicyVersion
      || run.candidateModelAlias !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS) {
      await markResearchEvalRunStale(tx, run, "product_batch_run_descriptor_stale", now);
      return { status: "stale" };
    }
    const rows = await tx.select({
      runCase: researchEvalRunCases,
      evalCase: researchEvalCases,
      trace: researchEvalCaseTraces
    }).from(researchEvalRunCases).innerJoin(researchEvalCases, and(
      eq(researchEvalCases.projectId, researchEvalRunCases.projectId),
      eq(researchEvalCases.datasetId, researchEvalRunCases.datasetId),
      eq(researchEvalCases.id, researchEvalRunCases.evalCaseId)
    )).innerJoin(researchEvalCaseTraces, and(
      eq(researchEvalCaseTraces.projectId, researchEvalRunCases.projectId),
      eq(researchEvalCaseTraces.evalRunId, researchEvalRunCases.evalRunId),
      eq(researchEvalCaseTraces.runCaseId, researchEvalRunCases.id)
    )).where(eq(researchEvalRunCases.evalRunId, run.id))
      .orderBy(asc(researchEvalCases.ordinal)).for("update");
    const ledgerValid = rows.length === descriptor.caseCount
      && rows.filter((row) => row.runCase.status === "running").length <= 1
      && rows.every((row, index) => {
      const frozen = descriptor.cases[index];
      return frozen?.ordinal === row.evalCase.ordinal
        && frozen.caseHash === row.evalCase.caseHash
        && frozen.fixtureHash === row.evalCase.fixtureHash
        && row.runCase.definitionHash === row.evalCase.caseHash
        && row.trace.traceScope === "product_lineage";
    });
    if (!ledgerValid) {
      await markResearchEvalRunStale(tx, run, "product_batch_case_ledger_stale", now);
      return { status: "stale" };
    }
    const selected = selectResearchEvalProductBatchRunCase(rows.map((row) => ({
      id: row.runCase.id,
      ordinal: row.evalCase.ordinal,
      status: row.runCase.status
    })));
    const row = selected ? rows.find((item) => item.runCase.id === selected.id) : null;
    if (!row) {
      await markResearchEvalRunStale(tx, run, "product_batch_no_pending_case", now);
      return { status: "stale" };
    }
    let binding: SeedBindingSnapshot;
    let lineage: FrozenProductLineageSnapshot | null;
    try {
      lineage = frozenProductLineageFromTrace(row.trace);
      if (!lineage) throw new ResearchEvalStoreError("conflict", "产品批量评测 trace 缺少产品血缘");
      binding = await assertSeedBindingCurrent(tx, {
        projectId: run.projectId,
        actorId: run.confirmedBy,
        snapshot: {
          agentRunId: row.trace.agentRunId,
          bindingVersion: row.trace.bindingVersion,
          bindingHash: row.trace.bindingHash
        }
      });
      await assertProductLineageCurrent(tx, {
        projectId: run.projectId,
        agentRunId: binding.agentRunId,
        frozen: lineage
      });
    } catch (error) {
      if (!(error instanceof ResearchEvalStoreError)) throw error;
      await markResearchEvalRunStale(tx, run, "product_batch_trace_stale", now);
      return { status: "stale" };
    }
    const source: ResearchEvalProductBatchSource = {
      goal: binding.goal,
      answer: binding.answer,
      bindingHash: binding.bindingHash,
      productLineage: lineage
    };
    if (createResearchEvalProductBatchFixtureHash(source) !== row.evalCase.fixtureHash) {
      await markResearchEvalRunStale(tx, run, "product_batch_fixture_stale", now);
      return { status: "stale" };
    }
    const trace: ResearchEvalProductTraceInput = {
      agentRunId: binding.agentRunId,
      bindingVersion: binding.bindingVersion,
      bindingHash: binding.bindingHash,
      goal: binding.goal,
      answer: binding.answer
    };
    const inputHash = createResearchEvalProductTraceInputHash(trace);
    const zeroExternalIdentity: ResearchEvalZeroExternalIdentity = {
      executionMode: "zero_external",
      datasetHash: run.datasetHash,
      caseHash: row.evalCase.caseHash,
      fixtureHash: row.evalCase.fixtureHash,
      traceInputHash: inputHash,
      processingPolicyVersion: RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
      candidateModelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
      modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
      providerAlias: RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER
    };
    const capability = issueResearchEvalZeroExternalCapability({
      descriptor,
      caseHash: row.evalCase.caseHash,
      fixtureHash: row.evalCase.fixtureHash,
      traceInputHash: inputHash
    });
    const callNo = row.runCase.status === "running" ? row.runCase.attempt : row.runCase.attempt + 1;
    const reservationRequestHash = researchEvalSha256({
      executionMode: "zero_external",
      runRequestHash: run.requestHash,
      caseHash: row.evalCase.caseHash,
      inputHash,
      callNo
    });
    if (row.runCase.status === "running") {
      const [modelCall] = await tx.select().from(researchEvalModelCalls).where(and(
        eq(researchEvalModelCalls.evalRunId, run.id),
        eq(researchEvalModelCalls.runCaseId, row.runCase.id),
        eq(researchEvalModelCalls.callKind, "candidate"),
        eq(researchEvalModelCalls.callNo, callNo),
        eq(researchEvalModelCalls.status, "running"),
        eq(researchEvalModelCalls.inputHash, inputHash)
      )).for("update").limit(1);
      if (!modelCall) throw new ResearchEvalStoreError("conflict", "产品批量评测 prepared 账本不完整");
      const reservation = await reserveResearchEvalBudget(tx, {
        executionMode: "zero_external",
        projectId: run.projectId,
        runId: run.id,
        runCaseId: row.runCase.id,
        modelCallId: modelCall.id,
        owner: input.owner,
        requestHash: reservationRequestHash,
        reserved: { inputTokens: 1, outputTokens: 1, costMicros: 1 }
      });
      if (!reservation.replayed) {
        throw new ResearchEvalStoreError("conflict", "产品批量评测 prepared 重放未命中冻结预留");
      }
      return {
        status: "ready", kind: RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND,
        datasetHash: run.datasetHash, caseHash: row.evalCase.caseHash,
        fixtureHash: row.evalCase.fixtureHash, candidateModelAlias: run.candidateModelAlias,
        runCaseId: row.runCase.id, modelCallId: modelCall.id, inputHash,
        reservationId: reservation.reservationId, reservationRequestHash: reservation.requestHash,
        trace, capability, identity: zeroExternalIdentity
      };
    }
    const caseUpdated = await tx.update(researchEvalRunCases).set({
      status: "running",
      attempt: callNo,
      startedAt: now,
      version: row.runCase.version + 1
    }).where(and(
      eq(researchEvalRunCases.id, row.runCase.id),
      eq(researchEvalRunCases.version, row.runCase.version),
      eq(researchEvalRunCases.status, "pending")
    ));
    if (affectedRows(caseUpdated) !== 1) {
      throw new ResearchEvalStoreError("lease_lost", "产品批量评测用例已被其他 worker 接管");
    }
    const createdCall = await tx.insert(researchEvalModelCalls).values({
      publicId: randomUUID(), projectId: run.projectId, evalRunId: run.id, runCaseId: row.runCase.id,
      callKind: "candidate", callNo, status: "running",
      modelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
      modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
      providerAlias: RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER,
      promptVersion: RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION,
      schemaVersion: RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION,
      inputHash, startedAt: now
    });
    const modelCallId = insertedId(createdCall);
    const reservation = await reserveResearchEvalBudget(tx, {
      executionMode: "zero_external",
      projectId: run.projectId,
      runId: run.id,
      runCaseId: row.runCase.id,
      modelCallId,
      owner: input.owner,
      requestHash: reservationRequestHash,
      reserved: { inputTokens: 1, outputTokens: 1, costMicros: 1 }
    });
    const runUpdated = await tx.update(researchEvalRuns).set({
      phase: "candidate",
      version: run.version + 1
    }).where(and(
      eq(researchEvalRuns.id, run.id),
      eq(researchEvalRuns.version, run.version),
      eq(researchEvalRuns.status, "running"),
      eq(researchEvalRuns.leaseOwner, input.owner)
    ));
    if (affectedRows(runUpdated) !== 1) throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
    return {
      status: "ready", kind: RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND,
      datasetHash: run.datasetHash, caseHash: row.evalCase.caseHash,
      fixtureHash: row.evalCase.fixtureHash, candidateModelAlias: run.candidateModelAlias,
      runCaseId: row.runCase.id, modelCallId, inputHash,
      reservationId: reservation.reservationId, reservationRequestHash: reservation.requestHash,
      trace, capability, identity: zeroExternalIdentity
    };
  });
}

type ResearchEvalJudgePreparedCall = {
  modelCallId: number;
  inputHash: string;
  reservationId: number;
  reservationRequestHash: string;
};

type ResearchEvalSeedPreparedLedger = {
  runCaseId: number;
  modelCallId: number;
  inputHash: string;
  reservationId: number;
  reservationRequestHash: string;
};

export type ResearchEvalJudgeCanaryPreparation = null | { status: "stale" } | {
  status: "ready";
  kind: "judge_canary";
  datasetHash: string;
  caseHash: string;
  runCaseId: number;
  modelCallId: number;
  inputHash: string;
  reservationId: number;
  reservationRequestHash: string;
  candidate: ResearchEvalJudgePreparedCall;
  judgeAb: ResearchEvalJudgePreparedCall;
  judgeBa: ResearchEvalJudgePreparedCall;
};

export type ResearchEvalPreparation = ResearchEvalSeedPreparation | ResearchEvalJudgeCanaryPreparation
  | ResearchEvalProductBatchPreparation;

function judgeReservationRequestHash(runRequestHash: string, input: {
  callKind: "candidate" | "judge_ab" | "judge_ba";
  callNo: number;
  inputHash: string;
}): string {
  return researchEvalSha256({
    executionMode: "zero_external",
    runRequestHash,
    callKind: input.callKind,
    callNo: input.callNo,
    inputHash: input.inputHash
  });
}

async function reserveJudgeCanaryCall(tx: EvalTransaction, input: {
  projectId: number;
  runId: number;
  runCaseId: number;
  owner: string;
  runRequestHash: string;
  modelCall: typeof researchEvalModelCalls.$inferSelect;
}) {
  const requestHash = judgeReservationRequestHash(input.runRequestHash, {
    callKind: input.modelCall.callKind,
    callNo: input.modelCall.callNo,
    inputHash: input.modelCall.inputHash
  });
  const reservation = await reserveResearchEvalBudget(tx, {
    executionMode: "zero_external",
    projectId: input.projectId,
    runId: input.runId,
    runCaseId: input.runCaseId,
    modelCallId: input.modelCall.id,
    owner: input.owner,
    requestHash,
    reserved: { inputTokens: 1, outputTokens: 1, costMicros: 1 }
  });
  return {
    modelCallId: input.modelCall.id,
    inputHash: input.modelCall.inputHash,
    reservationId: reservation.reservationId,
    reservationRequestHash: reservation.requestHash,
    replayed: reservation.replayed
  };
}

export async function prepareResearchEvalJudgeCanaryExecution(input: {
  runId: number;
  owner: string;
}): Promise<ResearchEvalJudgeCanaryPreparation> {
  if (!isResearchEvalJudgeCanaryEnvironmentAllowed()) {
    throw new ResearchEvalStoreError("configuration", "Judge 账本金丝雀执行环境未授权");
  }
  return db.transaction(async (tx) => {
    const [identity] = await tx.select({
      projectId: researchEvalRuns.projectId,
      confirmedBy: researchEvalRuns.confirmedBy
    }).from(researchEvalRuns).where(eq(researchEvalRuns.id, input.runId)).limit(1);
    if (!identity) throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
    try {
      await lockProjectWriter(tx, identity.projectId, identity.confirmedBy);
    } catch (error) {
      if (!(error instanceof ResearchEvalStoreError)) throw error;
      const [stale] = await tx.select().from(researchEvalRuns)
        .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
      if (!stale || stale.status !== "running" || stale.leaseOwner !== input.owner) {
        throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
      }
      await markResearchEvalRunStale(tx, stale, "authorization_or_project_stale");
      return { status: "stale" };
    }
    const [run] = await tx.select().from(researchEvalRuns)
      .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
    const now = new Date();
    if (!run || run.status !== "running" || run.leaseOwner !== input.owner
      || !run.leaseExpiresAt || run.leaseExpiresAt <= now) {
      throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
    }
    if (datasetKindFromHash(run.datasetHash) !== "judge_canary") return null;
    const ledger = prepareResearchEvalJudgeCanaryLedger();
    const [dataset] = await tx.select().from(researchEvalDatasets).where(and(
      eq(researchEvalDatasets.projectId, run.projectId),
      eq(researchEvalDatasets.id, run.datasetId)
    )).for("update").limit(1);
    const [row] = await tx.select({ runCase: researchEvalRunCases, evalCase: researchEvalCases })
      .from(researchEvalRunCases).innerJoin(researchEvalCases, and(
        eq(researchEvalCases.projectId, researchEvalRunCases.projectId),
        eq(researchEvalCases.datasetId, researchEvalRunCases.datasetId),
        eq(researchEvalCases.id, researchEvalRunCases.evalCaseId)
      )).where(and(
        eq(researchEvalRunCases.evalRunId, run.id),
        eq(researchEvalCases.caseKey, RESEARCH_EVAL_JUDGE_CANARY_CASE_KEY)
      )).for("update").limit(1);
    const datasetValid = Boolean(dataset && dataset.status === "published"
      && dataset.manifestHash === ledger.manifestHash
      && dataset.manifestHash === run.datasetHash
      && dataset.fixtureBundleHash === RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH
      && researchEvalSha256(dataset.manifestDocument) === dataset.manifestHash);
    if (!datasetValid || !row || (row.runCase.status !== "pending" && row.runCase.status !== "running")
      || row.evalCase.caseHash !== ledger.caseHash || row.evalCase.fixtureHash !== ledger.fixtureHash
      || row.runCase.definitionHash !== ledger.caseHash) {
      await markResearchEvalRunStale(tx, run, "judge_canary_ledger_stale", now);
      return { status: "stale" };
    }

    let calls: Array<typeof researchEvalModelCalls.$inferSelect>;
    let pair: typeof researchEvalJudgePairs.$inferSelect;
    if (row.runCase.status === "running") {
      calls = await tx.select().from(researchEvalModelCalls).where(and(
        eq(researchEvalModelCalls.evalRunId, run.id),
        eq(researchEvalModelCalls.runCaseId, row.runCase.id),
        eq(researchEvalModelCalls.status, "running")
      )).orderBy(asc(researchEvalModelCalls.id)).for("update");
      const [existingPair] = await tx.select().from(researchEvalJudgePairs).where(and(
        eq(researchEvalJudgePairs.evalRunId, run.id),
        eq(researchEvalJudgePairs.runCaseId, row.runCase.id),
        eq(researchEvalJudgePairs.status, "pending")
      )).for("update").limit(1);
      if (!existingPair) throw new ResearchEvalStoreError("conflict", "Judge 金丝雀 prepared pair 不完整");
      pair = existingPair;
    } else {
      const caseUpdated = await tx.update(researchEvalRunCases).set({
        status: "running",
        attempt: row.runCase.attempt + 1,
        startedAt: now,
        version: row.runCase.version + 1
      }).where(and(
        eq(researchEvalRunCases.id, row.runCase.id),
        eq(researchEvalRunCases.version, row.runCase.version),
        eq(researchEvalRunCases.status, "pending")
      ));
      if (affectedRows(caseUpdated) !== 1) throw new ResearchEvalStoreError("lease_lost", "评测用例已被其他 worker 接管");
      const definitions = [
        {
          callKind: "candidate" as const,
          callNo: 1,
          modelAlias: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS,
          inputHash: ledger.candidateInputHash,
          orderHash: null,
          rubricHash: null
        },
        {
          callKind: "judge_ab" as const,
          callNo: 1,
          modelAlias: RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS,
          inputHash: ledger.orders[0].inputHash,
          orderHash: ledger.orders[0].orderHash,
          rubricHash: ledger.rubricHash
        },
        {
          callKind: "judge_ba" as const,
          callNo: 2,
          modelAlias: RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS,
          inputHash: ledger.orders[1].inputHash,
          orderHash: ledger.orders[1].orderHash,
          rubricHash: ledger.rubricHash
        }
      ];
      calls = [];
      for (const definition of definitions) {
        const created = await tx.insert(researchEvalModelCalls).values({
          publicId: randomUUID(),
          projectId: run.projectId,
          evalRunId: run.id,
          runCaseId: row.runCase.id,
          callKind: definition.callKind,
          callNo: definition.callNo,
          status: "running",
          modelAlias: definition.modelAlias,
          modelVersion: RESEARCH_EVAL_JUDGE_CANARY_MODEL_VERSION,
          providerAlias: RESEARCH_EVAL_JUDGE_CANARY_PROVIDER_ALIAS,
          promptVersion: RESEARCH_EVAL_JUDGE_CANARY_PROMPT_VERSION,
          schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_RECEIPT_SCHEMA_VERSION,
          inputHash: definition.inputHash,
          orderHash: definition.orderHash,
          rubricHash: definition.rubricHash,
          startedAt: now
        });
        const [modelCall] = await tx.select().from(researchEvalModelCalls)
          .where(eq(researchEvalModelCalls.id, insertedId(created))).limit(1);
        if (!modelCall) throw new ResearchEvalStoreError("conflict", "Judge 金丝雀调用账本创建失败");
        calls.push(modelCall);
      }
      const candidate = calls.find((call) => call.callKind === "candidate");
      const judgeAb = calls.find((call) => call.callKind === "judge_ab");
      const judgeBa = calls.find((call) => call.callKind === "judge_ba");
      if (!candidate || !judgeAb || !judgeBa) throw new ResearchEvalStoreError("conflict", "Judge 金丝雀调用类型不完整");
      const createdPair = await tx.insert(researchEvalJudgePairs).values({
        publicId: randomUUID(),
        projectId: run.projectId,
        evalRunId: run.id,
        runCaseId: row.runCase.id,
        candidateCallId: candidate.id,
        judgeAbCallId: judgeAb.id,
        judgeBaCallId: judgeBa.id,
        status: "pending",
        orderCommitHash: ledger.orderCommitHash,
        rubricHash: ledger.rubricHash
      });
      const [created] = await tx.select().from(researchEvalJudgePairs)
        .where(eq(researchEvalJudgePairs.id, insertedId(createdPair))).limit(1);
      if (!created) throw new ResearchEvalStoreError("conflict", "Judge 金丝雀 pair 账本创建失败");
      pair = created;
    }

    const candidate = calls.find((call) => call.callKind === "candidate");
    const judgeAb = calls.find((call) => call.callKind === "judge_ab");
    const judgeBa = calls.find((call) => call.callKind === "judge_ba");
    if (!candidate || !judgeAb || !judgeBa || calls.length !== 3
      || pair.candidateCallId !== candidate.id || pair.judgeAbCallId !== judgeAb.id
      || pair.judgeBaCallId !== judgeBa.id || pair.orderCommitHash !== ledger.orderCommitHash
      || pair.rubricHash !== ledger.rubricHash) {
      throw new ResearchEvalStoreError("conflict", "Judge 金丝雀 prepared 血缘不一致");
    }
    const preparedCandidate = await reserveJudgeCanaryCall(tx, {
      projectId: run.projectId, runId: run.id, runCaseId: row.runCase.id,
      owner: input.owner, runRequestHash: run.requestHash, modelCall: candidate
    });
    const preparedJudgeAb = await reserveJudgeCanaryCall(tx, {
      projectId: run.projectId, runId: run.id, runCaseId: row.runCase.id,
      owner: input.owner, runRequestHash: run.requestHash, modelCall: judgeAb
    });
    const preparedJudgeBa = await reserveJudgeCanaryCall(tx, {
      projectId: run.projectId, runId: run.id, runCaseId: row.runCase.id,
      owner: input.owner, runRequestHash: run.requestHash, modelCall: judgeBa
    });
    if (row.runCase.status === "running"
      && (!preparedCandidate.replayed || !preparedJudgeAb.replayed || !preparedJudgeBa.replayed)) {
      throw new ResearchEvalStoreError("conflict", "Judge 金丝雀 prepared 重放未命中冻结预留");
    }
    const runUpdated = await tx.update(researchEvalRuns).set({
      phase: "judge",
      version: run.version + 1
    }).where(and(
      eq(researchEvalRuns.id, run.id),
      eq(researchEvalRuns.version, run.version),
      eq(researchEvalRuns.status, "running"),
      eq(researchEvalRuns.leaseOwner, input.owner)
    ));
    if (affectedRows(runUpdated) !== 1) throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
    return {
      status: "ready",
      kind: "judge_canary",
      datasetHash: run.datasetHash,
      caseHash: ledger.caseHash,
      runCaseId: row.runCase.id,
      modelCallId: preparedCandidate.modelCallId,
      inputHash: preparedCandidate.inputHash,
      reservationId: preparedCandidate.reservationId,
      reservationRequestHash: preparedCandidate.reservationRequestHash,
      candidate: preparedCandidate,
      judgeAb: preparedJudgeAb,
      judgeBa: preparedJudgeBa
    };
  });
}

export async function prepareResearchEvalExecution(input: {
  runId: number;
  owner: string;
}): Promise<ResearchEvalPreparation> {
  const [run] = await db.select({
    datasetHash: researchEvalRuns.datasetHash,
    processingPolicyVersion: researchEvalRuns.processingPolicyVersion
  })
    .from(researchEvalRuns).where(eq(researchEvalRuns.id, input.runId)).limit(1);
  if (!run) throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
  const kind = datasetKindFromRun(run);
  if (kind === "seed") return prepareResearchEvalSeedExecution(input);
  if (kind === "judge_canary") return prepareResearchEvalJudgeCanaryExecution(input);
  if (kind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND) return prepareResearchEvalProductBatchExecution(input);
  return null;
}

function definitionFromRow(value: unknown): ResearchEvalCanaryCaseDefinition | null {
  if (!value || typeof value !== "object") return null;
  const source = value as Partial<ResearchEvalCanaryCaseDefinition>;
  return RESEARCH_EVAL_CANARY_CASES.find((item) => item.caseKey === source.caseKey && item.code === source.code) ?? null;
}

function metricValuePassed(value: number, threshold: number, direction: "gte" | "lte" | "eq"): boolean {
  if (direction === "gte") return value >= threshold;
  if (direction === "lte") return value <= threshold;
  return value === threshold;
}

async function recordResearchEvalSeedMetrics(tx: EvalTransaction, input: {
  run: ResearchEvalRunRow;
  runCaseId: number;
  execution: ResearchEvalTraceModelCallResult;
}): Promise<boolean> {
  const computed = deriveResearchEvalSeedMetrics(input.execution.signals);
  if (computed.length !== RESEARCH_EVAL_SEED_METRIC_DEFINITIONS.length) {
    throw new ResearchEvalStoreError("conflict", "产品范围保持评测指标不完整");
  }
  let allPassed = true;
  for (let index = 0; index < RESEARCH_EVAL_SEED_METRIC_DEFINITIONS.length; index += 1) {
    const definition = RESEARCH_EVAL_SEED_METRIC_DEFINITIONS[index]!;
    const result = computed[index]!;
    if (result.evaluatorType !== definition.evaluatorType || result.metricName !== definition.metricName
      || result.definitionHash !== researchEvalSeedSha256(definition)) {
      throw new ResearchEvalStoreError("conflict", "产品范围保持评测指标定义已漂移");
    }
    const value = Number(result.value);
    const threshold = Number(definition.threshold);
    const passed = metricValuePassed(value, threshold, definition.direction);
    allPassed &&= passed;
    await tx.insert(researchEvalMetrics).values({
      projectId: input.run.projectId,
      evalRunId: input.run.id,
      runCaseId: input.runCaseId,
      evaluatorType: definition.evaluatorType,
      metricName: definition.metricName,
      value: result.value,
      threshold: definition.threshold,
      direction: definition.direction,
      passed,
      definitionHash: researchEvalSeedSha256(definition)
    });
  }
  return allPassed;
}

async function completeResearchEvalSeedRun(tx: EvalTransaction, input: {
  run: ResearchEvalRunRow;
  owner: string;
  execution: ResearchEvalTraceModelCallResult | null | undefined;
  prepared: {
    runCaseId: number;
    modelCallId: number;
    inputHash: string;
    reservationId: number;
    reservationRequestHash: string;
  } | null | undefined;
}) {
  const run = input.run;
  if (!input.execution || !input.prepared) throw new ResearchEvalStoreError("conflict", "种子评测缺少安全回放结果");
  const [row] = await tx.select({
    runCase: researchEvalRunCases,
    evalCase: researchEvalCases,
    trace: researchEvalCaseTraces,
    modelCall: researchEvalModelCalls,
    reservation: researchEvalBudgetReservations
  }).from(researchEvalRunCases).innerJoin(researchEvalCases, and(
    eq(researchEvalCases.projectId, researchEvalRunCases.projectId),
    eq(researchEvalCases.datasetId, researchEvalRunCases.datasetId),
    eq(researchEvalCases.id, researchEvalRunCases.evalCaseId)
  )).innerJoin(researchEvalCaseTraces, and(
    eq(researchEvalCaseTraces.projectId, researchEvalRunCases.projectId),
    eq(researchEvalCaseTraces.evalRunId, researchEvalRunCases.evalRunId),
    eq(researchEvalCaseTraces.runCaseId, researchEvalRunCases.id)
  )).innerJoin(researchEvalModelCalls, and(
    eq(researchEvalModelCalls.projectId, researchEvalRunCases.projectId),
    eq(researchEvalModelCalls.evalRunId, researchEvalRunCases.evalRunId),
    eq(researchEvalModelCalls.runCaseId, researchEvalRunCases.id),
    eq(researchEvalModelCalls.callKind, "candidate"),
    eq(researchEvalModelCalls.status, "running")
  )).innerJoin(researchEvalBudgetReservations, and(
    eq(researchEvalBudgetReservations.projectId, researchEvalRunCases.projectId),
    eq(researchEvalBudgetReservations.evalRunId, researchEvalRunCases.evalRunId),
    eq(researchEvalBudgetReservations.runCaseId, researchEvalRunCases.id),
    eq(researchEvalBudgetReservations.modelCallId, researchEvalModelCalls.id),
    eq(researchEvalBudgetReservations.id, input.prepared.reservationId),
    eq(researchEvalBudgetReservations.requestHash, input.prepared.reservationRequestHash),
    eq(researchEvalBudgetReservations.status, "reserved")
  )).where(and(
    eq(researchEvalRunCases.evalRunId, run.id),
    eq(researchEvalRunCases.id, input.prepared.runCaseId),
    eq(researchEvalModelCalls.id, input.prepared.modelCallId),
    eq(researchEvalCases.caseKey, RESEARCH_EVAL_SEED_CASE_KEY)
  )).for("update").limit(1);
  if (!row || row.runCase.status !== "running" || row.evalCase.caseHash !== RESEARCH_EVAL_SEED_CASE_HASH
    || row.evalCase.fixtureHash !== RESEARCH_EVAL_SEED_FIXTURE_HASH) {
    throw new ResearchEvalStoreError("conflict", "种子评测执行账本不完整");
  }
  let binding: SeedBindingSnapshot;
  try {
    binding = await assertSeedBindingCurrent(tx, {
      projectId: run.projectId,
      actorId: run.confirmedBy,
      snapshot: {
        agentRunId: row.trace.agentRunId,
        bindingVersion: row.trace.bindingVersion,
        bindingHash: row.trace.bindingHash
      }
    });
  } catch (error) {
    if (!(error instanceof ResearchEvalStoreError)) throw error;
    await markResearchEvalRunStale(tx, run, "agent_binding_stale");
    return "stale" as const;
  }
  try {
    await assertProductLineageCurrent(tx, {
      projectId: run.projectId,
      agentRunId: binding.agentRunId,
      frozen: frozenProductLineageFromTrace(row.trace)
    });
  } catch (error) {
    if (!(error instanceof ResearchEvalStoreError)) throw error;
    await markResearchEvalRunStale(tx, run, "product_lineage_stale");
    return "stale" as const;
  }
  const trace: ResearchEvalProductTraceInput = {
    agentRunId: binding.agentRunId,
    bindingVersion: binding.bindingVersion,
    bindingHash: binding.bindingHash,
    goal: binding.goal,
    answer: binding.answer
  };
  const receipt = input.execution.receipt;
  assertResearchEvalTraceModelCallResult(trace, input.execution, { allowCapture: process.env.NODE_ENV === "test" });
  if (run.candidateModelAlias !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS
    || row.modelCall.modelAlias !== run.candidateModelAlias
    || receipt.modelAlias !== run.candidateModelAlias
    || row.modelCall.modelVersion !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION
    || receipt.modelVersion !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION
    || row.modelCall.providerAlias !== RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER
    || row.modelCall.dispatchState !== "none" || row.modelCall.usageSource !== "none"
    || row.modelCall.dispatchNonce !== null || row.modelCall.providerRequestKey !== null
    || row.modelCall.dispatchOwner !== null || row.modelCall.dispatchStartedAt !== null
    || row.modelCall.inputTokens !== 0 || row.modelCall.outputTokens !== 0 || row.modelCall.costMicros !== 0
    || row.modelCall.promptVersion !== RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION
    || receipt.executionContractVersion !== RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION
    || row.modelCall.schemaVersion !== RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION
    || receipt.receiptSchemaVersion !== RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION
    || row.modelCall.inputHash !== createResearchEvalProductTraceInputHash(trace)
    || row.modelCall.inputHash !== input.prepared.inputHash
    || receipt.inputHash !== row.modelCall.inputHash) {
    throw new ResearchEvalStoreError("conflict", "种子评测回执与冻结账本不一致");
  }
  const completedAt = new Date(receipt.completedAt);
  if (!Number.isFinite(completedAt.getTime())) throw new ResearchEvalStoreError("conflict", "种子评测回执时间无效");
  const allPassed = await recordResearchEvalSeedMetrics(tx, {
    run,
    runCaseId: row.runCase.id,
    execution: input.execution
  });
  await settleResearchEvalBudget(tx, {
    runId: run.id,
    modelCallId: row.modelCall.id,
    reservationId: row.reservation.id,
    owner: input.owner,
    requestHash: input.prepared.reservationRequestHash,
    actual: { inputTokens: 0, outputTokens: 0, costMicros: 0 }
  });
  const modelCallUpdated = await tx.update(researchEvalModelCalls).set({
    status: "succeeded",
    providerAlias: receipt.providerAlias,
    receiptHash: receipt.receiptHash,
    inputTokens: 0,
    outputTokens: 0,
    costMicros: 0,
    latencyMs: Math.max(0, receipt.latencyMs),
    completedAt
  }).where(and(
    eq(researchEvalModelCalls.id, row.modelCall.id),
    eq(researchEvalModelCalls.status, "running"),
    eq(researchEvalModelCalls.inputHash, input.prepared.inputHash)
  ));
  if (affectedRows(modelCallUpdated) !== 1) {
    throw new ResearchEvalStoreError("lease_lost", "评测模型调用已被其他 worker 结算");
  }
  const caseUpdated = await tx.update(researchEvalRunCases).set({
    status: allPassed ? "passed" : "failed",
    metricsComplete: true,
    traceVerified: true,
    judgePairVerified: false,
    latencyMs: Math.max(0, receipt.latencyMs),
    inputTokens: 0,
    outputTokens: 0,
    costMicros: 0,
    failureCode: allPassed ? null : "seed_rule_metric_failed",
    completedAt,
    version: row.runCase.version + 1
  }).where(and(
    eq(researchEvalRunCases.id, row.runCase.id),
    eq(researchEvalRunCases.version, row.runCase.version),
    eq(researchEvalRunCases.status, "running")
  ));
  if (affectedRows(caseUpdated) !== 1) throw new ResearchEvalStoreError("lease_lost", "评测用例已被其他 worker 接管");
  const started = run.startedAt?.getTime() ?? completedAt.getTime();
  const runUpdated = await tx.update(researchEvalRuns).set({
    status: allPassed ? "completed" : "failed",
    phase: "report",
    activeWallTimeMs: Math.max(0, Math.min(run.maxWallTimeMs, completedAt.getTime() - started)),
    errorCategory: allPassed ? null : "seed_metric_failed",
    completedAt,
    heartbeatAt: completedAt,
    leaseOwner: null,
    leaseExpiresAt: null,
    nextAttemptAt: null,
    version: run.version + 1
  }).where(and(
    eq(researchEvalRuns.id, run.id),
    eq(researchEvalRuns.version, run.version),
    eq(researchEvalRuns.status, "running"),
    eq(researchEvalRuns.leaseOwner, input.owner)
  ));
  if (affectedRows(runUpdated) !== 1) throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
  await tx.insert(auditLogs).values({
    actorId: null,
    actorRole: "system",
    action: "research_eval.complete",
    targetType: "research_eval_run",
    targetId: run.publicId,
    afterValue: {
      status: allPassed ? "completed" : "failed",
      datasetKind: "seed",
      caseCount: 1,
      candidateCalls: 1,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      externalProcessing: false
    },
    outcome: allPassed ? "success" : "failure"
  });
  return allPassed ? "completed" as const : "failed" as const;
}

async function completeResearchEvalProductBatchCase(tx: EvalTransaction, input: {
  run: ResearchEvalRunRow;
  owner: string;
  execution: ResearchEvalTraceModelCallResult | null | undefined;
  prepared: Extract<ResearchEvalProductBatchPreparation, { status: "ready" }> | null | undefined;
}) {
  const run = input.run;
  if (!input.execution || !input.prepared) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测缺少固定零外发回放结果");
  }
  const descriptor = await loadStoredDatasetDescriptor(tx, {
    projectId: run.projectId,
    datasetId: run.datasetId,
    lockRows: true
  });
  if (descriptor.datasetKind !== RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
    || descriptor.datasetHash !== run.datasetHash
    || descriptor.fixtureBundleHash !== run.fixtureBundleHash
    || descriptor.processingPolicyVersion !== run.processingPolicyVersion) {
    return await markResearchEvalRunStale(tx, run, "product_batch_dataset_stale")
      ? "stale" as const : "lease_lost" as const;
  }
  const [row] = await tx.select({
    runCase: researchEvalRunCases,
    evalCase: researchEvalCases,
    trace: researchEvalCaseTraces,
    modelCall: researchEvalModelCalls,
    reservation: researchEvalBudgetReservations
  }).from(researchEvalRunCases).innerJoin(researchEvalCases, and(
    eq(researchEvalCases.projectId, researchEvalRunCases.projectId),
    eq(researchEvalCases.datasetId, researchEvalRunCases.datasetId),
    eq(researchEvalCases.id, researchEvalRunCases.evalCaseId)
  )).innerJoin(researchEvalCaseTraces, and(
    eq(researchEvalCaseTraces.projectId, researchEvalRunCases.projectId),
    eq(researchEvalCaseTraces.evalRunId, researchEvalRunCases.evalRunId),
    eq(researchEvalCaseTraces.runCaseId, researchEvalRunCases.id)
  )).innerJoin(researchEvalModelCalls, and(
    eq(researchEvalModelCalls.projectId, researchEvalRunCases.projectId),
    eq(researchEvalModelCalls.evalRunId, researchEvalRunCases.evalRunId),
    eq(researchEvalModelCalls.runCaseId, researchEvalRunCases.id),
    eq(researchEvalModelCalls.callKind, "candidate"),
    eq(researchEvalModelCalls.status, "running")
  )).innerJoin(researchEvalBudgetReservations, and(
    eq(researchEvalBudgetReservations.projectId, researchEvalRunCases.projectId),
    eq(researchEvalBudgetReservations.evalRunId, researchEvalRunCases.evalRunId),
    eq(researchEvalBudgetReservations.runCaseId, researchEvalRunCases.id),
    eq(researchEvalBudgetReservations.modelCallId, researchEvalModelCalls.id),
    eq(researchEvalBudgetReservations.id, input.prepared.reservationId),
    eq(researchEvalBudgetReservations.requestHash, input.prepared.reservationRequestHash),
    eq(researchEvalBudgetReservations.status, "reserved")
  )).where(and(
    eq(researchEvalRunCases.evalRunId, run.id),
    eq(researchEvalRunCases.id, input.prepared.runCaseId),
    eq(researchEvalModelCalls.id, input.prepared.modelCallId)
  )).for("update").limit(1);
  const frozenCase = row ? descriptor.cases.find((item) => item.ordinal === row.evalCase.ordinal) : null;
  if (!row || row.runCase.status !== "running" || row.trace.traceScope !== "product_lineage"
    || !frozenCase || frozenCase.caseHash !== row.evalCase.caseHash
    || frozenCase.fixtureHash !== row.evalCase.fixtureHash
    || row.runCase.definitionHash !== row.evalCase.caseHash) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测执行账本不完整");
  }
  let binding: SeedBindingSnapshot;
  let lineage: FrozenProductLineageSnapshot | null;
  try {
    lineage = frozenProductLineageFromTrace(row.trace);
    if (!lineage) throw new ResearchEvalStoreError("conflict", "产品批量评测 trace 缺少产品血缘");
    binding = await assertSeedBindingCurrent(tx, {
      projectId: run.projectId,
      actorId: run.confirmedBy,
      snapshot: {
        agentRunId: row.trace.agentRunId,
        bindingVersion: row.trace.bindingVersion,
        bindingHash: row.trace.bindingHash
      }
    });
    await assertProductLineageCurrent(tx, {
      projectId: run.projectId,
      agentRunId: binding.agentRunId,
      frozen: lineage
    });
  } catch (error) {
    if (!(error instanceof ResearchEvalStoreError)) throw error;
    return await markResearchEvalRunStale(tx, run, "product_batch_trace_stale")
      ? "stale" as const : "lease_lost" as const;
  }
  const source: ResearchEvalProductBatchSource = {
    goal: binding.goal,
    answer: binding.answer,
    bindingHash: binding.bindingHash,
    productLineage: lineage
  };
  if (createResearchEvalProductBatchFixtureHash(source) !== row.evalCase.fixtureHash) {
    return await markResearchEvalRunStale(tx, run, "product_batch_fixture_stale")
      ? "stale" as const : "lease_lost" as const;
  }
  const trace: ResearchEvalProductTraceInput = {
    agentRunId: binding.agentRunId,
    bindingVersion: binding.bindingVersion,
    bindingHash: binding.bindingHash,
    goal: binding.goal,
    answer: binding.answer
  };
  const traceInputHash = createResearchEvalProductTraceInputHash(trace);
  const expectedIdentity: ResearchEvalZeroExternalIdentity = {
    executionMode: "zero_external",
    datasetHash: run.datasetHash,
    caseHash: row.evalCase.caseHash,
    fixtureHash: row.evalCase.fixtureHash,
    traceInputHash,
    processingPolicyVersion: RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
    candidateModelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
    modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
    providerAlias: RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER
  };
  assertResearchEvalZeroExternalCapability(input.prepared.capability, expectedIdentity);
  if (stableResearchEvalJson(input.prepared.identity) !== stableResearchEvalJson(expectedIdentity)) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测 prepared identity 已漂移");
  }
  assertResearchEvalTraceModelCallResult(trace, input.execution, { allowCapture: process.env.NODE_ENV === "test" });
  const receipt = input.execution.receipt;
  if (run.candidateModelAlias !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS
    || row.modelCall.modelAlias !== run.candidateModelAlias
    || receipt.modelAlias !== run.candidateModelAlias
    || row.modelCall.modelVersion !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION
    || receipt.modelVersion !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION
    || row.modelCall.providerAlias !== RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER
    || receipt.providerAlias !== RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER
    || row.modelCall.dispatchState !== "none" || row.modelCall.usageSource !== "none"
    || row.modelCall.dispatchNonce !== null || row.modelCall.providerRequestKey !== null
    || row.modelCall.dispatchOwner !== null || row.modelCall.dispatchStartedAt !== null
    || row.modelCall.inputTokens !== 0 || row.modelCall.outputTokens !== 0 || row.modelCall.costMicros !== 0
    || row.modelCall.promptVersion !== RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION
    || receipt.executionContractVersion !== RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION
    || row.modelCall.schemaVersion !== RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION
    || receipt.receiptSchemaVersion !== RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION
    || row.modelCall.inputHash !== traceInputHash
    || row.modelCall.inputHash !== input.prepared.inputHash
    || receipt.inputHash !== traceInputHash) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测回执与冻结账本不一致");
  }
  const completedAt = new Date(receipt.completedAt);
  if (!Number.isFinite(completedAt.getTime())) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测回执时间无效");
  }
  const allPassed = await recordResearchEvalSeedMetrics(tx, {
    run,
    runCaseId: row.runCase.id,
    execution: input.execution
  });
  await settleResearchEvalBudget(tx, {
    runId: run.id,
    modelCallId: row.modelCall.id,
    reservationId: row.reservation.id,
    owner: input.owner,
    requestHash: input.prepared.reservationRequestHash,
    actual: { inputTokens: 0, outputTokens: 0, costMicros: 0 }
  });
  const modelCallUpdated = await tx.update(researchEvalModelCalls).set({
    status: "succeeded",
    providerAlias: receipt.providerAlias,
    receiptHash: receipt.receiptHash,
    inputTokens: 0,
    outputTokens: 0,
    costMicros: 0,
    latencyMs: Math.max(0, receipt.latencyMs),
    completedAt
  }).where(and(
    eq(researchEvalModelCalls.id, row.modelCall.id),
    eq(researchEvalModelCalls.status, "running"),
    eq(researchEvalModelCalls.inputHash, input.prepared.inputHash)
  ));
  if (affectedRows(modelCallUpdated) !== 1) {
    throw new ResearchEvalStoreError("lease_lost", "产品批量评测模型调用已被并发结算");
  }
  const caseUpdated = await tx.update(researchEvalRunCases).set({
    status: allPassed ? "passed" : "failed",
    metricsComplete: true,
    traceVerified: true,
    judgePairVerified: false,
    latencyMs: Math.max(0, receipt.latencyMs),
    inputTokens: 0,
    outputTokens: 0,
    costMicros: 0,
    failureCode: allPassed ? null : "product_batch_rule_metric_failed",
    completedAt,
    version: row.runCase.version + 1
  }).where(and(
    eq(researchEvalRunCases.id, row.runCase.id),
    eq(researchEvalRunCases.version, row.runCase.version),
    eq(researchEvalRunCases.status, "running")
  ));
  if (affectedRows(caseUpdated) !== 1) {
    throw new ResearchEvalStoreError("lease_lost", "产品批量评测用例已被并发结算");
  }
  const statusRows = await tx.select({ status: researchEvalRunCases.status })
    .from(researchEvalRunCases).where(eq(researchEvalRunCases.evalRunId, run.id)).for("update");
  if (statusRows.length !== descriptor.caseCount) {
    throw new ResearchEvalStoreError("conflict", "产品批量评测用例聚合账本不完整");
  }
  const outcome = resolveResearchEvalProductBatchRunOutcome(statusRows.map((item) => item.status));
  const startedAt = run.startedAt?.getTime() ?? completedAt.getTime();
  const runUpdated = await tx.update(researchEvalRuns).set(outcome === "progressed" ? {
    status: "queued",
    phase: "prepare",
    activeWallTimeMs: Math.max(0, Math.min(run.maxWallTimeMs, completedAt.getTime() - startedAt)),
    errorCategory: null,
    heartbeatAt: completedAt,
    leaseOwner: null,
    leaseExpiresAt: null,
    nextAttemptAt: null,
    version: run.version + 1
  } : {
    status: outcome,
    phase: "report",
    activeWallTimeMs: Math.max(0, Math.min(run.maxWallTimeMs, completedAt.getTime() - startedAt)),
    errorCategory: outcome === "completed" ? null : "product_batch_metric_failed",
    completedAt,
    heartbeatAt: completedAt,
    leaseOwner: null,
    leaseExpiresAt: null,
    nextAttemptAt: null,
    version: run.version + 1
  }).where(and(
    eq(researchEvalRuns.id, run.id),
    eq(researchEvalRuns.version, run.version),
    eq(researchEvalRuns.status, "running"),
    eq(researchEvalRuns.leaseOwner, input.owner)
  ));
  if (affectedRows(runUpdated) !== 1) throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
  await tx.insert(auditLogs).values({
    actorId: null,
    actorRole: "system",
    action: outcome === "progressed" ? "research_eval.case_complete" : "research_eval.complete",
    targetType: "research_eval_run",
    targetId: run.publicId,
    afterValue: {
      status: outcome === "progressed" ? "queued" : outcome,
      datasetKind: RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND,
      caseCount: descriptor.caseCount,
      terminalCases: statusRows.filter((item) => item.status !== "pending").length,
      externalProcessing: false,
      realJudgeCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0
    },
    outcome: outcome === "failed" ? "failure" : "success"
  });
  return outcome;
}

async function completeResearchEvalJudgeCanaryRun(tx: EvalTransaction, input: {
  run: ResearchEvalRunRow;
  owner: string;
  execution: ResearchEvalJudgeCanaryExecutionResult | null | undefined;
  prepared: Extract<ResearchEvalJudgeCanaryPreparation, { status: "ready" }> | null | undefined;
}) {
  if (!isResearchEvalJudgeCanaryEnvironmentAllowed()) {
    throw new ResearchEvalStoreError("configuration", "Judge 账本金丝雀执行环境未授权");
  }
  if (!input.execution || !input.prepared) {
    throw new ResearchEvalStoreError("conflict", "Judge 金丝雀缺少冻结执行结果");
  }
  assertResearchEvalJudgeCanaryExecutionResult(input.execution);
  const run = input.run;
  const ledger = prepareResearchEvalJudgeCanaryLedger();
  const [row] = await tx.select({ runCase: researchEvalRunCases, evalCase: researchEvalCases })
    .from(researchEvalRunCases).innerJoin(researchEvalCases, and(
      eq(researchEvalCases.projectId, researchEvalRunCases.projectId),
      eq(researchEvalCases.datasetId, researchEvalRunCases.datasetId),
      eq(researchEvalCases.id, researchEvalRunCases.evalCaseId)
    )).where(and(
      eq(researchEvalRunCases.evalRunId, run.id),
      eq(researchEvalRunCases.id, input.prepared.runCaseId),
      eq(researchEvalCases.caseKey, RESEARCH_EVAL_JUDGE_CANARY_CASE_KEY)
    )).for("update").limit(1);
  const calls = await tx.select().from(researchEvalModelCalls).where(and(
    eq(researchEvalModelCalls.evalRunId, run.id),
    eq(researchEvalModelCalls.runCaseId, input.prepared.runCaseId)
  )).orderBy(asc(researchEvalModelCalls.id)).for("update");
  const [pair] = await tx.select().from(researchEvalJudgePairs).where(and(
    eq(researchEvalJudgePairs.evalRunId, run.id),
    eq(researchEvalJudgePairs.runCaseId, input.prepared.runCaseId)
  )).for("update").limit(1);
  const candidate = calls.find((call) => call.callKind === "candidate");
  const judgeAb = calls.find((call) => call.callKind === "judge_ab");
  const judgeBa = calls.find((call) => call.callKind === "judge_ba");
  const [abReceipt, baReceipt] = input.execution.receipts;
  const preparedCalls = [
    { call: candidate, prepared: input.prepared.candidate, callKind: "candidate" as const },
    { call: judgeAb, prepared: input.prepared.judgeAb, callKind: "judge_ab" as const },
    { call: judgeBa, prepared: input.prepared.judgeBa, callKind: "judge_ba" as const }
  ];
  if (!row || row.runCase.status !== "running" || row.evalCase.caseHash !== ledger.caseHash
    || row.evalCase.fixtureHash !== ledger.fixtureHash || calls.length !== 3 || !pair
    || pair.status !== "pending" || pair.candidateCallId !== candidate?.id
    || pair.judgeAbCallId !== judgeAb?.id || pair.judgeBaCallId !== judgeBa?.id
    || pair.orderCommitHash !== ledger.orderCommitHash || pair.rubricHash !== ledger.rubricHash
    || preparedCalls.some(({ call, prepared, callKind }) => !call || call.id !== prepared.modelCallId
      || call.callKind !== callKind || call.status !== "running" || call.inputHash !== prepared.inputHash)
    || run.candidateModelAlias !== RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS
    || run.judgeModelAlias !== RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS
    || candidate?.inputHash !== ledger.candidateInputHash
    || judgeAb?.inputHash !== ledger.orders[0].inputHash || judgeAb.orderHash !== ledger.orders[0].orderHash
    || judgeBa?.inputHash !== ledger.orders[1].inputHash || judgeBa.orderHash !== ledger.orders[1].orderHash
    || judgeAb?.rubricHash !== ledger.rubricHash || judgeBa?.rubricHash !== ledger.rubricHash
    || abReceipt.callKind !== "judge_ab" || baReceipt.callKind !== "judge_ba"
    || abReceipt.inputHash !== judgeAb?.inputHash || baReceipt.inputHash !== judgeBa?.inputHash
    || abReceipt.orderHash !== judgeAb?.orderHash || baReceipt.orderHash !== judgeBa?.orderHash
    || abReceipt.rubricHash !== pair.rubricHash || baReceipt.rubricHash !== pair.rubricHash
    || input.execution.aggregate.status !== "agreed"
    || input.execution.aggregate.outcome !== RESEARCH_EVAL_JUDGE_CANARY_CASE.expectedNormalizedDecision) {
    throw new ResearchEvalStoreError("conflict", "Judge 金丝雀回执与冻结血缘不一致");
  }

  for (const { call, prepared } of preparedCalls) {
    if (!call) throw new ResearchEvalStoreError("conflict", "Judge 金丝雀调用账本缺失");
    await settleResearchEvalBudget(tx, {
      runId: run.id,
      modelCallId: call.id,
      reservationId: prepared.reservationId,
      owner: input.owner,
      requestHash: prepared.reservationRequestHash,
      actual: { inputTokens: 0, outputTokens: 0, costMicros: 0 }
    });
  }

  const completedAt = new Date();
  const candidateReceiptHash = researchEvalSha256({
    receiptSchemaVersion: RESEARCH_EVAL_JUDGE_CANARY_RECEIPT_SCHEMA_VERSION,
    callKind: "candidate",
    inputHash: ledger.candidateInputHash,
    outputHash: ledger.candidateOutputHash,
    zeroUsage: true
  });
  const callUpdates = [
    {
      call: candidate!, receiptHash: candidateReceiptHash, outputHash: ledger.candidateOutputHash,
      positionDecision: null, latencyMs: 0
    },
    {
      call: judgeAb!, receiptHash: abReceipt.receiptHash, outputHash: abReceipt.outputHash,
      positionDecision: abReceipt.decision, latencyMs: abReceipt.latencyMs
    },
    {
      call: judgeBa!, receiptHash: baReceipt.receiptHash, outputHash: baReceipt.outputHash,
      positionDecision: baReceipt.decision, latencyMs: baReceipt.latencyMs
    }
  ];
  for (const update of callUpdates) {
    const updated = await tx.update(researchEvalModelCalls).set({
      status: "succeeded",
      receiptHash: update.receiptHash,
      outputHash: update.outputHash,
      positionDecision: update.positionDecision,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      latencyMs: update.latencyMs,
      completedAt
    }).where(and(
      eq(researchEvalModelCalls.id, update.call.id),
      eq(researchEvalModelCalls.status, "running"),
      eq(researchEvalModelCalls.inputHash, update.call.inputHash)
    ));
    if (affectedRows(updated) !== 1) throw new ResearchEvalStoreError("lease_lost", "Judge 金丝雀调用已被并发结算");
  }
  const pairUpdated = await tx.update(researchEvalJudgePairs).set({
    status: "agreed",
    outcome: input.execution.aggregate.outcome,
    resultHash: input.execution.aggregate.resultHash,
    completedAt
  }).where(and(
    eq(researchEvalJudgePairs.id, pair.id),
    eq(researchEvalJudgePairs.status, "pending")
  ));
  if (affectedRows(pairUpdated) !== 1) throw new ResearchEvalStoreError("lease_lost", "Judge 金丝雀 pair 已被并发结算");

  for (const definition of RESEARCH_EVAL_JUDGE_CANARY_METRIC_DEFINITIONS) {
    await tx.insert(researchEvalMetrics).values({
      projectId: run.projectId,
      evalRunId: run.id,
      runCaseId: row.runCase.id,
      evaluatorType: definition.evaluatorType,
      metricName: definition.name,
      value: "1.000000",
      threshold: definition.threshold,
      direction: definition.direction,
      passed: true,
      definitionHash: definition.definitionHash
    });
  }
  const caseUpdated = await tx.update(researchEvalRunCases).set({
    status: "passed",
    metricsComplete: true,
    traceVerified: true,
    judgePairVerified: true,
    latencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    costMicros: 0,
    failureCode: null,
    completedAt,
    version: row.runCase.version + 1
  }).where(and(
    eq(researchEvalRunCases.id, row.runCase.id),
    eq(researchEvalRunCases.version, row.runCase.version),
    eq(researchEvalRunCases.status, "running")
  ));
  if (affectedRows(caseUpdated) !== 1) throw new ResearchEvalStoreError("lease_lost", "Judge 金丝雀用例已被并发结算");
  const startedAt = run.startedAt?.getTime() ?? completedAt.getTime();
  const runUpdated = await tx.update(researchEvalRuns).set({
    status: "completed",
    phase: "report",
    activeWallTimeMs: Math.max(0, Math.min(run.maxWallTimeMs, completedAt.getTime() - startedAt)),
    errorCategory: null,
    completedAt,
    heartbeatAt: completedAt,
    leaseOwner: null,
    leaseExpiresAt: null,
    nextAttemptAt: null,
    version: run.version + 1
  }).where(and(
    eq(researchEvalRuns.id, run.id),
    eq(researchEvalRuns.version, run.version),
    eq(researchEvalRuns.status, "running"),
    eq(researchEvalRuns.leaseOwner, input.owner)
  ));
  if (affectedRows(runUpdated) !== 1) throw new ResearchEvalStoreError("lease_lost", "Judge 金丝雀租约已失效");
  await tx.insert(auditLogs).values({
    actorId: null,
    actorRole: "system",
    action: "research_eval.complete",
    targetType: "research_eval_run",
    targetId: run.publicId,
    afterValue: {
      status: "completed",
      datasetKind: "judge_canary",
      caseCount: 1,
      ledgerEntries: { candidate: 1, judgeReceipts: 2 },
      externalModelCalls: 0,
      realJudgeCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0
    },
    outcome: "success"
  });
  return "completed" as const;
}

export async function completeResearchEvalRun(input: {
  runId: number;
  owner: string;
  execution?: ResearchEvalTraceModelCallResult | ResearchEvalJudgeCanaryExecutionResult | null;
  prepared?: Extract<ResearchEvalPreparation, { status: "ready" }> | ResearchEvalSeedPreparedLedger | null;
}) {
  return db.transaction(async (tx) => {
    const [identity] = await tx.select({ projectId: researchEvalRuns.projectId, confirmedBy: researchEvalRuns.confirmedBy })
      .from(researchEvalRuns).where(eq(researchEvalRuns.id, input.runId)).limit(1);
    if (!identity) return "lease_lost" as const;
    try {
      await lockProjectWriter(tx, identity.projectId, identity.confirmedBy);
    } catch (error) {
      if (error instanceof ResearchEvalStoreError) {
        const [staleRun] = await tx.select().from(researchEvalRuns)
          .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
        if (!staleRun || staleRun.status !== "running" || staleRun.leaseOwner !== input.owner) return "lease_lost" as const;
        return await markResearchEvalRunStale(tx, staleRun, "authorization_or_project_stale")
          ? "stale" as const : "lease_lost" as const;
      }
      throw error;
    }
    const [run] = await tx.select().from(researchEvalRuns).where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
    if (!run || run.status !== "running" || run.leaseOwner !== input.owner) return "lease_lost" as const;
    const datasetKind = datasetKindFromRun(run);
    if (datasetKind === "seed") {
      const seedPrepared = input.prepared && (!("kind" in input.prepared) || input.prepared.kind === "seed")
        ? input.prepared : null;
      return completeResearchEvalSeedRun(tx, {
        run,
        owner: input.owner,
        execution: input.execution as ResearchEvalTraceModelCallResult | null | undefined,
        prepared: seedPrepared
      });
    }
    if (datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND) {
      return completeResearchEvalProductBatchCase(tx, {
        run,
        owner: input.owner,
        execution: input.execution as ResearchEvalTraceModelCallResult | null | undefined,
        prepared: input.prepared && "kind" in input.prepared
          && input.prepared.kind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
          ? input.prepared : null
      });
    }
    if (datasetKind === "judge_canary") {
      return completeResearchEvalJudgeCanaryRun(tx, {
        run,
        owner: input.owner,
        execution: input.execution as ResearchEvalJudgeCanaryExecutionResult | null | undefined,
        prepared: input.prepared && "kind" in input.prepared && input.prepared.kind === "judge_canary"
          ? input.prepared : null
      });
    }
    const [dataset] = await tx.select().from(researchEvalDatasets).where(and(
      eq(researchEvalDatasets.projectId, run.projectId), eq(researchEvalDatasets.id, run.datasetId)
    )).for("update").limit(1);
    const rows = await tx.select({ runCase: researchEvalRunCases, evalCase: researchEvalCases })
      .from(researchEvalRunCases).innerJoin(researchEvalCases, and(
        eq(researchEvalCases.projectId, researchEvalRunCases.projectId),
        eq(researchEvalCases.datasetId, researchEvalRunCases.datasetId),
        eq(researchEvalCases.id, researchEvalRunCases.evalCaseId)
      )).where(eq(researchEvalRunCases.evalRunId, run.id)).orderBy(asc(researchEvalCases.ordinal)).for("update");
    const datasetValid = Boolean(dataset && dataset.status === "published"
      && dataset.manifestHash === RESEARCH_EVAL_CANARY_MANIFEST_HASH
      && dataset.manifestHash === run.datasetHash
      && dataset.fixtureBundleHash === RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH
      && researchEvalSha256(dataset.manifestDocument) === dataset.manifestHash);
    const definitions = rows.map((row) => definitionFromRow(row.evalCase.definitionDocument));
    const fixturesValid = rows.length === RESEARCH_EVAL_CANARY_CASES.length && rows.every((row, index) => {
      const definition = definitions[index];
      return Boolean(definition && row.evalCase.caseHash === caseDefinitionHash(definition)
        && row.evalCase.fixtureHash === caseFixtureHash(definition)
        && row.runCase.definitionHash === row.evalCase.caseHash);
    });
    const ledgerValid = rows.length === RESEARCH_EVAL_CANARY_CASES.length
      && new Set(rows.map((row) => row.evalCase.caseKey)).size === RESEARCH_EVAL_CANARY_CASES.length
      && rows.every((row, index) => row.evalCase.ordinal === index && row.runCase.status === "pending");
    let allPassed = true;
    const started = run.startedAt?.getTime() ?? Date.now();
    const completedAt = new Date();
    for (let index = 0; index < rows.length; index += 1) {
      const { runCase, evalCase } = rows[index];
      const definition = definitions[index];
      if (!definition) throw new ResearchEvalStoreError("conflict", "评测用例定义不受支持");
      const passed = definition.code === "dataset_manifest_integrity" ? datasetValid
        : definition.code === "case_fixture_integrity" ? fixturesValid
          : definition.code === "project_authority_current" ? true
            : ledgerValid;
      allPassed &&= passed;
      await tx.insert(researchEvalMetrics).values({
        projectId: run.projectId,
        evalRunId: run.id,
        runCaseId: runCase.id,
        evaluatorType: definition.metric.evaluatorType,
        metricName: definition.metric.name,
        value: passed ? "1.000000" : "0.000000",
        threshold: definition.metric.threshold,
        direction: definition.metric.direction,
        passed,
        definitionHash: researchEvalSha256(definition.metric)
      });
      await tx.update(researchEvalRunCases).set({
        status: passed ? "passed" : "failed",
        version: runCase.version + 1,
        attempt: runCase.attempt + 1,
        metricsComplete: true,
        traceVerified: true,
        judgePairVerified: false,
        latencyMs: 0,
        failureCode: passed ? null : `canary_${definition.code}_failed`,
        startedAt: completedAt,
        completedAt
      }).where(and(eq(researchEvalRunCases.id, runCase.id), eq(researchEvalRunCases.version, runCase.version)));
    }
    const updated = await tx.update(researchEvalRuns).set({
      status: allPassed ? "completed" : "failed",
      phase: "report",
      completedAt,
      heartbeatAt: completedAt,
      leaseOwner: null,
      leaseExpiresAt: null,
      activeWallTimeMs: Math.max(0, Math.min(run.maxWallTimeMs, completedAt.getTime() - started)),
      errorCategory: allPassed ? null : "canary_invariant_failed",
      version: run.version + 1
    }).where(and(eq(researchEvalRuns.id, run.id), eq(researchEvalRuns.version, run.version), eq(researchEvalRuns.leaseOwner, input.owner)));
    if (affectedRows(updated) !== 1) throw new ResearchEvalStoreError("lease_lost", "评测租约已失效");
    await tx.insert(auditLogs).values({
      actorId: null,
      actorRole: "system",
      action: "research_eval.complete",
      targetType: "research_eval_run",
      targetId: run.publicId,
      afterValue: { status: allPassed ? "completed" : "failed", caseCount: rows.length, externalProcessing: false },
      outcome: allPassed ? "success" : "failure"
    });
    return allPassed ? "completed" as const : "failed" as const;
  });
}

export async function failResearchEvalRun(input: { runId: number; owner: string; category: string }) {
  return db.transaction(async (tx) => {
    const [identity] = await tx.select({
      projectId: researchEvalRuns.projectId,
      confirmedBy: researchEvalRuns.confirmedBy
    }).from(researchEvalRuns).where(eq(researchEvalRuns.id, input.runId)).limit(1);
    if (!identity) return false;
    try {
      await lockProjectWriter(tx, identity.projectId, identity.confirmedBy);
    } catch (error) {
      if (!(error instanceof ResearchEvalStoreError)) throw error;
      const [stale] = await tx.select().from(researchEvalRuns)
        .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
      if (!stale || stale.status !== "running" || stale.leaseOwner !== input.owner) return false;
      return markResearchEvalRunStale(tx, stale, "authorization_or_project_stale");
    }
    const [run] = await tx.select().from(researchEvalRuns)
      .where(eq(researchEvalRuns.id, input.runId)).for("update").limit(1);
    if (!run || run.status !== "running" || run.leaseOwner !== input.owner) return false;
    const now = new Date();
    const category = input.category.slice(0, 64);
    await pessimisticallySettleArmedResearchEvalDispatchesAfterRunLock(tx, run, now);
    await releaseAllResearchEvalBudgetReservations(tx, { runId: run.id, settledAt: now });
    await terminalizePendingJudgePairs(tx, {
      runId: run.id,
      status: "error",
      reason: category,
      completedAt: now
    });
    await tx.update(researchEvalModelCalls).set({ status: "failed", errorCategory: category, completedAt: now })
      .where(and(
        eq(researchEvalModelCalls.evalRunId, run.id),
        or(eq(researchEvalModelCalls.status, "pending"), eq(researchEvalModelCalls.status, "running"))
      ));
    await tx.update(researchEvalRunCases).set({
      status: "error",
      failureCode: category.slice(0, 80),
      completedAt: now,
      version: sql`${researchEvalRunCases.version} + 1`
    }).where(and(
      eq(researchEvalRunCases.evalRunId, run.id),
      or(eq(researchEvalRunCases.status, "pending"), eq(researchEvalRunCases.status, "running"))
    ));
    const result = await tx.update(researchEvalRuns).set({
      status: "failed", phase: "report", errorCategory: category,
      completedAt: now, heartbeatAt: now, leaseOwner: null, leaseExpiresAt: null, nextAttemptAt: null,
      version: run.version + 1
    }).where(and(
      eq(researchEvalRuns.id, run.id),
      eq(researchEvalRuns.version, run.version),
      eq(researchEvalRuns.status, "running"),
      eq(researchEvalRuns.leaseOwner, input.owner)
    ));
    return affectedRows(result) === 1;
  });
}

export async function loadResearchEvalReport(projectId: number, runPublicId: string) {
  return db.transaction(async (tx) => {
  const [run] = await tx.select().from(researchEvalRuns).where(and(
    eq(researchEvalRuns.projectId, projectId),
    eq(researchEvalRuns.publicId, runPublicId)
  )).limit(1);
  if (!run) return null;
  if (run.status !== "completed" && run.status !== "failed") {
    throw new ResearchEvalStoreError("conflict", "正式评测报告仅在 completed 或 failed 后生成");
  }
  const datasetKind = datasetKindFromRun(run);
  if (!datasetKind) throw new ResearchEvalStoreError("configuration", "评测数据集版本不受支持");
  const descriptor = await loadStoredDatasetDescriptor(tx, {
    projectId: run.projectId,
    datasetId: run.datasetId,
    allowRetired: true
  });
  if (descriptor.datasetHash !== run.datasetHash || descriptor.fixtureBundleHash !== run.fixtureBundleHash
    || (datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
      && descriptor.processingPolicyVersion !== run.processingPolicyVersion)) {
    throw new ResearchEvalStoreError("conflict", "评测报告数据集 descriptor 已漂移");
  }
  const rows = await tx.select({
    casePublicId: researchEvalRunCases.publicId,
    caseKey: researchEvalCases.caseKey,
    ordinal: researchEvalCases.ordinal,
    status: researchEvalRunCases.status,
    failureCode: researchEvalRunCases.failureCode,
    latencyMs: researchEvalRunCases.latencyMs,
    runCaseTraceVerified: researchEvalRunCases.traceVerified,
    evaluatorType: researchEvalMetrics.evaluatorType,
    metricName: researchEvalMetrics.metricName,
    value: researchEvalMetrics.value,
    threshold: researchEvalMetrics.threshold,
    direction: researchEvalMetrics.direction,
    passed: researchEvalMetrics.passed,
    traceScope: researchEvalCaseTraces.traceScope,
    traceBindingVersion: researchEvalCaseTraces.bindingVersion,
    lineageContractVersion: researchEvalCaseTraces.lineageContractVersion,
    lineageManifestHash: researchEvalCaseTraces.lineageManifestHash,
    lineageSourceCount: researchEvalCaseTraces.lineageSourceCount,
    lineageClaimCount: researchEvalCaseTraces.lineageClaimCount,
    lineageEvidenceCount: researchEvalCaseTraces.lineageEvidenceCount,
    lineageArtifactCount: researchEvalCaseTraces.lineageArtifactCount,
    traceVerifiedAt: researchEvalCaseTraces.verifiedAt
  }).from(researchEvalRunCases).innerJoin(researchEvalCases, and(
    eq(researchEvalCases.projectId, researchEvalRunCases.projectId),
    eq(researchEvalCases.datasetId, researchEvalRunCases.datasetId),
    eq(researchEvalCases.id, researchEvalRunCases.evalCaseId)
  )).leftJoin(researchEvalMetrics, and(
    eq(researchEvalMetrics.projectId, researchEvalRunCases.projectId),
    eq(researchEvalMetrics.evalRunId, researchEvalRunCases.evalRunId),
    eq(researchEvalMetrics.runCaseId, researchEvalRunCases.id)
  )).leftJoin(researchEvalCaseTraces, and(
    eq(researchEvalCaseTraces.projectId, researchEvalRunCases.projectId),
    eq(researchEvalCaseTraces.evalRunId, researchEvalRunCases.evalRunId),
    eq(researchEvalCaseTraces.runCaseId, researchEvalRunCases.id)
  )).where(eq(researchEvalRunCases.evalRunId, run.id)).orderBy(asc(researchEvalCases.ordinal));
  const cases = new Map<string, {
    publicId: string;
    caseKey: string;
    ordinal: number;
    status: typeof researchEvalRunCases.$inferSelect.status;
    failureCode: string | null;
    latencyMs: number;
    trace: {
      verified: boolean;
      scope: "infrastructure" | "ledger" | "agent_binding" | "product_lineage";
      bindingVersion: number | null;
      productLineage?: FrozenProductLineageSnapshot;
    };
    metrics: Array<{
      evaluatorType: typeof researchEvalMetrics.$inferSelect.evaluatorType;
      name: string;
      value: string;
      threshold: string;
      direction: typeof researchEvalMetrics.$inferSelect.direction;
      passed: boolean;
    }>;
  }>();
  for (const row of rows) {
    let item = cases.get(row.casePublicId);
    if (!item) {
      const productLineage = datasetKind === "seed" && row.traceScope === "product_lineage"
        ? frozenProductLineageFromTrace({
          traceScope: row.traceScope,
          lineageContractVersion: row.lineageContractVersion,
          lineageManifestHash: row.lineageManifestHash,
          lineageSourceCount: row.lineageSourceCount,
          lineageClaimCount: row.lineageClaimCount,
          lineageEvidenceCount: row.lineageEvidenceCount,
          lineageArtifactCount: row.lineageArtifactCount
        })
        : null;
      if (datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND) {
        if (row.traceScope !== "product_lineage") {
          throw new ResearchEvalStoreError("conflict", "产品批量评测报告 trace scope 已漂移");
        }
        const frozen = frozenProductLineageFromTrace({
          traceScope: row.traceScope,
          lineageContractVersion: row.lineageContractVersion,
          lineageManifestHash: row.lineageManifestHash,
          lineageSourceCount: row.lineageSourceCount,
          lineageClaimCount: row.lineageClaimCount,
          lineageEvidenceCount: row.lineageEvidenceCount,
          lineageArtifactCount: row.lineageArtifactCount
        });
        if (!frozen) throw new ResearchEvalStoreError("conflict", "产品批量评测报告 trace 血缘不完整");
      }
      item = {
        publicId: row.casePublicId,
        caseKey: row.caseKey,
        ordinal: row.ordinal,
        status: row.status,
        failureCode: row.failureCode,
        latencyMs: row.latencyMs,
        trace: {
          verified: datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
            ? row.runCaseTraceVerified : row.runCaseTraceVerified || Boolean(row.traceVerifiedAt),
          scope: datasetKind === "seed" || datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
            ? row.traceScope === "product_lineage" ? "product_lineage" : "agent_binding"
            : datasetKind === "judge_canary" ? "ledger" : "infrastructure",
          bindingVersion: datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
            ? null : row.traceBindingVersion ?? null,
          ...(productLineage ? { productLineage } : {})
        },
        metrics: []
      };
      cases.set(row.casePublicId, item);
    }
    if (row.metricName && row.evaluatorType && row.value !== null && row.threshold !== null
      && row.direction && row.passed !== null) {
      item.metrics.push({
        evaluatorType: row.evaluatorType,
        name: row.metricName,
        value: row.value,
        threshold: row.threshold,
        direction: row.direction,
        passed: row.passed
      });
    }
  }
  const caseItems = [...cases.values()].sort((left, right) => left.ordinal - right.ordinal).map((item) => {
    const sortedMetrics = item.metrics.sort((left, right) => `${left.evaluatorType}:${left.name}`
      .localeCompare(`${right.evaluatorType}:${right.name}`));
    return {
      ...item,
      metric: sortedMetrics[0] ?? null,
      metrics: sortedMetrics
    };
  });
  if (caseItems.length !== descriptor.caseCount
    || new Set(caseItems.map((item) => item.ordinal)).size !== descriptor.caseCount
    || caseItems.some((item, index) => item.ordinal !== descriptor.cases[index]?.ordinal)) {
    throw new ResearchEvalStoreError("conflict", "评测报告用例数量或 ordinal 已漂移");
  }
  let summary: {
    ledgerEntries: { candidate: number; judgeReceipts: number };
    judgePair: {
      status: "agreed" | "conflict" | "error" | "stale";
      outcome: "candidate_a" | "candidate_b" | "tie" | "uncertain" | null;
    };
    externalModelCalls: 0;
    realJudgeCalls: 0;
  } | ReturnType<typeof createResearchEvalProductBatchSafeSummary> | null = null;
  if (datasetKind === "judge_canary") {
    const [pair] = await tx.select({
      status: researchEvalJudgePairs.status,
      outcome: researchEvalJudgePairs.outcome
    }).from(researchEvalJudgePairs).where(eq(researchEvalJudgePairs.evalRunId, run.id)).limit(1);
    const calls = await tx.select({
      callKind: researchEvalModelCalls.callKind,
      status: researchEvalModelCalls.status
    })
      .from(researchEvalModelCalls).where(eq(researchEvalModelCalls.evalRunId, run.id));
    if (pair && pair.status !== "pending") {
      summary = {
        ledgerEntries: {
          candidate: calls.filter((call) => call.callKind === "candidate").length,
          judgeReceipts: calls.filter((call) => (call.callKind === "judge_ab" || call.callKind === "judge_ba")
            && call.status === "succeeded").length
        },
        judgePair: { status: pair.status, outcome: pair.outcome },
        externalModelCalls: 0,
        realJudgeCalls: 0
      };
    }
  }
  if (datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND) {
    const calls = await tx.select({
      callKind: researchEvalModelCalls.callKind,
      status: researchEvalModelCalls.status,
      dispatchState: researchEvalModelCalls.dispatchState,
      usageSource: researchEvalModelCalls.usageSource,
      inputTokens: researchEvalModelCalls.inputTokens,
      outputTokens: researchEvalModelCalls.outputTokens,
      costMicros: researchEvalModelCalls.costMicros
    }).from(researchEvalModelCalls).where(eq(researchEvalModelCalls.evalRunId, run.id));
    summary = createResearchEvalProductBatchSafeSummary({
      caseCount: descriptor.caseCount,
      cases: caseItems,
      calls
    });
  }
  const [view] = await loadResearchEvalRunViewsInTransaction(tx, [run]);
  if (!view) throw new ResearchEvalStoreError("conflict", "评测报告运行快照不存在");
  return {
    run,
    view,
    cases: caseItems,
    summary,
    reportHash: researchEvalSha256({
      run: { publicId: run.publicId, status: run.status, versionBundleHash: run.versionBundleHash },
      summary,
      cases: caseItems.map((item) => ({
        caseKey: item.caseKey,
        status: item.status,
        traceVerified: item.trace.verified,
        traceScope: item.trace.scope,
        ...(item.trace.productLineage ? { productLineage: item.trace.productLineage } : {}),
        metrics: item.metrics.map((metric) => ({
          evaluatorType: metric.evaluatorType,
          name: metric.name,
          value: metric.value,
          threshold: metric.threshold,
          direction: metric.direction,
          passed: metric.passed
        }))
      }))
    })
  };
  });
}

export function describeResearchEvalCanary() {
  return {
    datasetVersion: RESEARCH_EVAL_CANARY_DATASET_VERSION,
    maturity: "canary" as const,
    externalProcessing: false,
    caseCount: RESEARCH_EVAL_CANARY_CASES.length,
    manifestHash: RESEARCH_EVAL_CANARY_MANIFEST_HASH,
    fixtureBundleHash: RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH,
    disclaimer: "仅验证评测运行账本、权限、幂等、租约与服务端聚合，不评价模型或科研答案质量。",
    canonicalDocumentHash: researchEvalSha256(stableResearchEvalJson(RESEARCH_EVAL_CANARY_MANIFEST))
  };
}
