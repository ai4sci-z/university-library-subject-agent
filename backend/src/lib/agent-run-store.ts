import { createHash, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, lt, max, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  agentRunEvents,
  agentRunCommands,
  agentRunResearchBindings,
  agentRunResearchSources,
  agentRunReplans,
  agentRuns,
  agentRunSteps,
  auditLogs,
  projectMembers,
  researchContextPacketItems,
  researchContextPackets,
  researchCorpusSourceHeads,
  researchCorpusSources,
  researchManuscripts,
  researchPlanNodeRuns,
  researchPlans,
  researchPlanVersions,
  researchProjects,
  researchReplanGenerationJobs,
  researchSourceChunks,
  researchSourceObjects,
  researchSummaryNodes
} from "../db/schema.js";
import { researchPlanExecutionBasisHashes, researchPlanNodeSpecHash, validateResearchPlan, type ResearchPlanNode } from "./research-plan-contract.js";
import { loadReadyResearchContextEvidence } from "./research-context-packet-store.js";
import { bindResearchNodeExecutorConfig, loadResearchNodeExecutorConfig, RESEARCH_NODE_MODEL_PROMPT_VERSION, type ResearchNodeExecutorConfig } from "./research-node-model.js";
import { getResearchNodeBudgetUsage } from "./research-node-budget-store.js";
import { assertResearchCallsReconciled } from "./research-node-reconciliation-store.js";
import { assertNoActiveGeneration, cancelGenerationsForRuns } from "./research-replan-generation-store.js";
import { assertGeneratedPlanContentVisible, generatedPlanContentVisible } from "./research-generated-plan-visibility.js";

export const AGENT_MAX_STEPS = 6;
export const AGENT_MAX_TOOL_CALLS = 4;

export type AgentRunStatus =
  | "pending"
  | "running"
  | "waiting"
  | "waiting_for_user"
  | "paused"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled";
export type AgentTerminationReason =
  | "completed"
  | "cancelled"
  | "access_revoked"
  | "max_steps"
  | "max_tool_calls"
  | "wall_time"
  | "repeated_action"
  | "no_progress"
  | "tool_error"
  | "internal_error";

export interface StoredToolSummary {
  tool: string;
  label: string;
  lines: string[];
  citations: { title: string; url?: string }[];
  informationHash: string;
}

export interface AgentRunState {
  schemaVersion: 1;
  plannedTools: string[];
  nextToolIndex: number;
  results: StoredToolSummary[];
  actionHashes: string[];
  informationHashes: string[];
  noProgressCount: number;
  startedAtMs: number;
  researchExecution?: ResearchExecutionSnapshot;
}

export interface ResearchExecutionSnapshot {
  mode: "deterministic" | "model";
  config: ResearchNodeExecutorConfig;
  limits: { maxTokens: number; maxCostMicros: number; maxWallTimeMs: number };
  confirmation?: { configHash: string; confirmedBy: number; confirmedAt: string };
}

function executionConfirmationHash(config: ResearchNodeExecutorConfig): string {
  const canonical = Object.fromEntries(Object.entries(config).sort(([left], [right]) => left.localeCompare(right)));
  return createHash("sha256").update(JSON.stringify({ version: "research-execution-confirmation-v1", config: canonical })).digest("hex");
}

export function getResearchExecutionPreview() {
  try {
    const config = bindResearchNodeExecutorConfig(loadResearchNodeExecutorConfig());
    return { available: true, mode: config.mode, modelAlias: config.modelId ?? null,
      confirmationHash: config.mode === "model" ? executionConfirmationHash(config) : null };
  } catch {
    return { available: false, mode: "model" as const, modelAlias: null, confirmationHash: null };
  }
}

export function readResearchExecution(value: unknown): ResearchExecutionSnapshot | null {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>).researchExecution : undefined;
  if (raw === undefined) return null;
  const snapshot = raw as ResearchExecutionSnapshot;
  if (!snapshot || !["deterministic", "model"].includes(snapshot.mode)
    || !snapshot.config || snapshot.config.mode !== snapshot.mode
    || !snapshot.limits || !Number.isSafeInteger(snapshot.limits.maxTokens) || snapshot.limits.maxTokens <= 0
    || !Number.isSafeInteger(snapshot.limits.maxCostMicros) || snapshot.limits.maxCostMicros < 0
    || !Number.isSafeInteger(snapshot.limits.maxWallTimeMs) || snapshot.limits.maxWallTimeMs <= 0
    || !Number.isSafeInteger(snapshot.config.maxOutputTokens) || snapshot.config.maxOutputTokens <= 0
    || !Number.isSafeInteger(snapshot.config.timeoutMs) || snapshot.config.timeoutMs <= 0
    || !Number.isSafeInteger(snapshot.config.inputMicrosPerMillion) || snapshot.config.inputMicrosPerMillion < 0
    || !Number.isSafeInteger(snapshot.config.outputMicrosPerMillion) || snapshot.config.outputMicrosPerMillion < 0
    || (snapshot.mode === "model" && (!snapshot.config.modelId?.trim()
      || !/^[a-f0-9]{64}$/.test(snapshot.config.modelBindingHash ?? "")
      || snapshot.confirmation?.configHash !== executionConfirmationHash(snapshot.config)
      || !Number.isSafeInteger(snapshot.confirmation.confirmedBy) || snapshot.confirmation.confirmedBy <= 0
      || !Number.isFinite(Date.parse(snapshot.confirmation.confirmedAt))))) {
    throw new Error("RESEARCH_EXECUTION_CONFIG_INVALID");
  }
  return snapshot;
}

export interface AgentRunView {
  id: string;
  sessionId: string;
  status: AgentRunStatus;
  phase: string;
  currentStep: number;
  maxSteps: number;
  toolCallCount: number;
  maxToolCalls: number;
  version: number;
  terminationReason: string | null;
  errorCategory: string | null;
  answer: string | null;
  lastEventId: number;
  createdAt: Date;
  updatedAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  researchBudget: {
    mode: "deterministic" | "model";
    inputTokens: number;
    outputTokens: number;
    costMicros: number;
    unknownCalls: number;
    maxTokens: number;
    maxCostMicros: number;
  } | null;
  replanGeneration: {
    available: boolean;
    active: boolean;
    candidates: { id: string; version: number; key: string; title: string; outputHash: string }[];
  };
  researchContext: {
    projectId: number;
    manuscriptId: number;
    inputRevisionId: number;
    outputProposalId: number | null;
    planId: number | null;
    planVersionId: number | null;
    planVersionPublicId: string | null;
    planContentHash: string | null;
    contextPacketBound: boolean;
    contextPacketHash: string | null;
    sourceSnapshotIds: number[];
  } | null;
  planNodes: {
    id: string;
    key: string;
    title: string;
    kind: string;
    status: string;
    ordinal: number;
    dependencyKeys: string[];
    attempt: number;
    maxAttempts: number;
    maxTokens: number;
    usedInputTokens: number;
    usedOutputTokens: number;
    usedCostMicros: number;
    maxWallTimeMs: number;
    activeWallTimeMs: number;
    outputHash: string | null;
    reused: boolean;
    version: number;
    waitingReason: string | null;
    approvalContext: {
      upstreamTitle: string;
      upstreamOutputHash: string | null;
      approvalHash: string;
      preview: string;
      nodeTitle: string;
      nodeKind: string;
      instruction: string;
      inputs: { nodeKey: string; title: string; outputHash: string; preview: string; truncated: boolean }[];
      frozenInput: { revisionId: number; sourceSnapshotCount: number };
    } | null;
    errorCategory: string | null;
    errorSummary: string | null;
  }[];
}

export interface AgentResearchContext {
  executionConfirmation?: string;
  projectId: number;
  manuscriptId: number;
  inputRevisionId: number;
  sourceSnapshotIds: number[];
  approvedPlan: {
    planId: number;
    planVersionId: number;
    contentHash: string;
  };
  contextPacket?: { id: number; hash: string };
}

export type AgentRunRow = typeof agentRuns.$inferSelect;
export type AgentRunStepRow = typeof agentRunSteps.$inferSelect;

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function isDuplicateEntry(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && String((error as { code?: unknown }).code) === "ER_DUP_ENTRY";
}

function cleanString(value: unknown, maxLength: number): string {
  return String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").slice(0, maxLength);
}

function boundedJson(value: Record<string, unknown>, maxLength: number): Record<string, unknown> {
  const serialized = JSON.stringify(value);
  if (serialized.length <= maxLength) return JSON.parse(serialized) as Record<string, unknown>;
  return { truncated: true, preview: cleanString(serialized, maxLength - 40) };
}

export function initialAgentState(plannedTools: string[], now = Date.now()): AgentRunState {
  return {
    schemaVersion: 1,
    plannedTools: [...new Set(plannedTools)].slice(0, AGENT_MAX_TOOL_CALLS),
    nextToolIndex: 0,
    results: [],
    actionHashes: [],
    informationHashes: [],
    noProgressCount: 0,
    startedAtMs: now
  };
}

export function parseAgentState(value: unknown): AgentRunState {
  if (!value || typeof value !== "object") return initialAgentState([]);
  const state = value as Partial<AgentRunState>;
  const results = Array.isArray(state.results) ? state.results : [];
  return {
    schemaVersion: 1,
    plannedTools: Array.isArray(state.plannedTools) ? state.plannedTools.map((item) => cleanString(item, 80)).slice(0, AGENT_MAX_TOOL_CALLS) : [],
    nextToolIndex: Math.max(0, Number(state.nextToolIndex ?? 0)),
    results: results.slice(0, AGENT_MAX_TOOL_CALLS).map((item) => ({
      tool: cleanString(item.tool, 80), label: cleanString(item.label, 120),
      lines: Array.isArray(item.lines) ? item.lines.map((line) => cleanString(line, 600)).slice(0, 8) : [],
      citations: Array.isArray(item.citations) ? item.citations.slice(0, 8).map((citation) => ({
        title: cleanString(citation.title, 255),
        ...(citation.url ? { url: cleanString(citation.url, 500) } : {})
      })) : [],
      informationHash: cleanString(item.informationHash, 64)
    })),
    actionHashes: Array.isArray(state.actionHashes) ? state.actionHashes.map((item) => cleanString(item, 64)).slice(-AGENT_MAX_STEPS) : [],
    informationHashes: Array.isArray(state.informationHashes) ? state.informationHashes.map((item) => cleanString(item, 64)).slice(-AGENT_MAX_STEPS) : [],
    noProgressCount: Math.max(0, Number(state.noProgressCount ?? 0)),
    startedAtMs: Number.isFinite(Number(state.startedAtMs)) ? Number(state.startedAtMs) : Date.now(),
    ...(state.researchExecution ? { researchExecution: readResearchExecution(state)! } : {})
  };
}

export async function appendAgentEvent(
  runId: number,
  eventType: "status" | "delta" | "replace" | "done" | "error",
  payload: Record<string, unknown>
): Promise<number> {
  const safePayload = boundedJson(payload, 16_000);
  const result = await db.insert(agentRunEvents).values({ runId, eventType, payload: safePayload });
  return Number((result as unknown as { insertId?: number }[])[0]?.insertId ?? 0);
}

async function lastEventId(runId: number): Promise<number> {
  const [row] = await db.select({ value: max(agentRunEvents.id) }).from(agentRunEvents).where(eq(agentRunEvents.runId, runId));
  return Number(row?.value ?? 0);
}

