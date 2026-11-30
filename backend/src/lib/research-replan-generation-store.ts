import { createHash, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, gt, inArray, lte, max, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  agentRunEvents, agentRunReplans, agentRunResearchBindings, agentRunResearchSources, agentRuns, agentRunSteps, auditLogs,
  manuscriptRevisions, manuscriptSections, projectMembers, researchContextPackets, researchContextPacketItems,
  researchCorpusSources, researchCorpusSourceHeads, researchSourceObjects, researchSourceChunks, researchSummaryNodes,
  researchManuscripts, researchPlans, researchPlanVersions, researchPlanNodeRuns, researchProjects,
  researchReplanGenerationJobs as jobs, researchSources, sourceSnapshots
} from "../db/schema.js";
import type { AgentRunTransaction as Tx } from "./agent-run-store.js";
import type { FrozenReplanInput, Hash, CompiledRework, Compilation, Usage, ReworkProposal } from "./research-replan-generation-contract.js";
import type { PreparedReplanGenerationCall } from "./research-replan-generation-model.js";
import { freezeReplanInput, hashReplanInput, compileReworkProposal, ReplanGenerationInputError } from "./research-replan-generation-contract.js";
import { applyResearchPlanNodeConstraint, researchPlanNodeSpecHash, researchPlanExecutionBasisHashes, validateResearchPlan, ResearchPlanContractError } from "./research-plan-contract.js";
import { assertGeneratedPlanContentVisible } from "./research-generated-plan-visibility.js";
import {
  readResearchNodeBudgetLedger, hasResearchNodeUsageOverrun, replanBudgetArgsSchema,
  researchNodeUsageSchema, settleResearchModelCallInTransaction, ResearchNodeBudgetError
} from "./research-node-budget-store.js";

type AuditRecord = typeof auditLogs.$inferInsert;
export type GenerationStatus = "queued" | "running" | "ready" | "failed" | "cancelled" | "stale";
export type DispatchState = "unarmed" | "armed" | "received";
export interface GenerationLease { generationId: number; owner: string; leaseEpoch: number }
export interface GenerationClaim { lease: GenerationLease; dispatchState: "unarmed" | "received" }
export interface LoadedGeneration {
  frozen: FrozenReplanInput; inputHash: Hash;
  remaining: { tokens: number; costMicros: number; wallTimeMs: number };
  compiled: CompiledRework | null;
}
export interface ArmedGeneration { lease: GenerationLease; runId: number; stepId: number; requestHash: Hash; timeoutMs: number }
export interface CreateGenerationInput {
  id: string; nodeId: string; expectedRunVersion: number; expectedNodeVersion: number;
  expectedPlanVersionId: string; expectedPlanContentHash: Hash;
  expectedDraftOutputHash: Hash; feedback: string; requestKey: string;
}
export interface GenerationView {
  id: string; version: number; runVersion: number; status: GenerationStatus;
  targetNode: { id: string; key: string }; feedback: string | null;
  result: null | { proposal: ReworkProposal; constraint: string }; replanId: string | null;
  accounting: "not_dispatched" | "unknown" | "verified" | "reconciled";
  errorCategory: string | null; canCancel: boolean; createdAt: Date | string; completedAt: Date | string | null;
}

type Job = typeof jobs.$inferSelect;
type ReadDatabase = Pick<Tx, "select">;
const idSchema = z.number().int().positive().max(2_147_483_647);
const versionSchema = z.number().int().min(0).max(2_147_483_646);
const hashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const ownerSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
const leaseSchema = z.object({ generationId: idSchema, owner: ownerSchema, leaseEpoch: idSchema }).strict();
const createSchema = z.object({
  id: z.string().uuid(), nodeId: z.string().uuid(), expectedRunVersion: versionSchema,
  expectedNodeVersion: idSchema, expectedPlanVersionId: z.string().uuid(), expectedPlanContentHash: hashSchema,
  expectedDraftOutputHash: hashSchema, feedback: z.string().min(1).max(200), requestKey: z.string().uuid()
}).strict();
const cancelSchema = z.object({ id: z.string().uuid(), generationId: z.string().uuid(),
  expectedRunVersion: versionSchema, expectedGenerationVersion: idSchema, requestKey: z.string().uuid() }).strict();
const activeStatuses = ["queued", "running"] as const;
const safeCategories = new Set([
  "generation_failed", "lease_lost", "worker_lost", "dispatch_unknown", "cancelled", "access_revoked", "input_changed",
  "budget_exceeded", "conflict", "auth", "rate_limited", "timeout", "network_error", "provider_error", "internal_error",
  "invalid_response", "invalid_usage", "invalid_json", "schema_invalid", "invalid_evidence", "feedback_too_long",
  "constraint_too_long", "node_instruction_limit", "no_change", "input_too_large", "configuration_invalid",
  "configuration", "invalid_input", "input_budget", "output_budget", "empty_content", "truncated", "tool_calls",
  "rate_limit", "server_error", "bad_request", "quota", "content_filter", "network", "unknown"
]);
const safeCategory = (value: string) => safeCategories.has(value) ? value : "generation_failed";
const inputError = (error: unknown) => error instanceof TRPCError || error instanceof z.ZodError
  || error instanceof ReplanGenerationInputError || error instanceof ResearchPlanContractError;
const fail = (message = "重做方案状态或输入已经变化，请刷新后重试"): never => { throw new TRPCError({ code: "CONFLICT", message }); };
function checked<T>(schema: z.ZodType<T>, raw: unknown): T {
  const value = schema.safeParse(raw);
  if (!value.success) throw new TRPCError({ code: "BAD_REQUEST", message: "重做方案请求格式不正确" });
  return value.data;
}
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  return value;
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
const outputHash = (value: string) => digest(value.normalize("NFC").replace(/\s+/g, " ").trim());
const feedbackNormalized = (value: string) => value.normalize("NFKC").trim().replace(/\s+/gu, " ");
function leaseLive(job: Job, lease: GenerationLease) {
  return job.status === "running" && job.id === lease.generationId && job.leaseOwner === lease.owner
    && job.leaseEpoch === lease.leaseEpoch && job.leaseExpiresAt !== null && job.leaseExpiresAt.getTime() > Date.now();
}

async function identity(publicId: string, userId: number) {
  const [run] = await db.select({ id: agentRuns.id }).from(agentRuns)
    .where(and(eq(agentRuns.publicId, publicId), eq(agentRuns.userId, userId))).limit(1);
  if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "科研运行不存在" });
  return run.id;
}

// Discovery reads confer no authority. Every authority-bearing row is read again under current locks.
async function lockBase(tx: Tx, runId: number) {
  const [discovered] = await tx.select({ userId: agentRuns.userId, projectId: agentRunResearchBindings.projectId })
    .from(agentRuns).innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .where(eq(agentRuns.id, runId)).limit(1);
  if (!discovered) return fail();
  const [project] = await tx.select().from(researchProjects).where(eq(researchProjects.id, discovered.projectId)).for("update").limit(1);
  const [member] = await tx.select().from(projectMembers).where(and(eq(projectMembers.projectId, discovered.projectId),
    eq(projectMembers.userId, discovered.userId))).for("update").limit(1);
  const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, runId)).for("update").limit(1);
  const [binding] = await tx.select().from(agentRunResearchBindings).where(eq(agentRunResearchBindings.runId, runId)).for("update").limit(1);
  if (!run || !binding || run.userId !== discovered.userId || binding.projectId !== discovered.projectId) return fail();
  const [plan] = binding.planId ? await tx.select().from(researchPlans)
    .where(and(eq(researchPlans.id, binding.planId), eq(researchPlans.projectId, binding.projectId))).for("update").limit(1) : [];
  const [version] = binding.planVersionId ? await tx.select().from(researchPlanVersions)
    .where(and(eq(researchPlanVersions.id, binding.planVersionId), eq(researchPlanVersions.projectId, binding.projectId))).for("update").limit(1) : [];
  const nodes = await tx.select().from(researchPlanNodeRuns).where(eq(researchPlanNodeRuns.runId, runId))
    .orderBy(asc(researchPlanNodeRuns.ordinal), asc(researchPlanNodeRuns.id)).for("update");
  return { project, member, run, binding, plan, version, nodes };
}
type Base = Awaited<ReturnType<typeof lockBase>>;
function authorized(base: Base, userId: number, write: boolean) {
  if (base.run.userId !== userId || !base.project || !base.member) {
    throw new TRPCError({ code: "NOT_FOUND", message: "科研运行不存在" });
  }
  if (write && !["owner", "editor"].includes(base.member.role)) throw new TRPCError({ code: "FORBIDDEN", message: "当前成员无权生成重做方案" });
  if (write && base.project.status !== "active") return fail("项目已归档");
}

async function currentSources(tx: ReadDatabase, projectId: number, runId: number) {
  const bindings = await tx.select().from(agentRunResearchSources).where(eq(agentRunResearchSources.runId, runId))
    .orderBy(asc(agentRunResearchSources.sourceSnapshotId)).for("update");
  const result: FrozenReplanInput["sources"] = [];
  for (const sourceBinding of bindings) {
    if (sourceBinding.projectId !== projectId) return fail();
    const [snapshot] = await tx.select().from(sourceSnapshots).where(and(eq(sourceSnapshots.projectId, projectId),
      eq(sourceSnapshots.id, sourceBinding.sourceSnapshotId))).for("update").limit(1);
    if (!snapshot) return fail();
    if (snapshot.objectId !== null) {
      const [object] = await tx.select().from(researchSourceObjects).where(and(eq(researchSourceObjects.projectId, projectId),
        eq(researchSourceObjects.id, snapshot.objectId))).for("update").limit(1);
      if (!object || object.revokedAt || object.deletedAt) return fail("来源已撤回");
    }
    const [source] = await tx.select().from(researchSources).where(and(eq(researchSources.projectId, projectId),
      eq(researchSources.id, snapshot.sourceId))).for("update").limit(1);
    if (!source || source.archivedAt) return fail("来源已撤回");
    const corpora = await tx.select().from(researchCorpusSources).where(and(eq(researchCorpusSources.projectId, projectId),
      eq(researchCorpusSources.sourceId, source.id))).for("update");
    for (const corpus of corpora) {
      const [object] = await tx.select().from(researchSourceObjects).where(and(eq(researchSourceObjects.projectId, projectId),
        eq(researchSourceObjects.id, corpus.objectId))).for("update").limit(1);
      if (corpus.revokedAt || !object || object.revokedAt || object.deletedAt) return fail("来源已撤回");
    }
    result.push({ sourceSnapshotId: snapshot.id, title: source.title, doi: source.doi,
      provider: snapshot.provider, contentHash: snapshot.contentHash });
  }
  return result;
}

async function currentEvidence(tx: ReadDatabase, projectId: number, packetId: number | null, packetHash: string | null, expectedSnapshots?: number[]) {
  if (packetId === null && packetHash === null) return [];
  if (!packetId || !packetHash) return fail();
  const [packet] = await tx.select().from(researchContextPackets).where(and(eq(researchContextPackets.projectId, projectId),
    eq(researchContextPackets.id, packetId))).for("update").limit(1);
  // A valid inherited packet keeps its original plan version identity.
  if (!packet || packet.status !== "ready" || packet.packetHash !== packetHash) return fail("上下文证据已失效");
  const items = await tx.select().from(researchContextPacketItems).where(and(eq(researchContextPacketItems.projectId, projectId),
    eq(researchContextPacketItems.packetId, packetId), eq(researchContextPacketItems.decision, "selected")))
    .orderBy(asc(researchContextPacketItems.ordinal)).for("update");
  if (!items.length || items.length !== packet.selectedCount) return fail();
  if (expectedSnapshots && digest([...new Set(items.map((item) => item.snapshotId))].sort((a, b) => a - b))
    !== digest([...expectedSnapshots].sort((a, b) => a - b))) return fail("上下文来源绑定不完整");
  const evidence: FrozenReplanInput["contextEvidence"] = [];
  for (const item of items) {
    const [source] = await tx.select().from(researchCorpusSources).where(and(eq(researchCorpusSources.projectId, projectId),
      eq(researchCorpusSources.id, item.corpusSourceId))).for("update").limit(1);
    if (!source || source.status !== "ready" || source.revokedAt) return fail("来源已撤回");
    const [object] = await tx.select().from(researchSourceObjects).where(and(eq(researchSourceObjects.projectId, projectId),
      eq(researchSourceObjects.id, source.objectId))).for("update").limit(1);
    const [head] = await tx.select().from(researchCorpusSourceHeads).where(and(eq(researchCorpusSourceHeads.projectId, projectId),
      eq(researchCorpusSourceHeads.corpusSourceId, source.id))).for("update").limit(1);
    const [metadata] = await tx.select().from(researchSources).where(and(eq(researchSources.projectId, projectId),
      eq(researchSources.id, source.sourceId))).for("update").limit(1);
    if (!object || object.revokedAt || object.deletedAt || !head || head.snapshotId !== item.snapshotId
      || head.ingestionJobId !== item.ingestionJobId || !metadata || metadata.archivedAt) return fail("上下文证据已失效");
    let content: string, level: "chunk" | "section" | "document";
    if (item.itemKind === "chunk" && item.chunkId) {
      const [chunk] = await tx.select().from(researchSourceChunks).where(and(eq(researchSourceChunks.projectId, projectId),
        eq(researchSourceChunks.id, item.chunkId))).for("update").limit(1);
      if (!chunk || chunk.status !== "active" || chunk.contentHash !== item.itemHash
        || chunk.snapshotId !== item.snapshotId || chunk.ingestionJobId !== item.ingestionJobId) return fail();
      content = chunk.content; level = "chunk";
    } else if (item.itemKind === "summary" && item.summaryNodeId) {
      const [summary] = await tx.select().from(researchSummaryNodes).where(and(eq(researchSummaryNodes.projectId, projectId),
        eq(researchSummaryNodes.id, item.summaryNodeId))).for("update").limit(1);
      if (!summary || summary.status !== "ready" || summary.outputHash !== item.itemHash || summary.summaryText === null) return fail();
      content = summary.summaryText; level = summary.level;
    } else return fail();
    evidence.push({ evidenceKey: `evidence-${evidence.length + 1}-${item.itemHash}`, kind: item.itemKind, sourceTitle: metadata.title,
      level, content, contentHash: item.itemHash, estimatedTokens: item.estimatedTokens });
  }
  return evidence;
}