export async function toAgentRunView(row: AgentRunRow): Promise<AgentRunView> {
  const [binding] = await db.select().from(agentRunResearchBindings)
    .where(eq(agentRunResearchBindings.runId, row.id)).limit(1);
  const packetCurrent = !binding?.contextPacketId || !binding.contextPacketHash
    ? true
    : (await loadReadyResearchContextEvidence({
        projectId: binding.projectId,
        packetId: binding.contextPacketId,
        packetHash: binding.contextPacketHash
      })) !== null;
  const contextPacketCurrent = packetCurrent && (!binding?.planVersionId
    || await generatedPlanContentVisible(db, binding.projectId, binding.planVersionId));
  const sources = binding ? await db.select({ sourceSnapshotId: agentRunResearchSources.sourceSnapshotId })
    .from(agentRunResearchSources).where(eq(agentRunResearchSources.runId, row.id))
    .orderBy(asc(agentRunResearchSources.sourceSnapshotId)) : [];
  const nodeRows = binding ? await db.select().from(researchPlanNodeRuns)
    .where(and(
      eq(researchPlanNodeRuns.runId, row.id),
      eq(researchPlanNodeRuns.planVersionId, binding.planVersionId ?? 0)
    )).orderBy(asc(researchPlanNodeRuns.ordinal)) : [];
  let nodeTitles = new Map<string, string>();
  let nodeSpecs = new Map<string, ResearchPlanNode>();
  let planVersionPublicId: string | null = null;
  let planVersionApproved = false;
  if (binding?.planVersionId) {
    const [version] = await db.select({ publicId: researchPlanVersions.publicId, status: researchPlanVersions.status,
      contentHash: researchPlanVersions.contentHash, planJson: researchPlanVersions.planJson }).from(researchPlanVersions)
      .where(and(eq(researchPlanVersions.id, binding.planVersionId), eq(researchPlanVersions.projectId, binding.projectId),
        eq(researchPlanVersions.planId, binding.planId ?? 0))).limit(1);
    try {
      const validated = validateResearchPlan(version?.planJson);
      nodeTitles = new Map(validated.plan.nodes.map((node) => [node.key, node.title]));
      if (validated.contentHash === binding.planContentHash && version?.contentHash === validated.contentHash) {
        nodeSpecs = new Map(validated.plan.nodes.map((node) => [node.key, node]));
        planVersionPublicId = version.publicId;
        planVersionApproved = version.status === "approved";
      }
    } catch {
      // 历史异常计划仍可查看任务状态，但不会把未验证 JSON 直接返回给客户端。
    }
  }
  const outputByKey = new Map(nodeRows.map((node) => [node.nodeKey, node]));
  const execution = readResearchExecution(row.state);
  const budgetUsage = execution ? await getResearchNodeBudgetUsage(row.id) : null;
  const nodeUsage = budgetUsage?.byNode ?? {};
  const replanGeneration: AgentRunView["replanGeneration"] = { available: false, active: false, candidates: [] };
  if (binding && execution?.mode === "model") {
    const jobs = await db.select({ status: researchReplanGenerationJobs.status })
      .from(researchReplanGenerationJobs).where(eq(researchReplanGenerationJobs.runId, row.id)).limit(21);
    replanGeneration.active = jobs.some((job) => job.status === "queued" || job.status === "running");
    const [member] = await db.select({ role: projectMembers.role, projectStatus: researchProjects.status })
      .from(projectMembers).innerJoin(researchProjects, eq(researchProjects.id, projectMembers.projectId))
      .where(and(eq(projectMembers.projectId, binding.projectId), eq(projectMembers.userId, row.userId))).limit(1);
    const [plan] = binding.planId ? await db.select({ status: researchPlans.status, currentVersionId: researchPlans.currentVersionId })
      .from(researchPlans).where(eq(researchPlans.id, binding.planId)).limit(1) : [];
    const [pending] = await db.select({ value: count() }).from(agentRunReplans)
      .where(and(eq(agentRunReplans.runId, row.id), eq(agentRunReplans.status, "proposed")));
    const reviewAncestors = new Set<string>();
    const visitDependencies = (key: string) => {
      for (const dependency of nodeSpecs.get(key)?.dependsOn ?? []) {
        if (!reviewAncestors.has(dependency)) {
          reviewAncestors.add(dependency);
          visitDependencies(dependency);
        }
      }
    };
    for (const node of nodeRows) {
      const spec = nodeSpecs.get(node.nodeKey);
      if (node.kind === "review" && node.status === "waiting_for_user" && node.waitingReason === "node_approval"
        && spec?.requiresUserApproval && ![...nodeSpecs.values()].some((other) => other.dependsOn.includes(node.nodeKey))) {
        visitDependencies(node.nodeKey);
      }
    }
    if (contextPacketCurrent && row.status === "paused" && row.leaseOwner === null && row.leaseExpiresAt === null
      && member?.projectStatus === "active" && ["owner", "editor"].includes(member.role)
      && plan?.status === "active" && plan.currentVersionId === binding.planVersionId && planVersionPublicId
      && planVersionApproved && binding.outputProposalId === null
      && reviewAncestors.size > 0 && !replanGeneration.active && jobs.length < 20 && !Number(pending?.value ?? 0)
      && budgetUsage?.unknownCalls === 0) {
      replanGeneration.candidates = nodeRows.filter((node) => node.kind === "draft" && node.status === "succeeded"
        && reviewAncestors.has(node.nodeKey)
        && node.outputContent && /^[a-f0-9]{64}$/.test(node.outputHash ?? "")
        && nodeSpecs.has(node.nodeKey)
        && node.nodeSpecHash === researchPlanNodeSpecHash(nodeSpecs.get(node.nodeKey)!))
        .map((node) => ({ id: node.publicId, version: node.version, key: node.nodeKey,
          title: nodeTitles.get(node.nodeKey) ?? node.nodeKey, outputHash: node.outputHash! }));
      replanGeneration.available = replanGeneration.candidates.length > 0;
    }
  }
  return {
    id: row.publicId,
    sessionId: row.sessionId,
    status: row.status,
    phase: row.phase,
    currentStep: row.currentStep,
    maxSteps: row.maxSteps,
    toolCallCount: row.toolCallCount,
    maxToolCalls: row.maxToolCalls,
    version: row.version,
    terminationReason: row.terminationReason,
    errorCategory: contextPacketCurrent ? row.errorCategory : (row.errorCategory ?? "research_context_invalidated"),
    answer: contextPacketCurrent ? row.answer : null,
    lastEventId: await lastEventId(row.id),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    replanGeneration,
    researchBudget: execution && budgetUsage ? {
      mode: execution.mode, inputTokens: budgetUsage.inputTokens, outputTokens: budgetUsage.outputTokens,
      costMicros: budgetUsage.costMicros, unknownCalls: budgetUsage.unknownCalls,
      maxTokens: execution.limits.maxTokens, maxCostMicros: execution.limits.maxCostMicros
    } : null,
    researchContext: binding ? {
      projectId: binding.projectId,
      manuscriptId: binding.manuscriptId,
      inputRevisionId: binding.inputRevisionId,
      outputProposalId: binding.outputProposalId,
      planId: binding.planId,
      planVersionId: binding.planVersionId,
      planVersionPublicId,
      planContentHash: planVersionPublicId ? binding.planContentHash : null,
      contextPacketBound: binding.contextPacketId !== null,
      contextPacketHash: binding.contextPacketHash,
      sourceSnapshotIds: sources.map((source) => source.sourceSnapshotId)
    } : null,
    planNodes: nodeRows.map((node) => ({
      id: node.publicId,
      key: node.nodeKey,
      title: nodeTitles.get(node.nodeKey) ?? node.nodeKey,
      kind: node.kind,
      status: node.status,
      ordinal: node.ordinal,
      dependencyKeys: Array.isArray(node.dependencyKeys) ? node.dependencyKeys.map(String) : [],
      attempt: node.attempt,
      maxAttempts: node.maxAttempts,
      maxTokens: node.maxTokens,
      usedInputTokens: nodeUsage[node.nodeKey]?.inputTokens ?? node.usedInputTokens,
      usedOutputTokens: nodeUsage[node.nodeKey]?.outputTokens ?? node.usedOutputTokens,
      usedCostMicros: nodeUsage[node.nodeKey]?.costMicros ?? node.usedCostMicros,
      maxWallTimeMs: node.maxWallTimeMs,
      activeWallTimeMs: node.activeWallTimeMs,
      outputHash: node.outputHash,
      reused: node.reusedFromNodeRunId !== null,
      version: node.version,
      waitingReason: node.waitingReason,
      approvalContext: contextPacketCurrent && node.status === "waiting_for_user" && node.waitingReason === "node_approval"
        ? (() => {
            const spec = nodeSpecs.get(node.nodeKey);
            if (!spec?.requiresUserApproval || !binding || !node.executionInputHash
              || node.nodeSpecHash !== researchPlanNodeSpecHash(spec)) return null;
            const dependencyKeys = Array.isArray(node.dependencyKeys) ? node.dependencyKeys.map(String) : [];
            const dependencies = dependencyKeys.map((key) => outputByKey.get(key));
            if (dependencies.some((entry) => !entry || entry.status !== "succeeded" || !entry.outputHash || !entry.outputContent)) return null;
            const previewLimit = Math.min(2_000, Math.floor(6_000 / Math.max(1, dependencies.length)));
            const inputs = dependencies.map((entry) => ({
              nodeKey: entry!.nodeKey, title: nodeTitles.get(entry!.nodeKey) ?? entry!.nodeKey,
              outputHash: entry!.outputHash!, preview: cleanString(entry!.outputContent, previewLimit),
              truncated: entry!.outputContent!.length > previewLimit
            }));
            const upstream = inputs.at(-1);
            return {
              upstreamTitle: upstream?.title ?? "", upstreamOutputHash: upstream?.outputHash ?? null,
              approvalHash: node.executionInputHash, preview: upstream?.preview ?? "",
              nodeTitle: spec.title, nodeKind: spec.kind, instruction: cleanString(spec.instructions, 500), inputs,
              frozenInput: { revisionId: binding.inputRevisionId, sourceSnapshotCount: sources.length }
            };
          })()
        : null,
      errorCategory: node.errorCategory,
      errorSummary: node.errorSummary
    }))
  };
}

export type AgentNodeDecision = "approve" | "reject";

export type AgentRunControlCommand = "pause" | "resume" | "retry_node";

export interface AgentRunControlView {
  id: string;
  status: AgentRunStatus;
  phase: string;
  version: number;
  currentStep: number;
  updatedAt: Date;
}

export function toAgentRunControlView(row: AgentRunRow): AgentRunControlView {
  return {
    id: row.publicId,
    status: row.status,
    phase: row.phase,
    version: row.version,
    currentStep: row.currentStep,
    updatedAt: row.updatedAt
  };
}

function agentControlRequestHash(input: {
  command: AgentRunControlCommand;
  runPublicId: string;
  nodePublicId?: string;
  expectedRunVersion: number;
  expectedNodeVersion?: number;
  reason?: string;
}): string {
  return createHash("sha256").update(JSON.stringify({
    command: input.command,
    runPublicId: input.runPublicId,
    nodePublicId: input.nodePublicId ?? null,
    expectedRunVersion: input.expectedRunVersion,
    expectedNodeVersion: input.expectedNodeVersion ?? null,
    reason: cleanString(input.reason, 500).trim() || null
  })).digest("hex");
}