async function freezeCurrent(tx: Tx, base: Base, nodeId: string, feedback: string, frozenVersion = base.run.version): Promise<FrozenReplanInput> {
  authorized(base, base.run.userId, true);
  const { run, binding, plan, version, nodes } = base;
  if (run.status !== "paused" || run.leaseOwner !== null || run.leaseExpiresAt !== null || binding.outputProposalId !== null
    || !plan || plan.status !== "active" || !version || version.status !== "approved"
    || plan.currentVersionId !== version.id || binding.planId !== plan.id || version.planId !== plan.id
    || binding.planVersionId !== version.id || binding.planContentHash !== version.contentHash) return fail();
  await assertGeneratedPlanContentVisible(tx, binding.projectId, version.id);
  const validated = validateResearchPlan(version.planJson);
  if (validated.contentHash !== version.contentHash || digest(validated.plan) !== digest(version.planJson)
    || digest(validated.topologicalOrder) !== digest(version.topologicalOrder)) return fail();
  const draft = nodes.find((node) => node.publicId === nodeId && node.planVersionId === version.id);
  const spec = validated.plan.nodes.find((node) => node.key === draft?.nodeKey);
  const basis = researchPlanExecutionBasisHashes(validated.plan);
  if (!draft || !spec || draft.kind !== "draft" || spec.kind !== "draft" || draft.status !== "succeeded"
    || !draft.outputContent?.trim() || draft.outputHash !== outputHash(draft.outputContent)
    || draft.nodeSpecHash !== researchPlanNodeSpecHash(spec) || draft.executionBasisHash !== basis[draft.nodeKey]
    || !draft.executionInputHash) return fail("只有已完成且输出完整的草稿可以生成重做方案");
  const ancestors = (key: string, seen = new Set<string>()): Set<string> => {
    for (const dep of validated.plan.nodes.find((node) => node.key === key)?.dependsOn ?? []) {
      if (!seen.has(dep)) { seen.add(dep); ancestors(dep, seen); }
    }
    return seen;
  };
  const terminal = validated.plan.nodes.filter((node) => !validated.plan.nodes.some((other) => other.dependsOn.includes(node.key)));
  if (!terminal.some((node) => node.kind === "review" && node.requiresUserApproval && ancestors(node.key).has(draft.nodeKey)
    && nodes.some((row) => row.planVersionId === version.id && row.nodeKey === node.key
      && row.status === "waiting_for_user" && row.waitingReason === "node_approval"))) return fail("请在最终审阅暂停后生成重做方案");
  const dependencyOutputs = spec.dependsOn.map((key) => {
    const node = nodes.find((row) => row.planVersionId === version.id && row.nodeKey === key);
    if (!node || node.status !== "succeeded" || !node.outputContent?.trim() || node.outputHash !== outputHash(node.outputContent)) return fail();
    return { id: node.id, nodeKey: node.nodeKey, version: node.version, outputHash: node.outputHash!, outputContent: node.outputContent };
  });
  const [manuscript] = await tx.select().from(researchManuscripts).where(and(eq(researchManuscripts.id, binding.manuscriptId),
    eq(researchManuscripts.projectId, binding.projectId))).for("update").limit(1);
  const [revision] = await tx.select().from(manuscriptRevisions).where(and(eq(manuscriptRevisions.id, binding.inputRevisionId),
    eq(manuscriptRevisions.manuscriptId, binding.manuscriptId), eq(manuscriptRevisions.projectId, binding.projectId))).for("update").limit(1);
  if (!manuscript || manuscript.archivedAt || manuscript.status !== "active" || manuscript.currentRevisionId !== binding.inputRevisionId
    || !revision || plan.inputRevisionId !== revision.id || plan.manuscriptId !== manuscript.id) return fail();
  const sectionRows = await tx.select().from(manuscriptSections).where(and(eq(manuscriptSections.projectId, binding.projectId),
    eq(manuscriptSections.manuscriptId, binding.manuscriptId), eq(manuscriptSections.revisionId, binding.inputRevisionId)))
    .orderBy(asc(manuscriptSections.sortOrder), asc(manuscriptSections.id)).for("update");
  const sources = await currentSources(tx, binding.projectId, run.id);
  const contextEvidence = await currentEvidence(tx, binding.projectId, binding.contextPacketId, binding.contextPacketHash, sources.map((row) => row.sourceSnapshotId));
  const execution = (run.state as { researchExecution?: unknown } | null)?.researchExecution;
  const frozen = freezeReplanInput({
    contractVersion: "research-replan-generation.v1",
    run: { id: run.id, publicId: run.publicId, userId: run.userId, version: frozenVersion },
    binding: { projectId: binding.projectId, manuscriptId: binding.manuscriptId, inputRevisionId: binding.inputRevisionId,
      version: binding.version, planId: plan.id, planVersionId: version.id, planContentHash: version.contentHash,
      contextPacketId: binding.contextPacketId, contextPacketHash: binding.contextPacketHash },
    planVersionPublicId: version.publicId, plan: validated.plan,
    manuscriptHead: { currentRevisionId: manuscript.currentRevisionId, version: manuscript.version }, inputRevisionHash: revision.contentHash,
    draft: { id: draft.id, publicId: draft.publicId, nodeKey: draft.nodeKey, version: draft.version, nodeSpecHash: draft.nodeSpecHash,
      executionBasisHash: draft.executionBasisHash, executionInputHash: draft.executionInputHash,
      outputHash: draft.outputHash, outputContent: draft.outputContent }, dependencyOutputs,
    sections: sectionRows.map(({ heading, content, sortOrder }) => ({ heading, content, sortOrder })), sources, contextEvidence,
    execution, feedback: { original: feedback, normalized: feedbackNormalized(feedback) }
  });
  return frozen;
}

function storedFrozen(job: Job): FrozenReplanInput {
  const frozen = freezeReplanInput(job.frozenInput);
  if (hashReplanInput(frozen) !== job.inputHash || frozen.run.id !== job.runId || frozen.run.userId !== job.createdBy
    || frozen.run.version !== job.baseRunVersion || frozen.binding.projectId !== job.projectId
    || frozen.binding.version !== job.baseBindingVersion || frozen.binding.planId !== job.planId
    || frozen.binding.planVersionId !== job.basePlanVersionId || frozen.binding.planContentHash !== job.basePlanContentHash
    || frozen.draft.id !== job.targetNodeRunId) return fail();
  return frozen;
}
async function assertFresh(tx: Tx, base: Base, job: Job) {
  const frozen = storedFrozen(job);
  if (base.run.version !== job.baseRunVersion) return fail();
  const current = await freezeCurrent(tx, base, frozen.draft.publicId, frozen.feedback.original, frozen.run.version);
  if (hashReplanInput(current) !== job.inputHash) return fail();
  return frozen;
}
function compiledFor(job: Job, frozen: FrozenReplanInput): CompiledRework {
  const compiled = job.compiledResult as CompiledRework | null;
  if (!compiled || digest(compiled) !== job.compiledResultHash) return fail();
  const check = compileReworkProposal(compiled.proposal, frozen);
  if (!check.ok || digest(check.value) !== digest(compiled)) return fail();
  return check.value;
}
async function lockJob(tx: Tx, generationId: number) {
  const [discovered] = await tx.select({ runId: jobs.runId }).from(jobs).where(eq(jobs.id, generationId)).limit(1);
  if (!discovered) return fail();
  const base = await lockBase(tx, discovered.runId);
  const [job] = await tx.select().from(jobs).where(and(eq(jobs.id, generationId), eq(jobs.runId, base.run.id))).for("update").limit(1);
  if (!job) return fail();
  return { base, job };
}
async function ledger(tx: Tx, runId: number, projectId: number) {
  const generations = await tx.select().from(jobs).where(eq(jobs.runId, runId)).orderBy(asc(jobs.id)).for("update");
  const rows = await tx.select().from(agentRunSteps).where(and(eq(agentRunSteps.runId, runId), eq(agentRunSteps.kind, "research_model")))
    .orderBy(asc(agentRunSteps.id)).for("update");
  const result = readResearchNodeBudgetLedger(rows, runId);
  if (result.entries.some((entry) => entry.args.projectId !== projectId)) return fail();
  for (const entry of result.entries) {
    if (entry.args.schemaVersion !== 2) continue;
    const args = entry.args;
    const job = generations.find((row) => row.id === args.generationId);
    if (!job || job.projectId !== projectId || job.basePlanVersionId !== args.planVersionId || job.inputHash !== args.inputHash
      || job.callStepId !== entry.step.id || job.leaseEpoch < args.leaseEpoch || job.dispatchState === "unarmed") return fail();
  }
  return result;
}
async function remaining(tx: Tx, frozen: FrozenReplanInput) {
  const history = await ledger(tx, frozen.run.id, frozen.binding.projectId);
  if (history.entries.some(hasResearchNodeUsageOverrun)) return fail("已核对用量超出预留，不能继续生成");
  return {
    tokens: Math.max(0, Math.min(frozen.execution.limits.maxTokens, frozen.plan.budget.maxTokens) - history.total.inputTokens - history.total.outputTokens),
    costMicros: Math.max(0, Math.min(frozen.execution.limits.maxCostMicros, frozen.plan.budget.maxCostMicros) - history.total.costMicros),
    wallTimeMs: Math.max(0, Math.min(frozen.execution.limits.maxWallTimeMs, frozen.plan.budget.maxWallTimeMs) - history.total.activeWallTimeMs)
  };
}
async function terminate(tx: Tx, job: Job, status: "failed" | "cancelled" | "stale", category: string) {
  if (!activeStatuses.includes(job.status as typeof activeStatuses[number])) return;
  if (job.callStepId && job.dispatchState === "armed") {
    const history = await ledger(tx, job.runId, job.projectId);
    const entry = history.entries.find((item) => item.step.id === job.callStepId);
    if (!entry || entry.args.schemaVersion !== 2 || entry.args.generationId !== job.id || entry.args.inputHash !== job.inputHash) return fail();
    if (entry.result.accounting === "unknown") await settleResearchModelCallInTransaction(tx, { runId: job.runId, stepId: job.callStepId,
      requestHash: entry.args.requestHash, errorCategory: "dispatch_unknown" });
  }
  await tx.update(jobs).set({ status, errorCategory: safeCategory(category), leaseOwner: null, leaseExpiresAt: null,
    completedAt: new Date(), version: sql`${jobs.version} + 1` }).where(eq(jobs.id, job.id));
}
async function visible(tx: Tx, base: Base, job: Job) {
  try {
    authorized(base, job.createdBy, false);
    const frozen = storedFrozen(job);
    await visibleSources(tx, job, frozen);
    return true;
  } catch (error) {
    if (inputError(error)) return false;
    throw error;
  }
}
async function visibleSources(database: ReadDatabase, job: Job, frozen: FrozenReplanInput) {
  const current = await currentSources(database, job.projectId, job.runId);
  const identities = (sources: FrozenReplanInput["sources"]) => sources.map((row) => ({ id: row.sourceSnapshotId, hash: row.contentHash }))
    .sort((a, b) => a.id - b.id);
  if (digest(identities(current)) !== digest(identities(frozen.sources))) return fail("冻结来源绑定不完整");
  const evidence = await currentEvidence(database, job.projectId, frozen.binding.contextPacketId, frozen.binding.contextPacketHash,
    frozen.sources.map((source) => source.sourceSnapshotId));
  const evidenceIdentity = (items: FrozenReplanInput["contextEvidence"]) => items.map(({ kind, content, contentHash, evidenceKey }) => ({ kind, content, contentHash, evidenceKey }));
  if (digest(evidenceIdentity(evidence)) !== digest(evidenceIdentity(frozen.contextEvidence))) return fail("冻结证据内容已变化");
}
async function view(tx: Tx, base: Base, job: Job): Promise<GenerationView> {
  const allowed = await visible(tx, base, job);
  const target = base.nodes.find((node) => node.id === job.targetNodeRunId);
  if (!target) return fail();
  const history = await ledger(tx, job.runId, job.projectId);
  const call = history.entries.find((entry) => entry.step.id === job.callStepId);
  if (job.callStepId && (!call || call.args.schemaVersion !== 2 || call.args.generationId !== job.id || call.args.inputHash !== job.inputHash)) return fail();
  const [replan] = job.outputReplanId ? await tx.select().from(agentRunReplans).where(eq(agentRunReplans.id, job.outputReplanId)).limit(1) : [];
  const frozen = allowed ? storedFrozen(job) : null;
  const compiled = allowed && job.compiledResult ? compiledFor(job, frozen!) : null;
  return { id: job.publicId, version: job.version, runVersion: base.run.version, status: job.status,
    targetNode: { id: target.publicId, key: target.nodeKey }, feedback: frozen?.feedback.original ?? null,
    result: compiled ? { proposal: compiled.proposal, constraint: compiled.constraint } : null,
    replanId: replan?.publicId ?? null, accounting: call?.result.accounting ?? "not_dispatched",
    errorCategory: job.errorCategory, canCancel: base.project?.status === "active" && !!base.member
      && ["owner", "editor"].includes(base.member.role) && activeStatuses.includes(job.status as typeof activeStatuses[number]),
    createdAt: job.createdAt, completedAt: job.completedAt };
}