async function boundRunControlIdentity(runPublicId: string, userId: number) {
  const [identity] = await db.select({
    runId: agentRuns.id,
    projectId: agentRunResearchBindings.projectId,
    planVersionId: agentRunResearchBindings.planVersionId
  }).from(agentRuns)
    .leftJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .where(and(eq(agentRuns.publicId, runPublicId), eq(agentRuns.userId, userId)))
    .limit(1);
  if (!identity) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
  if (identity.projectId === null) {
    throw new TRPCError({ code: "CONFLICT", message: "只有绑定科研项目与批准计划的任务支持运行控制" });
  }
  if (!identity.planVersionId) {
    throw new TRPCError({ code: "CONFLICT", message: "科研任务没有绑定精确计划版本" });
  }
  return { runId: identity.runId, projectId: identity.projectId, planVersionId: identity.planVersionId };
}

async function lockWritableBoundRun(
  tx: AgentRunTransaction,
  identity: { runId: number; projectId: number },
  userId: number
): Promise<AgentRunRow> {
  // 固定 project -> member -> run 锁序，与撤权和节点审批保持一致。
  const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
    .where(eq(researchProjects.id, identity.projectId)).for("update").limit(1);
  const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
    .where(and(eq(projectMembers.projectId, identity.projectId), eq(projectMembers.userId, userId)))
    .for("update").limit(1);
  if (!project || !member) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
  if (member.role !== "owner" && member.role !== "editor") {
    throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权控制该科研 Agent 任务" });
  }
  if (project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档" });
  const [run] = await tx.select().from(agentRuns).where(and(
    eq(agentRuns.id, identity.runId), eq(agentRuns.userId, userId)
  )).for("update").limit(1);
  if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
  return run;
}

async function existingControlCommand(
  tx: AgentRunTransaction,
  runId: number,
  requestKey: string,
  requestHash: string
) {
  const [existing] = await tx.select().from(agentRunCommands).where(and(
    eq(agentRunCommands.runId, runId), eq(agentRunCommands.requestKey, requestKey)
  )).for("update").limit(1);
  if (existing && existing.requestHash !== requestHash) {
    throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同的运行控制命令" });
  }
  return existing ?? null;
}

export async function pauseOwnedResearchAgentRun(input: {
  runPublicId: string;
  userId: number;
  requestKey: string;
  expectedRunVersion: number;
  reason?: string;
  auditRecord: typeof auditLogs.$inferInsert;
}): Promise<{ row: AgentRunRow; commandId: string; idempotent: boolean }> {
  const identity = await boundRunControlIdentity(input.runPublicId, input.userId);
  const reason = cleanString(input.reason, 500).trim();
  const requestHash = agentControlRequestHash({
    command: "pause", runPublicId: input.runPublicId,
    expectedRunVersion: input.expectedRunVersion, reason
  });
  let commandId = "";
  let idempotent = false;
  await db.transaction(async (tx) => {
    const run = await lockWritableBoundRun(tx, identity, input.userId);
    const existing = await existingControlCommand(tx, run.id, input.requestKey, requestHash);
    if (existing) {
      commandId = existing.publicId;
      idempotent = true;
      return;
    }
    if (run.version !== input.expectedRunVersion) {
      throw new TRPCError({ code: "CONFLICT", message: "任务版本已变化，请刷新后重试" });
    }
    if (!(["pending", "running", "waiting", "waiting_for_user"] as string[]).includes(run.status)) {
      throw new TRPCError({ code: "CONFLICT", message: `任务当前为 ${run.status}，不能暂停` });
    }
    const now = new Date();
    commandId = randomUUID();
    await tx.insert(agentRunCommands).values({
      publicId: commandId, projectId: identity.projectId, runId: run.id,
      commandType: "pause", requestKey: cleanString(input.requestKey, 64), requestHash,
      expectedRunVersion: input.expectedRunVersion, status: "applied", actorId: input.userId,
      reason: reason || null, safeResult: { runStatus: "paused" }, appliedAt: now
    });
    // 先锁 run 后更新执行中节点/步骤。旧 worker 后续 complete/finish 会因 run status/lease CAS
    // 失败并回滚，不能在 pause 命令提交后写入 output、answer 或推进 currentStep。
    await tx.update(researchPlanNodeRuns).set({
      status: "ready", retryable: true, nextAttemptAt: now,
      // attempt 是已经开始过的尝试次数，暂停不能回写历史；恢复会建立下一 attempt，
      // 因而同步补偿一个上限，保证用户暂停不减少原有失败重试预算。
      maxAttempts: sql`greatest(${researchPlanNodeRuns.maxAttempts}, ${researchPlanNodeRuns.attempt} + 1)`,
      completedAt: null,
      errorCategory: "paused_checkpoint", errorSummary: null,
      version: sql`${researchPlanNodeRuns.version} + 1`
    }).where(and(
      eq(researchPlanNodeRuns.runId, run.id),
      eq(researchPlanNodeRuns.planVersionId, identity.planVersionId),
      eq(researchPlanNodeRuns.status, "running")
    ));
    await tx.update(agentRunSteps).set({
      status: "cancelled", errorCategory: "paused", completedAt: now
    }).where(and(eq(agentRunSteps.runId, run.id), eq(agentRunSteps.status, "running")));
    const result = await tx.update(agentRuns).set({
      status: "paused", phase: "paused", pauseRequestedAt: now,
      pauseRequestedBy: input.userId, pauseReason: reason || null,
      leaseOwner: null, leaseExpiresAt: null,
      version: sql`${agentRuns.version} + 1`
    }).where(and(
      eq(agentRuns.id, run.id), eq(agentRuns.version, input.expectedRunVersion),
      inArray(agentRuns.status, ["pending", "running", "waiting", "waiting_for_user"])
    ));
    if (affectedRows(result) !== 1) throw new TRPCError({ code: "CONFLICT", message: "任务状态已变化，请刷新后重试" });
    await tx.insert(agentRunEvents).values({
      runId: run.id, eventType: "status",
      payload: { status: "paused", phase: "paused", stage: "任务已在持久检查点暂停" }
    });
    await tx.insert(auditLogs).values({ ...input.auditRecord, targetId: input.runPublicId });
  });
  const [row] = await db.select().from(agentRuns).where(eq(agentRuns.id, identity.runId)).limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
  return { row, commandId, idempotent };
}

export async function resumeOwnedResearchAgentRun(input: {
  runPublicId: string;
  userId: number;
  requestKey: string;
  expectedRunVersion: number;
  auditRecord: typeof auditLogs.$inferInsert;
}): Promise<{ row: AgentRunRow; commandId: string; idempotent: boolean }> {
  const identity = await boundRunControlIdentity(input.runPublicId, input.userId);
  const requestHash = agentControlRequestHash({
    command: "resume", runPublicId: input.runPublicId, expectedRunVersion: input.expectedRunVersion
  });
  let commandId = "";
  let idempotent = false;
  await db.transaction(async (tx) => {
    const run = await lockWritableBoundRun(tx, identity, input.userId);
    const existing = await existingControlCommand(tx, run.id, input.requestKey, requestHash);
    if (existing) {
      commandId = existing.publicId;
      idempotent = true;
      return;
    }
    if (run.version !== input.expectedRunVersion) {
      throw new TRPCError({ code: "CONFLICT", message: "任务版本已变化，请刷新后重试" });
    }
    if (run.status !== "paused") throw new TRPCError({ code: "CONFLICT", message: "只有已暂停任务可以恢复" });
    await assertGeneratedPlanContentVisible(tx, identity.projectId, identity.planVersionId);
    await assertNoActiveGeneration(tx, run.id);
    await assertResearchCallsReconciled(tx, run.id);
    const [waitingNode] = await tx.select({ id: researchPlanNodeRuns.id }).from(researchPlanNodeRuns)
      .where(and(
        eq(researchPlanNodeRuns.runId, run.id),
        eq(researchPlanNodeRuns.planVersionId, identity.planVersionId),
        eq(researchPlanNodeRuns.status, "waiting_for_user")
      ))
      .limit(1);
    const resumedStatus = waitingNode ? "waiting_for_user" as const : "pending" as const;
    const resumedPhase = waitingNode ? "approval" : "plan_ready";
    const now = new Date();
    commandId = randomUUID();
    await tx.insert(agentRunCommands).values({
      publicId: commandId, projectId: identity.projectId, runId: run.id,
      commandType: "resume", requestKey: cleanString(input.requestKey, 64), requestHash,
      expectedRunVersion: input.expectedRunVersion, status: "applied", actorId: input.userId,
      safeResult: { runStatus: resumedStatus }, appliedAt: now
    });
    const result = await tx.update(agentRuns).set({
      status: resumedStatus, phase: resumedPhase, pauseRequestedAt: null,
      pauseRequestedBy: null, pauseReason: null, leaseOwner: null, leaseExpiresAt: null,
      nextAttemptAt: now, version: sql`${agentRuns.version} + 1`
    }).where(and(eq(agentRuns.id, run.id), eq(agentRuns.status, "paused"), eq(agentRuns.version, input.expectedRunVersion)));
    if (affectedRows(result) !== 1) throw new TRPCError({ code: "CONFLICT", message: "任务状态已变化，请刷新后重试" });
    await tx.insert(agentRunEvents).values({
      runId: run.id, eventType: "status",
      payload: waitingNode
        ? { status: "waiting_for_user", phase: "approval", stage: "任务已恢复，仍等待用户确认节点" }
        : { status: "pending", phase: "plan_ready", stage: "任务已恢复，等待执行器接管" }
    });
    await tx.insert(auditLogs).values({ ...input.auditRecord, targetId: input.runPublicId });
  });
  const [row] = await db.select().from(agentRuns).where(eq(agentRuns.id, identity.runId)).limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
  return { row, commandId, idempotent };
}

export async function retryOwnedResearchAgentNode(input: {
  runPublicId: string;
  nodePublicId: string;
  userId: number;
  requestKey: string;
  expectedRunVersion: number;
  expectedNodeVersion: number;
  reason?: string;
  auditRecord: typeof auditLogs.$inferInsert;
}): Promise<{ row: AgentRunRow; commandId: string; idempotent: boolean }> {
  const identity = await boundRunControlIdentity(input.runPublicId, input.userId);
  const reason = cleanString(input.reason, 500).trim();
  const requestHash = agentControlRequestHash({
    command: "retry_node", runPublicId: input.runPublicId, nodePublicId: input.nodePublicId,
    expectedRunVersion: input.expectedRunVersion, expectedNodeVersion: input.expectedNodeVersion, reason
  });
  let commandId = "";
  let idempotent = false;
  await db.transaction(async (tx) => {
    const run = await lockWritableBoundRun(tx, identity, input.userId);
    const existing = await existingControlCommand(tx, run.id, input.requestKey, requestHash);
    if (existing) {
      commandId = existing.publicId;
      idempotent = true;
      return;
    }
    const nodes = await tx.select().from(researchPlanNodeRuns)
      .where(and(
        eq(researchPlanNodeRuns.runId, run.id),
        eq(researchPlanNodeRuns.planVersionId, identity.planVersionId)
      )).orderBy(asc(researchPlanNodeRuns.ordinal)).for("update");
    const node = nodes.find((item) => item.publicId === input.nodePublicId);
    if (!node) throw new TRPCError({ code: "NOT_FOUND", message: "计划节点不存在" });
    if (run.version !== input.expectedRunVersion || node.version !== input.expectedNodeVersion) {
      throw new TRPCError({ code: "CONFLICT", message: "任务或节点版本已变化，请刷新后重试" });
    }
    if (!(["paused", "failed", "cancelled"] as string[]).includes(run.status)) {
      throw new TRPCError({ code: "CONFLICT", message: "请先暂停运行中的任务，再重试节点" });
    }
    if (run.terminationReason === "access_revoked" || run.errorCategory === "research_context_invalidated") {
      throw new TRPCError({ code: "CONFLICT", message: "任务的科研访问上下文已失效，不能重试" });
    }
    if (node.status !== "failed" && node.status !== "cancelled") {
      throw new TRPCError({ code: "CONFLICT", message: "只有失败或已取消的节点可以重试" });
    }
    await assertGeneratedPlanContentVisible(tx, identity.projectId, identity.planVersionId);
    await assertNoActiveGeneration(tx, run.id);
    await assertResearchCallsReconciled(tx, run.id);
    const byKey = new Map(nodes.map((item) => [item.nodeKey, item]));
    const dependencies = Array.isArray(node.dependencyKeys) ? node.dependencyKeys.map(String) : [];
    if (!dependencies.every((key) => byKey.get(key)?.status === "succeeded")) {
      throw new TRPCError({ code: "CONFLICT", message: "目标节点仍有未成功的上游，请从最早失败节点重试" });
    }
    const downstreamKeys = new Set<string>();
    const frontier = [node.nodeKey];
    while (frontier.length) {
      const upstreamKey = frontier.shift()!;
      for (const candidate of nodes) {
        const candidateDependencies = Array.isArray(candidate.dependencyKeys) ? candidate.dependencyKeys.map(String) : [];
        if (!downstreamKeys.has(candidate.nodeKey) && candidateDependencies.includes(upstreamKey)) {
          downstreamKeys.add(candidate.nodeKey);
          frontier.push(candidate.nodeKey);
        }
      }
    }
    const now = new Date();
    commandId = randomUUID();
    await tx.insert(agentRunCommands).values({
      publicId: commandId, projectId: identity.projectId, runId: run.id, nodeRunId: node.id,
      commandType: "retry_node", requestKey: cleanString(input.requestKey, 64), requestHash,
      expectedRunVersion: input.expectedRunVersion, expectedNodeVersion: input.expectedNodeVersion,
      status: "applied", actorId: input.userId, reason: reason || null,
      safeResult: { runStatus: "pending", nodeStatus: "ready", invalidatedDescendants: downstreamKeys.size }, appliedAt: now
    });
    const reset = {
      executionInputHash: null, checkpoint: null,
      waitingReason: null, waitingPayload: null,
      retryable: false, nextAttemptAt: now, errorCategory: null, errorSummary: null,
      outputKind: null, outputContent: null, outputHash: null, outputArtifactType: null, outputArtifactId: null,
      reusedFromNodeRunId: null, startedAt: null, completedAt: null
    } as const;
    const targetResult = await tx.update(researchPlanNodeRuns).set({
      ...reset, status: "ready", maxAttempts: sql`greatest(${researchPlanNodeRuns.maxAttempts}, ${researchPlanNodeRuns.attempt} + 1)`,
      checkpointVersion: sql`${researchPlanNodeRuns.checkpointVersion} + 1`,
      version: sql`${researchPlanNodeRuns.version} + 1`
    }).where(and(
      eq(researchPlanNodeRuns.id, node.id), eq(researchPlanNodeRuns.version, input.expectedNodeVersion),
      inArray(researchPlanNodeRuns.status, ["failed", "cancelled"])
    ));
    if (affectedRows(targetResult) !== 1) throw new TRPCError({ code: "CONFLICT", message: "节点状态已变化，请刷新后重试" });
    if (downstreamKeys.size) {
      await tx.update(researchPlanNodeRuns).set({
        ...reset, status: "pending", maxAttempts: sql`greatest(${researchPlanNodeRuns.maxAttempts}, ${researchPlanNodeRuns.attempt} + 1)`,
        checkpointVersion: sql`${researchPlanNodeRuns.checkpointVersion} + 1`,
        version: sql`${researchPlanNodeRuns.version} + 1`
      }).where(and(
        eq(researchPlanNodeRuns.runId, run.id),
        eq(researchPlanNodeRuns.planVersionId, identity.planVersionId),
        inArray(researchPlanNodeRuns.nodeKey, [...downstreamKeys])
      ));
    }
    const preservedSucceeded = nodes.filter((item) => item.status === "succeeded" && !downstreamKeys.has(item.nodeKey)).length;
    const runResult = await tx.update(agentRuns).set({
      status: "pending", phase: "plan_ready", currentStep: preservedSucceeded,
      terminationReason: null, errorCategory: null, answer: null, completedAt: null,
      pauseRequestedAt: null, pauseRequestedBy: null, pauseReason: null,
      cancelRequestedAt: null, cancelRequestedBy: null, cancelReason: null,
      leaseOwner: null, leaseExpiresAt: null, nextAttemptAt: now,
      version: sql`${agentRuns.version} + 1`
    }).where(and(eq(agentRuns.id, run.id), eq(agentRuns.version, input.expectedRunVersion)));
    if (affectedRows(runResult) !== 1) throw new TRPCError({ code: "CONFLICT", message: "任务状态已变化，请刷新后重试" });
    await tx.insert(agentRunEvents).values({
      runId: run.id, eventType: "status",
      payload: { status: "pending", phase: "plan_ready", stage: "目标节点及其下游已失效，等待重新执行", nodeKey: node.nodeKey }
    });
    await tx.insert(auditLogs).values({ ...input.auditRecord, targetId: input.nodePublicId });
  });
  const [row] = await db.select().from(agentRuns).where(eq(agentRuns.id, identity.runId)).limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
  return { row, commandId, idempotent };
}

function nodeDecisionHash(input: {
  runPublicId: string;
  nodePublicId: string;
  decision: AgentNodeDecision;
  expectedRunVersion: number;
  expectedNodeVersion: number;
  approvalHash: string;
  reason?: string;
}) {
  return createHash("sha256").update(JSON.stringify({
    runPublicId: input.runPublicId,
    nodePublicId: input.nodePublicId,
    decision: input.decision,
    expectedRunVersion: input.expectedRunVersion,
    expectedNodeVersion: input.expectedNodeVersion,
    approvalHash: input.approvalHash,
    reason: cleanString(input.reason, 500).trim() || null
  })).digest("hex");
}

export async function decideOwnedAgentNode(input: {
  runPublicId: string;
  nodePublicId: string;
  userId: number;
  decision: AgentNodeDecision;
  requestKey: string;
  expectedRunVersion: number;
  expectedNodeVersion: number;
  approvalHash: string;
  reason?: string;
  auditRecord: typeof auditLogs.$inferInsert;
}): Promise<{ row: AgentRunRow; commandId: string; idempotent: boolean }> {
  const reason = cleanString(input.reason, 500).trim();
  const requestHash = nodeDecisionHash(input);
  const [identity] = await db.select({
    runId: agentRuns.id,
    projectId: agentRunResearchBindings.projectId,
    planVersionId: agentRunResearchBindings.planVersionId
  }).from(agentRuns)
    .innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .where(and(eq(agentRuns.publicId, input.runPublicId), eq(agentRuns.userId, input.userId)))
    .limit(1);
  if (!identity || !identity.planVersionId) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
  const currentPlanVersionId = identity.planVersionId;

  let commandId = "";
  let idempotent = false;
  await db.transaction(async (tx) => {
    // 与成员撤权、启动任务保持同一锁序：project -> member -> run -> node。
    const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
      .where(eq(researchProjects.id, identity.projectId)).for("update").limit(1);
    const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
      .where(and(eq(projectMembers.projectId, identity.projectId), eq(projectMembers.userId, input.userId)))
      .for("update").limit(1);
    if (!project || !member) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
    if (member.role !== "owner" && member.role !== "editor") {
      throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权决定计划节点" });
    }
    if (project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档" });

    const [run] = await tx.select().from(agentRuns).where(and(
      eq(agentRuns.id, identity.runId), eq(agentRuns.userId, input.userId)
    )).for("update").limit(1);
    if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });

    const [existing] = await tx.select().from(agentRunCommands).where(and(
      eq(agentRunCommands.runId, run.id), eq(agentRunCommands.requestKey, input.requestKey)
    )).for("update").limit(1);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同的节点决定" });
      }
      commandId = existing.publicId;
      idempotent = true;
      return;
    }

    const [node] = await tx.select().from(researchPlanNodeRuns).where(and(
      eq(researchPlanNodeRuns.publicId, input.nodePublicId),
      eq(researchPlanNodeRuns.projectId, identity.projectId),
      eq(researchPlanNodeRuns.runId, run.id),
      eq(researchPlanNodeRuns.planVersionId, currentPlanVersionId)
    )).for("update").limit(1);
    if (!node) throw new TRPCError({ code: "NOT_FOUND", message: "计划节点不存在" });
    if (run.version !== input.expectedRunVersion || node.version !== input.expectedNodeVersion) {
      throw new TRPCError({ code: "CONFLICT", message: "任务或节点版本已变化，请刷新后重试" });
    }
    if (run.status !== "waiting_for_user" || node.status !== "waiting_for_user" || node.waitingReason !== "node_approval") {
      throw new TRPCError({ code: "CONFLICT", message: "当前节点不处于可决定状态" });
    }
    if (!node.executionInputHash || node.executionInputHash !== input.approvalHash) {
      throw new TRPCError({ code: "CONFLICT", message: "节点审批指纹已变化，请刷新后重试" });
    }
    if (input.decision === "approve") await assertGeneratedPlanContentVisible(tx, identity.projectId, currentPlanVersionId);

    const now = new Date();
    commandId = randomUUID();
    const safeResult = input.decision === "approve"
      ? { decision: "approve", runStatus: "pending", nodeStatus: "ready" }
      : { decision: "reject", runStatus: "cancelled", nodeStatus: "cancelled" };
    await tx.insert(agentRunCommands).values({
      publicId: commandId,
      projectId: identity.projectId,
      runId: run.id,
      nodeRunId: node.id,
      commandType: input.decision === "approve" ? "approve_node" : "reject_node",
      requestKey: cleanString(input.requestKey, 64),
      requestHash,
      expectedRunVersion: input.expectedRunVersion,
      expectedNodeVersion: input.expectedNodeVersion,
      status: "applied",
      actorId: input.userId,
      reason: reason || null,
      safeResult,
      appliedAt: now
    });

    if (input.decision === "approve") {
      const nodeResult = await tx.update(researchPlanNodeRuns).set({
        status: "ready", waitingReason: null, waitingPayload: null,
        checkpointVersion: sql`${researchPlanNodeRuns.checkpointVersion} + 1`,
        checkpoint: { approval: { commandId, approvalHash: input.approvalHash, nodeSpecHash: node.nodeSpecHash } },
        version: sql`${researchPlanNodeRuns.version} + 1`
      }).where(and(
        eq(researchPlanNodeRuns.id, node.id), eq(researchPlanNodeRuns.status, "waiting_for_user"),
        eq(researchPlanNodeRuns.version, input.expectedNodeVersion)
      ));
      const runResult = await tx.update(agentRuns).set({
        status: "pending", phase: "plan_ready", leaseOwner: null, leaseExpiresAt: null,
        version: sql`${agentRuns.version} + 1`
      }).where(and(
        eq(agentRuns.id, run.id), eq(agentRuns.status, "waiting_for_user"),
        eq(agentRuns.version, input.expectedRunVersion)
      ));
      if (affectedRows(nodeResult) !== 1 || affectedRows(runResult) !== 1) {
        throw new TRPCError({ code: "CONFLICT", message: "任务状态已变化，请刷新后重试" });
      }
      await tx.insert(agentRunEvents).values({
        runId: run.id,
        eventType: "status",
        payload: { status: "pending", phase: "plan_ready", stage: "节点已批准，等待继续执行", nodeKey: node.nodeKey }
      });
    } else {
      const nodeResult = await tx.update(researchPlanNodeRuns).set({
        status: "cancelled", waitingReason: null, waitingPayload: null,
        errorCategory: "user_rejected", errorSummary: "用户拒绝继续执行该计划节点",
        completedAt: now, version: sql`${researchPlanNodeRuns.version} + 1`
      }).where(and(
        eq(researchPlanNodeRuns.id, node.id), eq(researchPlanNodeRuns.status, "waiting_for_user"),
        eq(researchPlanNodeRuns.version, input.expectedNodeVersion)
      ));
      if (affectedRows(nodeResult) !== 1) throw new TRPCError({ code: "CONFLICT", message: "节点状态已变化，请刷新后重试" });
      await tx.update(researchPlanNodeRuns).set({
        status: "cancelled", errorCategory: "user_rejected", errorSummary: "上游节点被用户拒绝",
        completedAt: now, version: sql`${researchPlanNodeRuns.version} + 1`
      }).where(and(
        eq(researchPlanNodeRuns.runId, run.id),
        eq(researchPlanNodeRuns.planVersionId, currentPlanVersionId),
        inArray(researchPlanNodeRuns.status, ["pending", "ready", "running"])
      ));
      const runResult = await tx.update(agentRuns).set({
        status: "cancelled", phase: "cancelled", terminationReason: "cancelled",
        errorCategory: "user_rejected", answer: null, leaseOwner: null, leaseExpiresAt: null,
        completedAt: now, version: sql`${agentRuns.version} + 1`
      }).where(and(
        eq(agentRuns.id, run.id), eq(agentRuns.status, "waiting_for_user"),
        eq(agentRuns.version, input.expectedRunVersion)
      ));
      if (affectedRows(runResult) !== 1) throw new TRPCError({ code: "CONFLICT", message: "任务状态已变化，请刷新后重试" });
      await tx.insert(agentRunEvents).values([
        { runId: run.id, eventType: "status", payload: { status: "cancelled", phase: "cancelled", stage: "用户已拒绝继续执行计划节点", nodeKey: node.nodeKey } },
        { runId: run.id, eventType: "done", payload: { status: "cancelled", terminationReason: "cancelled", errorCategory: "user_rejected" } }
      ]);
    }
    await tx.insert(auditLogs).values({ ...input.auditRecord, targetId: input.nodePublicId });
  });
  const [row] = await db.select().from(agentRuns).where(eq(agentRuns.id, identity.runId)).limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
  return { row, commandId, idempotent };
}