export async function assertNoActiveGeneration(tx: Tx, runId: number): Promise<void> {
  const rows = await tx.select().from(jobs).where(and(eq(jobs.runId, checked(idSchema, runId)),
    inArray(jobs.status, ["queued", "running", "ready"]))).for("update");
  for (const job of rows) {
    if (job.status !== "ready") return fail("重做方案正在生成，请先等待或取消");
    const [replan] = job.outputReplanId ? await tx.select().from(agentRunReplans)
      .where(eq(agentRunReplans.id, job.outputReplanId)).for("update").limit(1) : [];
    if (!replan || replan.status === "proposed") return fail("请先批准或拒绝已生成的重做方案");
  }
}

export async function createOrReuseGeneration(raw: CreateGenerationInput, userId: number, auditRecord: AuditRecord): Promise<{ job: GenerationView; idempotent: boolean }> {
  const input = checked(createSchema, raw);
  const actorId = checked(idSchema, userId);
  const audit = structuredClone(auditRecord);
  const normalized = feedbackNormalized(input.feedback);
  if (!normalized || normalized.length > 200) throw new TRPCError({ code: "BAD_REQUEST", message: "feedback_too_long" });
  const requestHash = digest({ ...input, requestKey: undefined, actorId });
  const runId = await identity(input.id, actorId);
  return db.transaction(async (tx) => {
    const base = await lockBase(tx, runId);
    authorized(base, actorId, true);
    const rows = await tx.select().from(jobs).where(eq(jobs.runId, runId)).orderBy(asc(jobs.id)).for("update");
    const prior = rows.find((job) => job.requestKey === input.requestKey);
    if (prior) {
      if (prior.requestHash !== requestHash || prior.createdBy !== actorId) return fail("同一请求标识不能用于不同的重做方案");
      return { job: await view(tx, base, prior), idempotent: true };
    }
    if (base.run.version !== input.expectedRunVersion || rows.length >= 20) return fail();
    await assertNoActiveGeneration(tx, runId);
    const previews = await tx.select().from(agentRunReplans).where(eq(agentRunReplans.runId, runId)).for("update");
    if (previews.some((row) => row.status === "proposed") || previews.length >= 20
      || base.binding.replanCount >= 10 || base.binding.constraintBytes >= 65_535) return fail("本次运行已有待决定的预览或已用完修订额度");
    const history = await ledger(tx, runId, base.binding.projectId);
    if (history.total.unknownCalls || history.entries.some(hasResearchNodeUsageOverrun)) return fail("请先核对未确认的模型调用用量");
    const frozen = await freezeCurrent(tx, base, input.nodeId, input.feedback, base.run.version + 1);
    if (frozen.draft.version !== input.expectedNodeVersion || frozen.draft.outputHash !== input.expectedDraftOutputHash
      || frozen.planVersionPublicId !== input.expectedPlanVersionId || frozen.binding.planContentHash !== input.expectedPlanContentHash) return fail();
    const balance = await remaining(tx, frozen);
    if (balance.tokens <= 0 || balance.wallTimeMs <= 0) return fail("当前运行额度不足以生成重做方案");
    const created = await tx.insert(jobs).values({ publicId: randomUUID(), projectId: frozen.binding.projectId, runId,
      planId: frozen.binding.planId, basePlanVersionId: frozen.binding.planVersionId, basePlanContentHash: frozen.binding.planContentHash,
      targetNodeRunId: frozen.draft.id, baseRunVersion: frozen.run.version, baseBindingVersion: frozen.binding.version,
      frozenInput: frozen, inputHash: hashReplanInput(frozen), requestKey: input.requestKey, requestHash, createdBy: actorId });
    await tx.update(agentRuns).set({ version: frozen.run.version }).where(eq(agentRuns.id, runId));
    base.run.version = frozen.run.version;
    const [job] = await tx.select().from(jobs).where(eq(jobs.id, Number(created[0].insertId))).for("update").limit(1);
    if (!job) return fail();
    await tx.insert(auditLogs).values(audit);
    await tx.insert(agentRunEvents).values({ runId, eventType: "status", payload: { generationId: job.publicId, status: "queued" } });
    return { job: await view(tx, base, job), idempotent: false };
  });
}

export async function claimNextGeneration(rawOwner: string, rawLeaseMs: number): Promise<GenerationClaim | null> {
  const owner = checked(ownerSchema, rawOwner);
  const leaseMs = checked(idSchema, rawLeaseMs);
  const candidates = await db.select({ id: jobs.id }).from(jobs).where(or(eq(jobs.status, "queued"),
    and(eq(jobs.status, "running"), lte(jobs.leaseExpiresAt, new Date())))).orderBy(asc(jobs.createdAt), asc(jobs.id)).limit(20);
  for (const candidate of candidates) {
    const claim = await db.transaction(async (tx): Promise<GenerationClaim | null> => {
      const { base, job } = await lockJob(tx, candidate.id);
      if (!activeStatuses.includes(job.status as typeof activeStatuses[number])
        || (job.status === "running" && job.leaseExpiresAt && job.leaseExpiresAt.getTime() > Date.now())) return null;
      if (job.dispatchState === "armed") { await terminate(tx, job, "failed", "dispatch_unknown"); return null; }
      if (job.attempt >= job.maxAttempts || job.leaseEpoch >= 2_147_483_646) {
        await terminate(tx, job, "failed", "worker_lost"); return null;
      }
      try {
        const frozen = await assertFresh(tx, base, job);
        if (job.dispatchState === "received") compiledFor(job, frozen);
      } catch (error) {
        if (!(inputError(error) || error instanceof ResearchNodeBudgetError)) throw error;
        await terminate(tx, job, "stale", "input_changed"); return null;
      }
      const now = new Date();
      await tx.update(jobs).set({ status: "running", attempt: job.attempt + 1, leaseEpoch: job.leaseEpoch + 1,
        leaseOwner: owner, leaseExpiresAt: new Date(now.getTime() + leaseMs), heartbeatAt: now,
        startedAt: job.startedAt ?? now, errorCategory: null, version: job.version + 1 }).where(eq(jobs.id, job.id));
      return { lease: { generationId: job.id, owner, leaseEpoch: job.leaseEpoch + 1 }, dispatchState: job.dispatchState };
    });
    if (claim) return claim;
  }
  return null;
}

export async function loadGenerationInput(rawLease: GenerationLease): Promise<LoadedGeneration> {
  const lease = checked(leaseSchema, rawLease);
  const loaded = await db.transaction(async (tx) => {
    const { base, job } = await lockJob(tx, lease.generationId);
    if (!leaseLive(job, lease)) return null;
    try {
      const frozen = await assertFresh(tx, base, job);
      return { frozen, inputHash: job.inputHash, remaining: await remaining(tx, frozen),
        compiled: job.dispatchState === "received" ? compiledFor(job, frozen) : null };
    } catch (error) {
      if (!(inputError(error) || error instanceof ResearchNodeBudgetError)) throw error;
      await terminate(tx, job, "stale", "input_changed"); return null;
    }
  });
  if (!loaded) throw new ResearchNodeBudgetError("lease_lost", "Generation lease or input changed");
  return loaded;
}

export async function renewGenerationLease(rawLease: GenerationLease, rawLeaseMs: number): Promise<boolean> {
  const lease = checked(leaseSchema, rawLease);
  const leaseMs = checked(idSchema, rawLeaseMs);
  return db.transaction(async (tx) => {
    const { base, job } = await lockJob(tx, lease.generationId);
    if (!leaseLive(job, lease)) return false;
    try { await assertFresh(tx, base, job); }
    catch (error) {
      if (!inputError(error)) throw error;
      await terminate(tx, job, "stale", "input_changed"); return false;
    }
    if (!leaseLive(job, lease)) return false;
    await tx.update(jobs).set({ leaseExpiresAt: new Date(Date.now() + leaseMs), heartbeatAt: new Date() }).where(eq(jobs.id, job.id));
    return true;
  });
}

export async function armGenerationCall(rawLease: GenerationLease, prepared: Pick<PreparedReplanGenerationCall,
  "modelAlias" | "promptVersion" | "requestHash" | "reserved" | "timeoutMs">): Promise<ArmedGeneration> {
  const lease = checked(leaseSchema, rawLease);
  const supplied = checked(replanBudgetArgsSchema.omit({ schemaVersion: true, purpose: true, projectId: true, runId: true,
    planVersionId: true, generationId: true, leaseEpoch: true, inputHash: true, owner: true }), {
    modelAlias: prepared.modelAlias, promptVersion: prepared.promptVersion, requestHash: prepared.requestHash,
    reservedWallTimeMs: prepared.timeoutMs, reserved: { inputTokens: prepared.reserved?.inputTokens,
      outputTokens: prepared.reserved?.outputTokens, costMicros: prepared.reserved?.costMicros }
  });
  return db.transaction(async (tx) => {
    const { base, job } = await lockJob(tx, lease.generationId);
    if (!leaseLive(job, lease)) throw new ResearchNodeBudgetError("lease_lost", "Generation lease is no longer active");
    if (job.dispatchState !== "unarmed" || job.callStepId !== null) return fail("该生成请求已经登记，不能再次发送");
    const frozen = await assertFresh(tx, base, job);
    const args = checked(replanBudgetArgsSchema, { schemaVersion: 2, purpose: "replan_generation", ...supplied,
      projectId: job.projectId, runId: job.runId, planVersionId: job.basePlanVersionId, generationId: job.id,
      leaseEpoch: lease.leaseEpoch, inputHash: job.inputHash, owner: lease.owner });
    if (args.modelAlias !== frozen.execution.config.modelId || args.promptVersion !== "research-replan-generation-json.v1"
      || args.reservedWallTimeMs > frozen.execution.config.timeoutMs) return fail();
    const history = await ledger(tx, job.runId, job.projectId);
    if (history.total.unknownCalls || history.entries.some(hasResearchNodeUsageOverrun) || history.generations.has(job.id)) return fail("存在未核对或重复的模型请求");
    const balance = await remaining(tx, frozen);
    if (args.reserved.inputTokens + args.reserved.outputTokens > balance.tokens || args.reserved.costMicros > balance.costMicros
      || args.reservedWallTimeMs > balance.wallTimeMs) throw new ResearchNodeBudgetError("budget_exceeded", "Generation budget exhausted");
    const [last] = await tx.select({ ordinal: max(agentRunSteps.ordinal) }).from(agentRunSteps).where(eq(agentRunSteps.runId, job.runId));
    const ordinal = checked(idSchema, (last?.ordinal ?? 0) + 1);
    if (!leaseLive(job, lease)) throw new ResearchNodeBudgetError("lease_lost", "Generation lease expired before dispatch");
    const step = await tx.insert(agentRunSteps).values({ runId: job.runId, ordinal, attempt: 1, kind: "research_model", status: "running",
      actionName: "research_model", actionHash: args.requestHash, args,
      result: { schemaVersion: 1, accounting: "unknown" }, startedAt: new Date() });
    const stepId = checked(idSchema, Number(step[0].insertId));
    await tx.update(jobs).set({ dispatchState: "armed", callStepId: stepId, version: job.version + 1 }).where(eq(jobs.id, job.id));
    return { lease, runId: job.runId, stepId, requestHash: args.requestHash, timeoutMs: args.reservedWallTimeMs };
  });
}