function normalizedRunRequest(input: {
  sessionId: string;
  goal: string;
  subject?: string | null;
  plannedTools: string[];
  researchContext?: AgentResearchContext;
}) {
  return {
    sessionId: cleanString(input.sessionId, 120),
    goal: cleanString(input.goal, 4_000),
    subject: input.subject ? cleanString(input.subject, 60) : null,
    plannedTools: [...new Set(input.plannedTools.map((tool) => cleanString(tool, 80)))].slice(0, AGENT_MAX_TOOL_CALLS),
    researchContext: input.researchContext ? {
      projectId: input.researchContext.projectId,
      manuscriptId: input.researchContext.manuscriptId,
      inputRevisionId: input.researchContext.inputRevisionId,
      sourceSnapshotIds: [...new Set(input.researchContext.sourceSnapshotIds)].sort((a, b) => a - b),
      ...(input.researchContext.executionConfirmation !== undefined
        ? { executionConfirmation: input.researchContext.executionConfirmation } : {}),
      approvedPlan: input.researchContext.approvedPlan ? {
        planId: input.researchContext.approvedPlan.planId,
        planVersionId: input.researchContext.approvedPlan.planVersionId,
        contentHash: cleanString(input.researchContext.approvedPlan.contentHash, 64)
      } : null,
      contextPacket: input.researchContext.contextPacket ? {
        id: input.researchContext.contextPacket.id,
        hash: cleanString(input.researchContext.contextPacket.hash, 64)
      } : null
    } : null
  };
}

function runRequestHash(value: ReturnType<typeof normalizedRunRequest>) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function assertIdempotentRun(existing: AgentRunRow, normalized: ReturnType<typeof normalizedRunRequest>, expectedHash: string) {
  if (existing.requestHash === expectedHash) return;
  if (!existing.requestHash) {
    const legacy = normalizedRunRequest({
      sessionId: existing.sessionId,
      goal: existing.goal,
      subject: existing.subject,
      plannedTools: parseAgentState(existing.state).plannedTools
    });
    if (!normalized.researchContext && runRequestHash(legacy) === expectedHash) return;
  }
  throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同的 Agent 任务" });
}

export async function startAgentRun(input: {
  userId: number;
  requestKey: string;
  sessionId: string;
  goal: string;
  subject?: string;
  plannedTools: string[];
  researchContext?: AgentResearchContext;
  auditRecord?: typeof auditLogs.$inferInsert;
}): Promise<{ row: AgentRunRow; created: boolean }> {
  if (input.researchContext && !input.researchContext.approvedPlan) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "科研 Agent 必须从已批准的研究计划启动" });
  }
  const normalized = normalizedRunRequest(input);
  const requestHash = runRequestHash(normalized);
  if (!normalized.researchContext) {
    const existing = await db.select().from(agentRuns).where(and(
      eq(agentRuns.userId, input.userId), eq(agentRuns.requestKey, input.requestKey)
    )).limit(1);
    if (existing[0]) {
      await assertIdempotentRun(existing[0], normalized, requestHash);
      return { row: existing[0], created: false };
    }
  }

  const publicId = randomUUID();
  let existingBoundRun: AgentRunRow | null = null;
  try {
    await db.transaction(async (tx) => {
      if (normalized.researchContext) {
        // 与成员降权/移除保持相同锁顺序：project -> member -> plan -> run。
        // 这样 start 与 revoke 并发时，最终只能是“未创建”或“创建后被原子取消”。
        const [project] = await tx.select({ status: researchProjects.status })
          .from(researchProjects)
          .where(eq(researchProjects.id, normalized.researchContext.projectId))
          .for("update")
          .limit(1);
        const [member] = await tx.select({ role: projectMembers.role })
          .from(projectMembers)
          .where(and(
            eq(projectMembers.projectId, normalized.researchContext.projectId),
            eq(projectMembers.userId, input.userId)
          ))
          .for("update")
          .limit(1);
        if (!project || !member) {
          throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
        }
        if (project.status !== "active") {
          throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再启动任务" });
        }
        if (member.role !== "owner" && member.role !== "editor") {
          throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权启动科研 Agent" });
        }
        const [existing] = await tx.select().from(agentRuns).where(and(
          eq(agentRuns.userId, input.userId), eq(agentRuns.requestKey, input.requestKey)
        )).for("update").limit(1);
        if (existing) {
          await assertIdempotentRun(existing, normalized, requestHash);
          existingBoundRun = existing;
          return;
        }
      }
      const [created] = await tx.insert(agentRuns).values({
        publicId,
        userId: input.userId,
        sessionId: normalized.sessionId,
        requestKey: cleanString(input.requestKey, 64),
        requestHash,
        goal: normalized.goal,
        subject: normalized.subject,
        state: initialAgentState(normalized.plannedTools),
        maxSteps: AGENT_MAX_STEPS,
        maxToolCalls: AGENT_MAX_TOOL_CALLS
      });
      const runId = Number(created.insertId);
      if (normalized.researchContext) {
        const approvedPlan = normalized.researchContext.approvedPlan;
        if (!approvedPlan) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "科研 Agent 必须从已批准的研究计划启动" });
        }
        const [approved] = await tx.select({
          id: researchPlanVersions.id,
          status: researchPlanVersions.status,
          contentHash: researchPlanVersions.contentHash,
          currentVersionId: researchPlans.currentVersionId,
          inputRevisionId: researchPlans.inputRevisionId,
          manuscriptId: researchPlans.manuscriptId,
          planStatus: researchPlans.status,
          manuscriptCurrentRevisionId: researchManuscripts.currentRevisionId,
          manuscriptArchivedAt: researchManuscripts.archivedAt,
          planJson: researchPlanVersions.planJson,
          topologicalOrder: researchPlanVersions.topologicalOrder
        }).from(researchPlanVersions).innerJoin(researchPlans, and(
          eq(researchPlans.id, researchPlanVersions.planId),
          eq(researchPlans.projectId, researchPlanVersions.projectId)
        )).innerJoin(researchManuscripts, and(
          eq(researchManuscripts.id, researchPlans.manuscriptId),
          eq(researchManuscripts.projectId, researchPlans.projectId)
        )).where(and(
          eq(researchPlanVersions.id, approvedPlan.planVersionId),
          eq(researchPlanVersions.planId, approvedPlan.planId),
          eq(researchPlanVersions.projectId, normalized.researchContext.projectId)
        )).for("update").limit(1);
        if (!approved || approved.status !== "approved" || approved.planStatus !== "active"
          || approved.currentVersionId !== approved.id || approved.contentHash !== approvedPlan.contentHash
          || approved.manuscriptId !== normalized.researchContext.manuscriptId
          || approved.inputRevisionId !== normalized.researchContext.inputRevisionId
          || approved.manuscriptCurrentRevisionId !== approved.inputRevisionId || approved.manuscriptArchivedAt !== null) {
          throw new TRPCError({ code: "CONFLICT", message: "研究计划批准状态或内容摘要已变化，请刷新后重试" });
        }
        await assertGeneratedPlanContentVisible(tx, normalized.researchContext.projectId, approvedPlan.planVersionId);
        let materializedPlan: ReturnType<typeof validateResearchPlan>;
        try {
          materializedPlan = validateResearchPlan(approved.planJson);
        } catch {
          throw new TRPCError({ code: "CONFLICT", message: "批准计划的结构契约已失效，请生成新版本" });
        }
        if (JSON.stringify(materializedPlan.topologicalOrder) !== JSON.stringify(approved.topologicalOrder)) {
          throw new TRPCError({ code: "CONFLICT", message: "批准计划的拓扑摘要不一致，请生成新版本" });
        }
        const contextPacket = normalized.researchContext.contextPacket;
        if (contextPacket) {
          const [packet] = await tx.select().from(researchContextPackets).where(and(
            eq(researchContextPackets.id, contextPacket.id),
            eq(researchContextPackets.projectId, normalized.researchContext.projectId),
            eq(researchContextPackets.packetHash, contextPacket.hash),
            eq(researchContextPackets.planId, approvedPlan.planId),
            eq(researchContextPackets.planVersionId, approvedPlan.planVersionId),
            eq(researchContextPackets.planContentHash, approvedPlan.contentHash)
          )).for("update").limit(1);
          if (!packet || packet.status !== "ready" || !packet.packetHash) {
            throw new TRPCError({ code: "CONFLICT", message: "科研上下文包不存在或已经失效" });
          }
          const selectedItems = await tx.select({
            itemKind: researchContextPacketItems.itemKind,
            corpusSourceId: researchContextPacketItems.corpusSourceId,
            snapshotId: researchContextPacketItems.snapshotId,
            ingestionJobId: researchContextPacketItems.ingestionJobId,
            chunkId: researchContextPacketItems.chunkId,
            summaryNodeId: researchContextPacketItems.summaryNodeId,
            itemHash: researchContextPacketItems.itemHash
          }).from(researchContextPacketItems).where(and(
            eq(researchContextPacketItems.projectId, normalized.researchContext.projectId),
            eq(researchContextPacketItems.packetId, packet.id),
            eq(researchContextPacketItems.decision, "selected")
          ));
          if (!selectedItems.length || selectedItems.length !== packet.selectedCount) {
            throw new TRPCError({ code: "CONFLICT", message: "科研上下文包的选中证据不完整" });
          }
          const corpusSourceIds = [...new Set(selectedItems.map((item) => item.corpusSourceId))];
          const sources = await tx.select({
            id: researchCorpusSources.id,
            status: researchCorpusSources.status,
            sourceRevokedAt: researchCorpusSources.revokedAt,
            objectRevokedAt: researchSourceObjects.revokedAt,
            objectDeletedAt: researchSourceObjects.deletedAt
          }).from(researchCorpusSources).innerJoin(researchSourceObjects, and(
            eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
            eq(researchSourceObjects.id, researchCorpusSources.objectId)
          )).where(and(
              eq(researchCorpusSources.projectId, normalized.researchContext.projectId),
              inArray(researchCorpusSources.id, corpusSourceIds)
            )).for("update");
          const heads = await tx.select().from(researchCorpusSourceHeads).where(and(
            eq(researchCorpusSourceHeads.projectId, normalized.researchContext.projectId),
            inArray(researchCorpusSourceHeads.corpusSourceId, corpusSourceIds)
          )).for("update");
          const sourceStatus = new Map(sources.map((source) => [source.id,
            source.status === "ready" && !source.sourceRevokedAt && !source.objectRevokedAt && !source.objectDeletedAt
          ]));
          const headsBySource = new Map(heads.map((head) => [head.corpusSourceId, head]));
          if (selectedItems.some((item) => {
            const head = headsBySource.get(item.corpusSourceId);
            return sourceStatus.get(item.corpusSourceId) !== true || !head
              || head.snapshotId !== item.snapshotId || head.ingestionJobId !== item.ingestionJobId;
          })) {
            throw new TRPCError({ code: "CONFLICT", message: "科研上下文包引用的解析代已经变化" });
          }
          const chunkItems = selectedItems.filter((item): item is typeof item & { chunkId: number } => item.itemKind === "chunk" && item.chunkId !== null);
          const summaryItems = selectedItems.filter((item): item is typeof item & { summaryNodeId: number } => item.itemKind === "summary" && item.summaryNodeId !== null);
          const chunks = chunkItems.length ? await tx.select({ id: researchSourceChunks.id, contentHash: researchSourceChunks.contentHash })
            .from(researchSourceChunks).where(and(
              eq(researchSourceChunks.projectId, normalized.researchContext.projectId),
              inArray(researchSourceChunks.id, chunkItems.map((item) => item.chunkId)),
              eq(researchSourceChunks.status, "active")
            )) : [];
          const summaries = summaryItems.length ? await tx.select({ id: researchSummaryNodes.id, outputHash: researchSummaryNodes.outputHash })
            .from(researchSummaryNodes).where(and(
              eq(researchSummaryNodes.projectId, normalized.researchContext.projectId),
              inArray(researchSummaryNodes.id, summaryItems.map((item) => item.summaryNodeId)),
              eq(researchSummaryNodes.status, "ready")
            )) : [];
          const chunkHashes = new Map(chunks.map((chunk) => [chunk.id, chunk.contentHash]));
          const summaryHashes = new Map(summaries.map((summary) => [summary.id, summary.outputHash]));
          if (chunkItems.some((item) => chunkHashes.get(item.chunkId) !== item.itemHash)
            || summaryItems.some((item) => summaryHashes.get(item.summaryNodeId) !== item.itemHash)
            || chunkItems.length + summaryItems.length !== selectedItems.length) {
            throw new TRPCError({ code: "CONFLICT", message: "科研上下文包的证据内容已经变化" });
          }
          const selectedSnapshots = [...new Set(selectedItems.map((item) => item.snapshotId))].sort((a, b) => a - b);
          if (JSON.stringify(selectedSnapshots) !== JSON.stringify(normalized.researchContext.sourceSnapshotIds)) {
            throw new TRPCError({ code: "CONFLICT", message: "科研上下文包与冻结来源快照不一致" });
          }
        }
        await tx.insert(agentRunResearchBindings).values({
          runId,
          projectId: normalized.researchContext.projectId,
          manuscriptId: normalized.researchContext.manuscriptId,
          inputRevisionId: normalized.researchContext.inputRevisionId,
          planId: approvedPlan.planId,
          planVersionId: approvedPlan.planVersionId,
          planContentHash: approvedPlan.contentHash,
          contextPacketId: normalized.researchContext.contextPacket?.id ?? null,
          contextPacketHash: normalized.researchContext.contextPacket?.hash ?? null
        });
        if (normalized.researchContext.sourceSnapshotIds.length) {
          await tx.insert(agentRunResearchSources).values(normalized.researchContext.sourceSnapshotIds.map((sourceSnapshotId) => ({
            runId,
            projectId: normalized.researchContext!.projectId,
            sourceSnapshotId
          })));
        }
        const nodesByKey = new Map(materializedPlan.plan.nodes.map((node) => [node.key, node]));
        const executorConfig = bindResearchNodeExecutorConfig(loadResearchNodeExecutorConfig());
        const configHash = executionConfirmationHash(executorConfig);
        if (executorConfig.mode === "model" && normalized.researchContext?.executionConfirmation !== configHash) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "请核对当前执行模型并确认资料处理后再启动。模型配置变化时需重新确认。" });
        }
        const researchExecution: ResearchExecutionSnapshot = {
          mode: executorConfig.mode, config: executorConfig,
          ...(executorConfig.mode === "model" ? {
            confirmation: { configHash, confirmedBy: input.userId, confirmedAt: new Date().toISOString() }
          } : {}),
          limits: {
            maxTokens: materializedPlan.plan.budget.maxTokens,
            maxCostMicros: materializedPlan.plan.budget.maxCostMicros,
            maxWallTimeMs: materializedPlan.plan.budget.maxWallTimeMs
          }
        };
        const executionBasisByKey = researchPlanExecutionBasisHashes(materializedPlan.plan);
        await tx.insert(researchPlanNodeRuns).values(materializedPlan.topologicalOrder.map((nodeKey, ordinal) => {
          const node = nodesByKey.get(nodeKey)!;
          return {
            publicId: randomUUID(),
            projectId: normalized.researchContext!.projectId,
            runId,
            planId: approvedPlan.planId,
            planVersionId: approvedPlan.planVersionId,
            nodeKey,
            ordinal,
            kind: node.kind,
            status: node.dependsOn.length === 0 ? "ready" as const : "pending" as const,
            dependencyKeys: node.dependsOn,
            nodeSpecHash: researchPlanNodeSpecHash(node),
            executionBasisHash: executionBasisByKey[nodeKey],
            modelAlias: executorConfig.mode === "model" && ["analyze", "outline", "draft", "review"].includes(node.kind)
              ? "configured-model" : "deterministic-v1",
            promptVersion: executorConfig.mode === "model" && ["analyze", "outline", "draft", "review"].includes(node.kind)
              ? RESEARCH_NODE_MODEL_PROMPT_VERSION : "research-node-deterministic-v1",
            schemaContractVersion: "research-plan-v1",
            toolContractVersion: "frozen-research-input-v1",
            maxTokens: node.budget.maxTokens,
            maxCostMicros: executorConfig.mode === "model" ? materializedPlan.plan.budget.maxCostMicros : 0,
            maxWallTimeMs: node.budget.maxWallTimeMs,
            maxToolCalls: node.budget.maxToolCalls
          };
        }));
        await tx.update(agentRuns).set({
          state: { ...initialAgentState(normalized.plannedTools), researchExecution },
          maxSteps: materializedPlan.plan.nodes.length,
          maxToolCalls: materializedPlan.plan.budget.maxToolCalls,
          phase: "plan_ready"
        }).where(eq(agentRuns.id, runId));
      }
      await tx.insert(agentRunEvents).values({
        runId,
        eventType: "status",
        payload: { status: "pending", phase: "planning", stage: "任务已创建" }
      });
      if (input.auditRecord) await tx.insert(auditLogs).values({ ...input.auditRecord, targetId: publicId });
    });
  } catch (error) {
    if (!isDuplicateEntry(error)) throw error;
    // 唯一键是最终幂等防线：两个实例同时 start 时，输掉竞争的一方读取赢家。
    const raced = await db.select().from(agentRuns).where(and(
      eq(agentRuns.userId, input.userId), eq(agentRuns.requestKey, input.requestKey)
    )).limit(1);
    if (raced[0]) {
      await assertIdempotentRun(raced[0], normalized, requestHash);
      return { row: raced[0], created: false };
    }
    throw error;
  }
  if (existingBoundRun) return { row: existingBoundRun, created: false };
  const [row] = await db.select().from(agentRuns).where(eq(agentRuns.publicId, publicId)).limit(1);
  if (!row) throw new Error("Agent 任务创建后无法读取");
  return { row, created: true };
}