export async function recordGenerationReceipt(raw: { armed: ArmedGeneration; usage: Usage; latencyMs: number; compilation: Compilation }): Promise<"received" | "failed" | "lease_lost"> {
  const input = checked(z.object({ armed: z.object({ lease: leaseSchema, runId: idSchema, stepId: idSchema,
    requestHash: hashSchema, timeoutMs: idSchema }).strict(), usage: researchNodeUsageSchema,
    latencyMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), compilation: z.unknown() }).strict(), raw);
  const compilation = structuredClone(input.compilation) as Compilation;
  return db.transaction(async (tx) => {
    const { base, job } = await lockJob(tx, input.armed.lease.generationId);
    const history = await ledger(tx, job.runId, job.projectId);
    const entry = history.entries.find((item) => item.step.id === input.armed.stepId);
    if (input.armed.runId !== job.runId || job.callStepId !== input.armed.stepId || !entry || entry.args.schemaVersion !== 2
      || entry.args.generationId !== job.id || entry.args.leaseEpoch !== input.armed.lease.leaseEpoch
      || entry.args.owner !== input.armed.lease.owner || entry.args.requestHash !== input.armed.requestHash
      || entry.args.inputHash !== job.inputHash || entry.args.reservedWallTimeMs !== input.armed.timeoutMs) return fail();
    // Trustworthy accounting is independent of permission to publish derived content.
    if (entry.result.accounting === "unknown" && entry.step.status === "running") {
      await settleResearchModelCallInTransaction(tx, { runId: job.runId, stepId: entry.step.id,
        requestHash: entry.args.requestHash, usage: input.usage, latencyMs: input.latencyMs });
    }
    if (!leaseLive(job, input.armed.lease) || entry.result.accounting === "reconciled" || entry.step.status === "failed") {
      if (job.status === "running" && job.dispatchState === "armed" && job.leaseEpoch === input.armed.lease.leaseEpoch
        && entry.step.status === "running" && entry.result.accounting === "unknown") {
        await tx.update(jobs).set({ dispatchState: "received", status: "failed", errorCategory: "lease_lost",
          leaseOwner: null, leaseExpiresAt: null, completedAt: new Date(), version: job.version + 1 }).where(eq(jobs.id, job.id));
      }
      return "lease_lost";
    }
    if (job.dispatchState !== "armed") return fail();
    let frozen: FrozenReplanInput;
    try { frozen = await assertFresh(tx, base, job); }
    catch (error) {
      if (!inputError(error)) throw error;
      await tx.update(jobs).set({ dispatchState: "received", status: "stale", leaseOwner: null, leaseExpiresAt: null,
        errorCategory: "input_changed", completedAt: new Date(), version: job.version + 1 }).where(eq(jobs.id, job.id));
      return "lease_lost";
    }
    let validated: Compilation;
    if (compilation && compilation.ok === true && z.object({ ok: z.literal(true), value: z.unknown() }).strict().safeParse(compilation).success) {
      const result = compileReworkProposal(compilation.value?.proposal, frozen);
      validated = result.ok && digest(result.value) === digest(compilation.value) ? result : { ok: false, category: "schema_invalid" };
    } else {
      const parsed = z.object({ ok: z.literal(false), category: z.enum(["invalid_json", "schema_invalid", "invalid_evidence",
        "feedback_too_long", "constraint_too_long", "node_instruction_limit", "no_change"]) }).strict().safeParse(compilation);
      validated = parsed.success ? parsed.data : { ok: false, category: "schema_invalid" };
    }
    if (!leaseLive(job, input.armed.lease)) {
      await tx.update(jobs).set({ dispatchState: "received", status: "failed", errorCategory: "lease_lost",
        leaseOwner: null, leaseExpiresAt: null, completedAt: new Date(), version: job.version + 1 }).where(eq(jobs.id, job.id));
      return "lease_lost";
    }
    await tx.update(jobs).set(validated.ok ? { dispatchState: "received", compiledResult: validated.value,
      compiledResultHash: digest(validated.value), version: job.version + 1 } : { dispatchState: "received", status: "failed",
      leaseOwner: null, leaseExpiresAt: null, completedAt: new Date(), errorCategory: validated.category, version: job.version + 1 }).where(eq(jobs.id, job.id));
    return validated.ok ? "received" : "failed";
  });
}

export async function failGeneration(raw: { lease: GenerationLease; category: string }): Promise<"failed" | "lease_lost"> {
  const input = checked(z.object({ lease: leaseSchema, category: z.string() }).strict(), raw);
  return db.transaction(async (tx) => {
    const { job } = await lockJob(tx, input.lease.generationId);
    if (!leaseLive(job, input.lease)) return "lease_lost";
    // A received checkpoint is recovered exclusively by preview creation.
    if (job.dispatchState === "received") return "lease_lost";
    await terminate(tx, job, "failed", input.category);
    return "failed";
  });
}

export async function cancelGeneration(raw: { id: string; generationId: string; expectedRunVersion: number;
  expectedGenerationVersion: number; requestKey: string }, userId: number, auditRecord: AuditRecord): Promise<{ job: GenerationView; idempotent: boolean }> {
  const input = checked(cancelSchema, raw);
  const actorId = checked(idSchema, userId), audit = structuredClone(auditRecord);
  const requestHash = digest({ ...input, requestKey: undefined, actorId });
  const runId = await identity(input.id, actorId);
  return db.transaction(async (tx) => {
    const base = await lockBase(tx, runId);
    authorized(base, actorId, true);
    const [job] = await tx.select().from(jobs).where(and(eq(jobs.runId, runId), eq(jobs.publicId, input.generationId))).for("update").limit(1);
    if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "重做方案不存在" });
    if (job.cancelKey === input.requestKey) {
      if (job.cancelHash !== requestHash) return fail();
      return { job: await view(tx, base, job), idempotent: true };
    }
    if (job.version !== input.expectedGenerationVersion || base.run.version !== input.expectedRunVersion
      || !activeStatuses.includes(job.status as typeof activeStatuses[number])) return fail();
    await terminate(tx, job, "cancelled", "cancelled");
    await tx.update(jobs).set({ cancelKey: input.requestKey, cancelHash: requestHash }).where(eq(jobs.id, job.id));
    await tx.update(agentRuns).set({ version: base.run.version + 1 }).where(eq(agentRuns.id, runId));
    base.run.version += 1;
    await tx.insert(auditLogs).values(audit);
    const [cancelled] = await tx.select().from(jobs).where(eq(jobs.id, job.id)).for("update").limit(1);
    return { job: await view(tx, base, cancelled!), idempotent: false };
  });
}

export async function listOwnedGenerations(raw: { id: string; afterId?: number; limit?: number }, userId: number): Promise<{ items: GenerationView[]; nextCursor: number | null }> {
  const input = checked(z.object({ id: z.string().uuid(), afterId: versionSchema.default(0),
    limit: z.number().int().min(1).max(20).default(20) }).strict(), raw);
  const actorId = checked(idSchema, userId), runId = await identity(input.id, actorId);
  return db.transaction(async (tx) => {
    const base = await lockBase(tx, runId);
    authorized(base, actorId, false);
    const rows = await tx.select().from(jobs).where(and(eq(jobs.runId, runId), gt(jobs.id, input.afterId)))
      .orderBy(asc(jobs.id)).limit(input.limit + 1).for("update");
    const items: GenerationView[] = [];
    for (const job of rows.slice(0, input.limit)) items.push(await view(tx, base, job));
    return { items, nextCursor: rows.length > input.limit ? rows[input.limit - 1]!.id : null };
  });
}