export async function findOwnedAgentRun(publicId: string, userId: number): Promise<AgentRunRow | null> {
  const [row] = await db.select({ run: agentRuns }).from(agentRuns)
    .leftJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .leftJoin(projectMembers, and(
      eq(projectMembers.projectId, agentRunResearchBindings.projectId),
      eq(projectMembers.userId, agentRuns.userId)
    ))
    .where(and(
      eq(agentRuns.publicId, publicId),
      eq(agentRuns.userId, userId),
      or(isNull(agentRunResearchBindings.runId), isNotNull(projectMembers.id))
    )).limit(1);
  return row?.run ?? null;
}

export async function findOwnedWritableAgentRun(publicId: string, userId: number): Promise<AgentRunRow | null> {
  const [row] = await db.select({ run: agentRuns }).from(agentRuns)
    .leftJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .leftJoin(projectMembers, and(
      eq(projectMembers.projectId, agentRunResearchBindings.projectId),
      eq(projectMembers.userId, agentRuns.userId)
    ))
    .leftJoin(researchProjects, eq(researchProjects.id, agentRunResearchBindings.projectId))
    .where(and(
      eq(agentRuns.publicId, publicId),
      eq(agentRuns.userId, userId),
      or(
        isNull(agentRunResearchBindings.runId),
        and(
          inArray(projectMembers.role, ["owner", "editor"]),
          eq(researchProjects.status, "active")
        )
      )
    )).limit(1);
  return row?.run ?? null;
}

export async function findAgentRunById(id: number): Promise<AgentRunRow | null> {
  const [row] = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
  return row ?? null;
}

export async function hasAgentRunExecutionAccess(runId: number): Promise<boolean> {
  const [row] = await db.select({
    bindingRunId: agentRunResearchBindings.runId,
    memberRole: projectMembers.role,
    projectStatus: researchProjects.status
  }).from(agentRuns)
    .leftJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .leftJoin(projectMembers, and(
      eq(projectMembers.projectId, agentRunResearchBindings.projectId),
      eq(projectMembers.userId, agentRuns.userId)
    ))
    .leftJoin(researchProjects, eq(researchProjects.id, agentRunResearchBindings.projectId))
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!row) return false;
  if (row.bindingRunId === null) return true;
  return row.projectStatus === "active" && (row.memberRole === "owner" || row.memberRole === "editor");
}

export async function claimAgentLease(runId: number, owner: string, leaseMs: number, now = new Date()): Promise<boolean> {
  const expiresAt = new Date(now.getTime() + leaseMs);
  const [identity] = await db.select({
    projectId: agentRunResearchBindings.projectId,
    userId: agentRuns.userId
  }).from(agentRuns)
    .leftJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!identity) return false;
  return db.transaction(async (tx) => {
    if (identity.projectId !== null) {
      const [project] = await tx.select({ status: researchProjects.status })
        .from(researchProjects).where(eq(researchProjects.id, identity.projectId)).for("update").limit(1);
      const [member] = await tx.select({ role: projectMembers.role })
        .from(projectMembers).where(and(
          eq(projectMembers.projectId, identity.projectId), eq(projectMembers.userId, identity.userId)
        )).for("update").limit(1);
      if (project?.status !== "active" || (member?.role !== "owner" && member?.role !== "editor")) return false;
    }
    const result = await tx.update(agentRuns).set({
      status: "running",
      leaseOwner: cleanString(owner, 64),
      leaseExpiresAt: expiresAt,
      startedAt: sql`coalesce(${agentRuns.startedAt}, ${now})`,
      version: sql`${agentRuns.version} + 1`
    }).where(and(
      eq(agentRuns.id, runId),
      inArray(agentRuns.status, ["pending", "running", "waiting"]),
      or(isNull(agentRuns.leaseOwner), isNull(agentRuns.leaseExpiresAt), lt(agentRuns.leaseExpiresAt, now), eq(agentRuns.leaseOwner, owner))
    ));
    const claimed = affectedRows(result) === 1;
    if (claimed) {
      // 旧进程可能在“步骤已记 running、结果尚未 checkpoint”时崩溃。新租约接管后将
      // 半步明确标成失败，再为同一 ordinal 创建下一 attempt，避免永久悬挂的步骤记录。
      await tx.update(agentRunSteps).set({
        status: "failed", errorCategory: "worker_lost", completedAt: now
      }).where(and(eq(agentRunSteps.runId, runId), eq(agentRunSteps.status, "running")));
      // DAG 节点同样需要可恢复：旧 worker 只把节点推进到 running、尚未提交输出时，
      // 新租约把仍有重试额度的节点退回 ready；额度耗尽则留下明确 failed 终态。
      await tx.update(researchPlanNodeRuns).set({
        status: "ready", retryable: true, nextAttemptAt: now,
        errorCategory: "worker_lost", errorSummary: "执行进程中断，已从节点检查点恢复",
        version: sql`${researchPlanNodeRuns.version} + 1`
      }).where(and(
        eq(researchPlanNodeRuns.runId, runId),
        eq(researchPlanNodeRuns.status, "running"),
        sql`${researchPlanNodeRuns.attempt} < ${researchPlanNodeRuns.maxAttempts}`
      ));
      await tx.update(researchPlanNodeRuns).set({
        status: "failed", retryable: false, completedAt: now,
        errorCategory: "retry_exhausted", errorSummary: "节点重试次数已耗尽",
        version: sql`${researchPlanNodeRuns.version} + 1`
      }).where(and(eq(researchPlanNodeRuns.runId, runId), eq(researchPlanNodeRuns.status, "running")));
    }
    return claimed;
  });
}

export async function renewAgentLease(runId: number, owner: string, leaseMs: number): Promise<boolean> {
  const result = await db.update(agentRuns).set({
    leaseExpiresAt: new Date(Date.now() + leaseMs),
    version: sql`${agentRuns.version} + 1`
  }).where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "running"), eq(agentRuns.leaseOwner, owner)));
  return affectedRows(result) === 1;
}

export async function releaseAgentLease(runId: number, owner: string): Promise<void> {
  await db.update(agentRuns).set({ leaseOwner: null, leaseExpiresAt: null }).where(and(
    eq(agentRuns.id, runId), eq(agentRuns.leaseOwner, owner), inArray(agentRuns.status, ["pending", "running", "waiting"])
  ));
}

export async function beginAgentStep(input: {
  run: AgentRunRow;
  owner: string;
  kind: string;
  actionName: string;
  actionHash: string;
  args?: Record<string, unknown>;
}): Promise<AgentRunStepRow> {
  return db.transaction(async (tx) => {
    // 锁住 run 行，把“确认仍持有租约”和“创建 running step”放进同一临界区。
    // cancel 会等待这里提交，随后把刚建的 running step 一并标 cancelled，不留悬挂半步。
    const [live] = await tx.select({
      currentStep: agentRuns.currentStep, status: agentRuns.status, leaseOwner: agentRuns.leaseOwner
    }).from(agentRuns).where(eq(agentRuns.id, input.run.id)).for("update").limit(1);
    if (!live || live.status !== "running" || live.leaseOwner !== input.owner) throw new Error("AGENT_LEASE_LOST");
    const ordinal = live.currentStep + 1;
    const [attemptRow] = await tx.select({ value: max(agentRunSteps.attempt) }).from(agentRunSteps).where(and(
      eq(agentRunSteps.runId, input.run.id), eq(agentRunSteps.ordinal, ordinal)
    ));
    const attempt = Number(attemptRow?.value ?? 0) + 1;
    const startedAt = new Date();
    await tx.insert(agentRunSteps).values({
      runId: input.run.id, ordinal, attempt, kind: cleanString(input.kind, 24), status: "running",
      actionName: cleanString(input.actionName, 80), actionHash: input.actionHash,
      args: input.args ? boundedJson(input.args, 8_000) : null, startedAt
    });
    const [step] = await tx.select().from(agentRunSteps).where(and(
      eq(agentRunSteps.runId, input.run.id), eq(agentRunSteps.ordinal, ordinal), eq(agentRunSteps.attempt, attempt)
    )).limit(1);
    if (!step) throw new Error("Agent 步骤创建后无法读取");
    return step;
  });
}

export async function completeAgentStep(input: {
  runId: number;
  stepId: number;
  owner: string;
  state: AgentRunState;
  phase: string;
  toolCallIncrement?: number;
  result?: Record<string, unknown>;
  newInfoHash?: string;
  latencyMs: number;
  leaseMs: number;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.update(agentRunSteps).set({
      status: "completed", result: input.result ?? null, newInfoHash: input.newInfoHash ?? null,
      latencyMs: input.latencyMs, completedAt: new Date()
    }).where(and(eq(agentRunSteps.id, input.stepId), eq(agentRunSteps.status, "running")));
    const result = await tx.update(agentRuns).set({
      state: input.state, phase: cleanString(input.phase, 32),
      currentStep: sql`${agentRuns.currentStep} + 1`,
      toolCallCount: sql`${agentRuns.toolCallCount} + ${input.toolCallIncrement ?? 0}`,
      leaseExpiresAt: new Date(Date.now() + input.leaseMs),
      version: sql`${agentRuns.version} + 1`
    }).where(and(eq(agentRuns.id, input.runId), eq(agentRuns.status, "running"), eq(agentRuns.leaseOwner, input.owner)));
    if (affectedRows(result) !== 1) throw new Error("AGENT_LEASE_LOST");
    return true;
  });
}

export async function failAgentStep(stepId: number, errorCategory: string, latencyMs: number): Promise<void> {
  await db.update(agentRunSteps).set({
    status: "failed", errorCategory: cleanString(errorCategory, 48), latencyMs, completedAt: new Date()
  }).where(and(eq(agentRunSteps.id, stepId), eq(agentRunSteps.status, "running")));
}

export async function finishAgentRun(input: {
  runId: number;
  owner: string;
  status: "completed" | "failed";
  reason: AgentTerminationReason;
  answer: string;
  errorCategory?: string;
  events?: { type: "status" | "delta" | "replace" | "done" | "error"; payload: Record<string, unknown> }[];
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const result = await tx.update(agentRuns).set({
      status: input.status,
      phase: input.status === "completed" ? "completed" : "failed",
      terminationReason: input.reason,
      errorCategory: input.errorCategory ? cleanString(input.errorCategory, 48) : null,
      answer: cleanString(input.answer, 24_000),
      leaseOwner: null,
      leaseExpiresAt: null,
      completedAt: new Date(),
      version: sql`${agentRuns.version} + 1`
    }).where(and(
      eq(agentRuns.id, input.runId), eq(agentRuns.status, "running"), eq(agentRuns.leaseOwner, input.owner),
      gt(agentRuns.leaseExpiresAt, new Date())
    ));
    if (affectedRows(result) !== 1) return false;
    if (input.events?.length) {
      await tx.insert(agentRunEvents).values(input.events.map((event) => ({
        runId: input.runId, eventType: event.type, payload: boundedJson(event.payload, 16_000)
      })));
    }
    return true;
  });
}

export type AgentRunTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
const ACTIVE_AGENT_RUN_STATUSES = ["pending", "running", "waiting", "waiting_for_user", "paused"] as const;

/**
 * 必须在成员/项目变更的同一事务中调用。调用方先按 project -> member 的顺序加锁，
 * 本函数再锁 run，避免撤权已经提交但后台任务仍继续读写冻结论文正文。
 */