export async function lockGenerationForPreview(tx: Tx, rawLease: GenerationLease): Promise<{
  frozen: FrozenReplanInput; compiled: CompiledRework; inputHash: Hash; generationPublicId: string;
}> {
  const lease = checked(leaseSchema, rawLease);
  const { base, job } = await lockJob(tx, lease.generationId);
  if (!leaseLive(job, lease) || job.dispatchState !== "received" || job.outputReplanId !== null) return fail();
  const frozen = await assertFresh(tx, base, job);
  const compiled = compiledFor(job, frozen);
  const history = await ledger(tx, job.runId, job.projectId);
  const call = history.entries.find((entry) => entry.step.id === job.callStepId);
  if (!call || call.args.schemaVersion !== 2 || call.args.generationId !== job.id || call.args.inputHash !== job.inputHash
    || call.result.accounting !== "verified" || history.total.unknownCalls || history.entries.some(hasResearchNodeUsageOverrun)) return fail();
  return { frozen, compiled, inputHash: job.inputHash, generationPublicId: job.publicId };
}

async function validatePreview(tx: Tx, job: Job, frozen: FrozenReplanInput, replanId: number) {
  const compiled = compiledFor(job, frozen);
  const [replan] = await tx.select().from(agentRunReplans).where(eq(agentRunReplans.id, replanId)).for("update").limit(1);
  if (!replan || replan.projectId !== job.projectId || replan.runId !== job.runId || replan.planId !== job.planId
    || replan.status !== "proposed" || replan.scope !== "node" || replan.operation !== "append"
    || replan.replacesReplanId !== null || replan.replacesConstraintHash !== null || replan.createdBy !== job.createdBy
    || replan.targetNodeKey !== frozen.draft.nodeKey || replan.requestKey !== job.publicId
    || replan.basePlanVersionId !== job.basePlanVersionId || replan.basePlanContentHash !== job.basePlanContentHash
    || replan.baseBindingVersion !== job.baseBindingVersion || replan.baseRunVersion !== job.baseRunVersion
    || replan.constraintText !== compiled.constraint || replan.constraintHash !== compiled.constraintHash
    || replan.candidatePlanContentHash !== compiled.candidatePlanContentHash || replan.impactHash !== compiled.impactHash) return fail();
  const [candidate] = await tx.select().from(researchPlanVersions).where(eq(researchPlanVersions.id, replan.candidatePlanVersionId)).for("update").limit(1);
  const applied = applyResearchPlanNodeConstraint({ plan: frozen.plan, targetNodeKey: frozen.draft.nodeKey, constraint: compiled.constraint });
  if (!candidate || candidate.projectId !== job.projectId || candidate.planId !== job.planId
    || candidate.parentVersionId !== job.basePlanVersionId || candidate.status !== "draft"
    || candidate.createdBy !== job.createdBy || candidate.requestKey !== job.publicId
    || candidate.modelAlias !== frozen.execution.config.modelId || candidate.modelMode !== "json"
    || candidate.promptVersion !== "research-replan-generation-json.v1" || candidate.schemaContractVersion !== "research-plan-v1"
    || candidate.contentHash !== compiled.candidatePlanContentHash || digest(candidate.planJson) !== digest(applied.candidatePlan)
    || digest(candidate.topologicalOrder) !== digest(validateResearchPlan(applied.candidatePlan).topologicalOrder)) return fail();
}

export async function markGenerationReady(tx: Tx, raw: { lease: GenerationLease; replanId: number }): Promise<void> {
  const input = checked(z.object({ lease: leaseSchema, replanId: idSchema }).strict(), raw);
  const { base, job } = await lockJob(tx, input.lease.generationId);
  if (!leaseLive(job, input.lease) || job.dispatchState !== "received" || job.outputReplanId !== null) return fail();
  const frozen = await assertFresh(tx, base, job);
  await validatePreview(tx, job, frozen, input.replanId);
  if (!leaseLive(job, input.lease)) return fail();
  await tx.update(jobs).set({ status: "ready", outputReplanId: input.replanId, completedAt: new Date(),
    leaseOwner: null, leaseExpiresAt: null, version: job.version + 1 }).where(eq(jobs.id, job.id));
}

export async function assertGenerationForReplanApproval(tx: Tx, rawReplanId: number): Promise<void> {
  const replanId = checked(idSchema, rawReplanId);
  const [discovered] = await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.outputReplanId, replanId)).limit(1);
  if (!discovered) return;
  const { base, job } = await lockJob(tx, discovered.id);
  if (job.status !== "ready" || job.dispatchState !== "received" || job.outputReplanId !== replanId) return fail();
  const frozen = await assertFresh(tx, base, job);
  await validatePreview(tx, job, frozen, replanId);
}
export async function assertGenerationReplanCurrent(tx: Tx, raw: { runId: number; replanId: number }): Promise<void> {
  const input = checked(z.object({ runId: idSchema, replanId: idSchema }).strict(), raw);
  const [job] = await tx.select().from(jobs).where(eq(jobs.outputReplanId, input.replanId)).limit(1);
  if (job && job.runId !== input.runId) return fail();
  await assertGenerationForReplanApproval(tx, input.replanId);
}

export async function generatedReplanVisible(database: ReadDatabase, rawReplanId: number): Promise<boolean> {
  const replanId = checked(idSchema, rawReplanId);
  const [job] = await database.select().from(jobs).where(eq(jobs.outputReplanId, replanId)).limit(1);
  if (!job) return true;
  const [member] = await database.select().from(projectMembers).where(and(eq(projectMembers.projectId, job.projectId),
    eq(projectMembers.userId, job.createdBy))).limit(1);
  if (!member) return false;
  try {
    const frozen = storedFrozen(job);
    await visibleSources(database, job, frozen);
    return true;
  } catch (error) {
    if (inputError(error)) return false;
    throw error;
  }
}

export async function cancelGenerationsForRuns(tx: Tx, raw: { runIds: number[]; category: "cancelled" | "access_revoked" | "input_changed" }): Promise<void> {
  const input = checked(z.object({ runIds: z.array(idSchema), category: z.enum(["cancelled", "access_revoked", "input_changed"]) }).strict(), raw);
  if (!input.runIds.length) return;
  const rows = await tx.select().from(jobs).where(and(inArray(jobs.runId, [...new Set(input.runIds)].sort((a, b) => a - b)),
    inArray(jobs.status, [...activeStatuses]))).orderBy(asc(jobs.runId), asc(jobs.id)).for("update");
  for (const job of rows) await terminate(tx, job, input.category === "cancelled" ? "cancelled" : "stale", input.category);
}