export async function cancelBoundAgentRunsForAccessChange(
  tx: AgentRunTransaction,
  input: {
    projectId: number;
    userId?: number;
    runId?: number;
    contextPacketIds?: number[];
    actorId?: number;
    reason: string;
  }
): Promise<number[]> {
  const targets = await tx.select({ id: agentRuns.id }).from(agentRuns)
    .innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .where(and(
      eq(agentRunResearchBindings.projectId, input.projectId),
      input.userId ? eq(agentRuns.userId, input.userId) : undefined,
      input.runId ? eq(agentRuns.id, input.runId) : undefined,
      input.contextPacketIds?.length ? inArray(agentRunResearchBindings.contextPacketId, input.contextPacketIds) : undefined,
      inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES])
    ))
    .for("update");
  const runIds = targets.map((target) => target.id);
  if (!runIds.length) return [];
  await cancelGenerationsForRuns(tx, { runIds, category: "access_revoked" });
  const now = new Date();
  await tx.update(agentRuns).set({
    status: "cancelled",
    phase: "cancelled",
    terminationReason: "access_revoked",
    errorCategory: "authorization_revoked",
    answer: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    cancelRequestedAt: now,
    cancelRequestedBy: input.actorId ?? null,
    cancelReason: cleanString(input.reason, 500),
    completedAt: now,
    version: sql`${agentRuns.version} + 1`
  }).where(and(inArray(agentRuns.id, runIds), inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES])));
  await tx.update(agentRunSteps).set({
    status: "cancelled", errorCategory: "authorization_revoked", completedAt: now
  }).where(and(inArray(agentRunSteps.runId, runIds), eq(agentRunSteps.status, "running")));
  await tx.update(researchPlanNodeRuns).set({
    status: "cancelled",
    errorCategory: "authorization_revoked",
    errorSummary: "项目执行权限已撤销",
    completedAt: now,
    version: sql`${researchPlanNodeRuns.version} + 1`
  }).where(and(
    inArray(researchPlanNodeRuns.runId, runIds),
    inArray(researchPlanNodeRuns.status, ["pending", "ready", "running", "waiting_for_user"])
  ));
  await tx.insert(agentRunEvents).values(runIds.flatMap((runId) => ([
    {
      runId,
      eventType: "status" as const,
      payload: { status: "cancelled", phase: "cancelled", stage: "项目执行权限已撤销" }
    },
    {
      runId,
      eventType: "done" as const,
      payload: { status: "cancelled", terminationReason: "access_revoked" }
    }
  ])));
  return runIds;
}

export async function cancelAgentRunForLostResearchAccess(runId: number): Promise<boolean> {
  const [identity] = await db.select({
    projectId: agentRunResearchBindings.projectId,
    userId: agentRuns.userId
  }).from(agentRuns)
    .innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!identity) return false;
  return db.transaction(async (tx) => {
    const [project] = await tx.select({ status: researchProjects.status })
      .from(researchProjects)
      .where(eq(researchProjects.id, identity.projectId))
      .for("update")
      .limit(1);
    const [member] = await tx.select({ role: projectMembers.role })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, identity.projectId), eq(projectMembers.userId, identity.userId)))
      .for("update")
      .limit(1);
    if (project?.status === "active" && (member?.role === "owner" || member?.role === "editor")) return false;
    const cancelled = await cancelBoundAgentRunsForAccessChange(tx, {
      projectId: identity.projectId,
      userId: identity.userId,
      runId,
      reason: "项目成员关系、角色或项目状态已变化"
    });
    return cancelled.length > 0;
  });
}

/**
 * 上下文包是运行时读取正文的 capability。解析 head、来源状态或证据 hash 任一变化后，
 * 仍有项目写权限也不能继续执行；并且已生成的节点正文和流事件必须立即不可读取。
 */
export async function cancelAgentRunForInvalidResearchContext(runId: number,
  reason: "context_packet" | "generated_plan" = "context_packet"): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [target] = await tx.select({
      id: agentRuns.id,
      projectId: agentRunResearchBindings.projectId,
      contextPacketId: agentRunResearchBindings.contextPacketId,
      planVersionId: agentRunResearchBindings.planVersionId
    }).from(agentRuns)
      .innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
      .where(eq(agentRuns.id, runId))
      .for("update")
      .limit(1);
    if (!target || (reason === "context_packet" ? !target.contextPacketId : !target.planVersionId)) return false;
    const now = new Date();
    const result = await tx.update(agentRuns).set({
      status: "cancelled",
      phase: "cancelled",
      terminationReason: "access_revoked",
      errorCategory: "research_context_invalidated",
      answer: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      cancelRequestedAt: now,
      cancelReason: reason === "generated_plan" ? "研究计划引用的来源已经失效" : "科研上下文包已经失效",
      completedAt: now,
      version: sql`${agentRuns.version} + 1`
    }).where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES])));
    if (affectedRows(result) !== 1) return false;
    await cancelGenerationsForRuns(tx, { runIds: [runId], category: "input_changed" });
    await tx.update(agentRunSteps).set({
      status: "cancelled", errorCategory: "research_context_invalidated", completedAt: now
    }).where(and(eq(agentRunSteps.runId, runId), eq(agentRunSteps.status, "running")));
    await tx.update(researchPlanNodeRuns).set({
      status: "cancelled",
      outputContent: null,
      errorCategory: "research_context_invalidated",
      errorSummary: "科研上下文包已经失效",
      completedAt: now,
      version: sql`${researchPlanNodeRuns.version} + 1`
    }).where(and(
      eq(researchPlanNodeRuns.runId, runId),
      inArray(researchPlanNodeRuns.status, ["pending", "ready", "running", "waiting_for_user"])
    ));
    await tx.update(researchPlanNodeRuns).set({
      outputContent: null,
      errorCategory: "research_context_invalidated",
      errorSummary: "科研上下文包已经失效",
      version: sql`${researchPlanNodeRuns.version} + 1`
    }).where(and(
      eq(researchPlanNodeRuns.runId, runId),
      inArray(researchPlanNodeRuns.status, ["succeeded", "failed", "cancelled", "superseded"])
    ));
    await tx.update(agentRunEvents).set({
      payload: { redacted: true, reason: "research_context_invalidated" }
    }).where(and(
      eq(agentRunEvents.runId, runId),
      inArray(agentRunEvents.eventType, ["delta", "replace"])
    ));
    await tx.insert(agentRunEvents).values([
      {
        runId,
        eventType: "status",
        payload: { status: "cancelled", phase: "cancelled", stage: "科研上下文包已经失效" }
      },
      {
        runId,
        eventType: "done",
        payload: { status: "cancelled", terminationReason: "access_revoked", errorCategory: "research_context_invalidated" }
      }
    ]);
    return true;
  });
}

export async function cancelOwnedAgentRun(publicId: string, userId: number): Promise<{ row: AgentRunRow | null; cancelled: boolean }> {
  const cancelled = await db.transaction(async (tx) => {
    const [target] = await tx.select({ id: agentRuns.id }).from(agentRuns)
      .leftJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
      .leftJoin(projectMembers, and(
        eq(projectMembers.projectId, agentRunResearchBindings.projectId),
        eq(projectMembers.userId, agentRuns.userId)
      ))
      .leftJoin(researchProjects, eq(researchProjects.id, agentRunResearchBindings.projectId))
      .where(and(
        eq(agentRuns.publicId, publicId),
        eq(agentRuns.userId, userId),
        or(
          isNull(agentRunResearchBindings.runId),
          and(inArray(projectMembers.role, ["owner", "editor"]), eq(researchProjects.status, "active"))
        )
      )).for("update").limit(1);
    if (!target) return false;
    const result = await tx.update(agentRuns).set({
      status: "cancelled", phase: "cancelled", terminationReason: "cancelled",
      leaseOwner: null, leaseExpiresAt: null, completedAt: new Date(), version: sql`${agentRuns.version} + 1`
    }).where(and(
      eq(agentRuns.id, target.id), inArray(agentRuns.status, ["pending", "running", "waiting", "waiting_for_user", "paused"])
    ));
    if (affectedRows(result) !== 1) return false;
    await cancelGenerationsForRuns(tx, { runIds: [target.id], category: "cancelled" });
    await tx.update(agentRunSteps).set({
      status: "cancelled", errorCategory: "cancelled", completedAt: new Date()
    }).where(and(eq(agentRunSteps.runId, target.id), eq(agentRunSteps.status, "running")));
    await tx.update(researchPlanNodeRuns).set({
      status: "cancelled", errorCategory: "cancelled", errorSummary: "任务已由用户取消",
      completedAt: new Date(), version: sql`${researchPlanNodeRuns.version} + 1`
    }).where(and(
      eq(researchPlanNodeRuns.runId, target.id),
      inArray(researchPlanNodeRuns.status, ["pending", "ready", "running", "waiting_for_user"])
    ));
    // run、半步与可重放终态事件必须同事务提交；否则进程在中间崩溃会出现
    // “库里已 cancelled，但客户端永远收不到 done”的不可恢复裂缝。
    await tx.insert(agentRunEvents).values([
      { runId: target.id, eventType: "status", payload: { status: "cancelled", phase: "cancelled", stage: "任务已取消" } },
      { runId: target.id, eventType: "done", payload: { status: "cancelled", terminationReason: "cancelled" } }
    ]);
    return true;
  });
  return { row: await findOwnedAgentRun(publicId, userId), cancelled };
}

export async function listOwnedAgentRuns(input: {
  userId: number;
  sessionId?: string;
  cursor?: number;
  limit: number;
}): Promise<AgentRunRow[]> {
  const rows = await db.select({ run: agentRuns }).from(agentRuns)
    .leftJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .leftJoin(projectMembers, and(
      eq(projectMembers.projectId, agentRunResearchBindings.projectId),
      eq(projectMembers.userId, agentRuns.userId)
    ))
    .where(and(
      eq(agentRuns.userId, input.userId),
      input.sessionId ? eq(agentRuns.sessionId, input.sessionId) : undefined,
      input.cursor ? lt(agentRuns.id, input.cursor) : undefined,
      or(isNull(agentRunResearchBindings.runId), isNotNull(projectMembers.id))
    )).orderBy(desc(agentRuns.id)).limit(input.limit);
  return rows.map((row) => row.run);
}

export async function agentEventsAfter(runId: number, afterId: number, limit: number) {
  const [binding] = await db.select().from(agentRunResearchBindings)
    .where(eq(agentRunResearchBindings.runId, runId)).limit(1);
  const packetCurrent = !binding?.contextPacketId || !binding.contextPacketHash
    ? true
    : (await loadReadyResearchContextEvidence({
        projectId: binding.projectId,
        packetId: binding.contextPacketId,
        packetHash: binding.contextPacketHash
      })) !== null;
  const contextPacketCurrent = packetCurrent && (!binding?.planVersionId
    || await generatedPlanContentVisible(db, binding.projectId, binding.planVersionId));
  const items = await db.select({
    id: agentRunEvents.id, type: agentRunEvents.eventType, payload: agentRunEvents.payload, createdAt: agentRunEvents.createdAt
  }).from(agentRunEvents).where(and(
    eq(agentRunEvents.runId, runId), gt(agentRunEvents.id, afterId)
  )).orderBy(asc(agentRunEvents.id)).limit(limit);
  if (contextPacketCurrent) return items;
  return items.map((item) => item.type === "delta" || item.type === "replace"
    ? { ...item, payload: { redacted: true, reason: "research_context_invalidated" } }
    : item);
}

export async function recoverableAgentRunIds(limit = 20, now = new Date()): Promise<number[]> {
  const rows = await db.select({ id: agentRuns.id }).from(agentRuns)
    .leftJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .leftJoin(projectMembers, and(
      eq(projectMembers.projectId, agentRunResearchBindings.projectId),
      eq(projectMembers.userId, agentRuns.userId)
    ))
    .leftJoin(researchProjects, eq(researchProjects.id, agentRunResearchBindings.projectId))
    .where(and(
      or(
        eq(agentRuns.status, "pending"),
        eq(agentRuns.status, "waiting"),
        and(eq(agentRuns.status, "running"), or(isNull(agentRuns.leaseExpiresAt), lt(agentRuns.leaseExpiresAt, now)))
      ),
      or(
        isNull(agentRunResearchBindings.runId),
        and(inArray(projectMembers.role, ["owner", "editor"]), eq(researchProjects.status, "active"))
      )
    )).orderBy(asc(agentRuns.createdAt)).limit(limit);
  return rows.map((row) => row.id);
}
