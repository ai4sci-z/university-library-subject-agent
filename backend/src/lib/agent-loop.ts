import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  agentRunResearchBindings,
  agentRunResearchSources,
  agentRunCommands,
  agentRunEvents,
  agentRuns,
  manuscriptSections,
  projectMembers,
  researchPlanNodeRuns,
  researchPlanVersions,
  researchProjects,
  researchSources,
  sourceSnapshots
} from "../db/schema.js";
import {
  RESEARCH_PLAN_RUNTIME_CONSTRAINT_PREFIX,
  validateResearchPlan,
  type ResearchPlanNode
} from "./research-plan-contract.js";
import {
  loadReadyResearchContextEvidence,
  type ResearchContextEvidenceItem
} from "./research-context-packet-store.js";
import { runReadOnlyAgentTool, type ToolResult } from "./agent-tools.js";
import { generatedPlanContentVisible } from "./research-generated-plan-visibility.js";
import {
  appendAgentEvent,
  beginAgentStep,
  cancelAgentRunForInvalidResearchContext,
  cancelAgentRunForLostResearchAccess,
  claimAgentLease,
  completeAgentStep,
  failAgentStep,
  findAgentRunById,
  finishAgentRun,
  hasAgentRunExecutionAccess,
  parseAgentState,
  readResearchExecution,
  recoverableAgentRunIds,
  releaseAgentLease,
  renewAgentLease,
  type AgentRunRow,
  type AgentRunTransaction,
  type AgentRunState,
  type AgentTerminationReason,
  type StoredToolSummary
} from "./agent-run-store.js";
import { prepareResearchNodeModelCall } from "./research-node-model.js";
import { getResearchNodeBudgetUsage, reserveResearchNodeCall, settleResearchNodeCall } from "./research-node-budget-store.js";

export const AGENT_DEFAULT_WALL_TIME_MS = 90_000;
export const AGENT_DEFAULT_LEASE_MS = 30_000;
export const AGENT_REPEAT_LIMIT = 2;
export const AGENT_NO_PROGRESS_LIMIT = 2;

export type AgentAction =
  | { type: "tool"; name: string; args: { query: string; subject?: string } }
  | { type: "finish" };

export interface AgentLoopLimits {
  wallTimeMs: number;
  repeatLimit: number;
  noProgressLimit: number;
}

export interface AgentHardStopInput {
  run: Pick<AgentRunRow, "currentStep" | "maxSteps" | "toolCallCount" | "maxToolCalls">;
  state: AgentRunState;
  action: AgentAction;
  actionHash: string;
  nowMs: number;
  limits: AgentLoopLimits;
}

type AgentHardStopReason = Exclude<AgentTerminationReason, "completed" | "cancelled" | "access_revoked">;

const activeExecutions = new Map<number, Promise<void>>();
// A node decision can arrive while the worker that entered waiting_for_user is
// still unwinding. Remember one follow-up kick so the approved node is not left
// pending until the periodic recovery scan.
const pendingExecutionKicks = new Set<number>();
const workerInstanceId = `agent-${process.pid}-${randomUUID().slice(0, 8)}`;

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, stableValue(nested)]));
  }
  return typeof value === "string" ? value.normalize("NFC").replace(/\s+/g, " ").trim() : value;
}

export function hashStructured(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex");
}

export function nextAgentAction(run: Pick<AgentRunRow, "goal" | "subject">, state: AgentRunState): AgentAction {
  const tool = state.plannedTools[state.nextToolIndex];
  return tool
    ? { type: "tool", name: tool, args: { query: run.goal, ...(run.subject ? { subject: run.subject } : {}) } }
    : { type: "finish" };
}

export function evaluateAgentHardStop(input: AgentHardStopInput): AgentHardStopReason | null {
  if (input.nowMs - input.state.startedAtMs >= input.limits.wallTimeMs) return "wall_time";
  if (input.run.currentStep >= input.run.maxSteps) return "max_steps";
  if (input.action.type === "tool" && input.run.toolCallCount >= input.run.maxToolCalls) return "max_tool_calls";
  const sameActionCount = input.state.actionHashes.filter((hash) => hash === input.actionHash).length;
  if (input.action.type === "tool" && sameActionCount >= input.limits.repeatLimit - 1) return "repeated_action";
  if (input.state.noProgressCount >= input.limits.noProgressLimit) return "no_progress";
  return null;
}

function summarizeToolResult(result: ToolResult | null): StoredToolSummary {
  const lines = (result?.lines ?? []).map((line) => line.replace(/[\u0000-\u001f]/g, " ").slice(0, 600)).slice(0, 8);
  const citations = (result?.citations ?? []).slice(0, 8).map((citation) => ({
    title: citation.title.slice(0, 255), ...(citation.url ? { url: citation.url.slice(0, 500) } : {})
  }));
  const informationHash = hashStructured({ lines, citations });
  return {
    tool: result?.tool ?? "unknown",
    label: result?.label ?? "平台数据源",
    lines,
    citations,
    informationHash
  };
}

export function advanceAgentState(state: AgentRunState, actionHash: string, summary: StoredToolSummary): AgentRunState {
  const hasNewInformation = summary.lines.length > 0 && !state.informationHashes.includes(summary.informationHash);
  return {
    ...state,
    nextToolIndex: state.nextToolIndex + 1,
    results: [...state.results, summary].slice(-4),
    actionHashes: [...state.actionHashes, actionHash].slice(-6),
    informationHashes: hasNewInformation
      ? [...state.informationHashes, summary.informationHash].slice(-6)
      : state.informationHashes,
    noProgressCount: hasNewInformation ? 0 : state.noProgressCount + 1
  };
}

export function composeAgentAnswer(goal: string, results: StoredToolSummary[]): string {
  const useful = results.filter((result) => result.lines.length > 0);
  if (!useful.length) {
    return `没有在平台只读数据源中找到与“${goal.slice(0, 120)}”直接相关的条目。本次 Agent 未编造结果，也没有执行任何写操作。`;
  }
  const blocks = useful.map((result) => `### ${result.label}\n${result.lines.map((line) => `- ${line}`).join("\n")}`);
  return `已完成平台只读数据源检索。\n\n${blocks.join("\n\n")}`.slice(0, 24_000);
}

export interface FrozenResearchSection {
  heading: string;
  content: string;
  sortOrder: number;
}

export interface FrozenResearchSource {
  title: string;
  doi: string | null;
  provider: string;
  contentHash: string;
}

function plainInline(value: string, maxLength: number): string {
  return value.replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

/**
 * P0 研究执行器的确定性落稿路径。它只使用运行建立时冻结的 revision 与 source snapshot，
 * 不从模型参数记忆补事实；先保留原章节，再追加一条可追溯的研究目的，避免 Agent 覆盖正文。
 */
export function composeFrozenResearchAnswer(
  goal: string,
  sections: FrozenResearchSection[],
  sources: FrozenResearchSource[]
): string {
  const orderedSections = [...sections].sort((left, right) => left.sortOrder - right.sortOrder);
  const target = orderedSections.find((section) => /引言|introduction/i.test(section.heading)) ?? orderedSections[0];
  const existing = target ? target.content.trim() : "";
  const objective = plainInline(goal, 500);
  const references = sources.slice(0, 3).map((source) => {
    const title = plainInline(source.title, 300) || "未命名来源";
    const doi = source.doi ? `，DOI ${plainInline(source.doi, 191)}` : "";
    return `《${title}》（${plainInline(source.provider, 80)}${doi}，快照 ${source.contentHash.slice(0, 12)}）`;
  });
  const evidence = references.length
    ? `本研究旨在围绕“${objective}”开展分析，并以${references.join("、")}的固定元数据快照作为可追溯来源记录。`
    : `本研究旨在围绕“${objective}”开展分析；当前运行没有绑定来源快照，涉及外部事实的结论仍须补充证据后才能采纳。`;
  return [existing, evidence].filter(Boolean).join("\n\n").slice(0, 24_000);
}

async function composeBoundResearchAnswer(runId: number, goal: string): Promise<string | null> {
  const frozen = await loadBoundResearchInput(runId);
  return frozen ? composeFrozenResearchAnswer(goal, frozen.sections, frozen.sources) : null;
}

async function loadBoundResearchInput(runId: number): Promise<{
  sections: FrozenResearchSection[];
  sources: FrozenResearchSource[];
  contextEvidence: ResearchContextEvidenceItem[];
} | null> {
  const [binding] = await db.select().from(agentRunResearchBindings)
    .where(eq(agentRunResearchBindings.runId, runId)).limit(1);
  if (!binding) return null;
  const [sections, sources, contextEvidence] = await Promise.all([
    db.select({
      heading: manuscriptSections.heading,
      content: manuscriptSections.content,
      sortOrder: manuscriptSections.sortOrder
    }).from(manuscriptSections).where(and(
      eq(manuscriptSections.projectId, binding.projectId),
      eq(manuscriptSections.manuscriptId, binding.manuscriptId),
      eq(manuscriptSections.revisionId, binding.inputRevisionId)
    )).orderBy(asc(manuscriptSections.sortOrder)),
    db.select({
      title: researchSources.title,
      doi: researchSources.doi,
      provider: sourceSnapshots.provider,
      contentHash: sourceSnapshots.contentHash
    }).from(agentRunResearchSources)
      .innerJoin(sourceSnapshots, and(
        eq(sourceSnapshots.projectId, agentRunResearchSources.projectId),
        eq(sourceSnapshots.id, agentRunResearchSources.sourceSnapshotId)
      ))
      .innerJoin(researchSources, and(
        eq(researchSources.projectId, sourceSnapshots.projectId),
        eq(researchSources.id, sourceSnapshots.sourceId)
      ))
      .where(eq(agentRunResearchSources.runId, runId)),
    binding.contextPacketId && binding.contextPacketHash
      ? loadReadyResearchContextEvidence({
          projectId: binding.projectId,
          packetId: binding.contextPacketId,
          packetHash: binding.contextPacketHash
        })
      : Promise.resolve([])
  ]);
  if (binding.contextPacketId && contextEvidence === null) return null;
  return { sections, sources, contextEvidence: contextEvidence ?? [] };
}

function safeNodeOutput(input: {
  node: ResearchPlanNode;
  goal: string;
  globalConstraints?: readonly string[];
  sections: FrozenResearchSection[];
  sources: FrozenResearchSource[];
  contextEvidence: ResearchContextEvidenceItem[];
  dependencyOutputs: string[];
}): string {
  const runtimeConstraints = input.node.instructions.split("\n\n")
    .filter((line) => line.startsWith(RESEARCH_PLAN_RUNTIME_CONSTRAINT_PREFIX))
    .map((line) => plainInline(line.slice(RESEARCH_PLAN_RUNTIME_CONSTRAINT_PREFIX.length), 500))
    .filter(Boolean);
  const constrained = (text: string) => {
    const globalConstraints = input.globalConstraints?.map((item) => plainInline(item, 500)).filter(Boolean) ?? [];
    if (!runtimeConstraints.length && !globalConstraints.length) return text.slice(0, 24_000);
    const appendix = [
      ...(globalConstraints.length ? [`## 本计划运行约束\n${globalConstraints.map((item) => `- ${item}`).join("\n")}`] : []),
      ...(runtimeConstraints.length ? [`## 本节点运行约束\n${runtimeConstraints.map((item) => `- ${item}`).join("\n")}`] : [])
    ].join("\n\n");
    return `${text.slice(0, Math.max(0, 23_998 - appendix.length))}\n\n${appendix}`.slice(0, 24_000);
  };
  const sourceLines = input.sources.slice(0, 12).map((source, index) => {
    const doi = source.doi ? `；DOI ${plainInline(source.doi, 191)}` : "";
    return `${index + 1}. 《${plainInline(source.title, 300) || "未命名来源"}》（${plainInline(source.provider, 80)}${doi}；快照 ${source.contentHash.slice(0, 12)}）`;
  });
  const contextEvidenceSynthesis = input.contextEvidence.slice(0, 12).map((item, index) => {
    const label = item.kind === "summary" ? `${item.level} 摘要` : "原文分片";
    return `${index + 1}. 《${plainInline(item.sourceTitle, 240)}》｜${label}｜${item.contentHash.slice(0, 12)}\n${item.content.trim().slice(0, 1_500)}`;
  });
  if (input.node.kind === "retrieve") {
    const packetLines = input.contextEvidence.slice(0, 24).map((item, index) => {
      const label = item.kind === "summary" ? `${item.level} 摘要` : "原文分片";
      return `### 证据 ${index + 1}｜${plainInline(item.sourceTitle, 300)}｜${label}｜${item.contentHash.slice(0, 12)}\n${item.content.trim().slice(0, 4_000)}`;
    });
    if (packetLines.length) {
      return constrained(`## 冻结上下文证据包\n${packetLines.join("\n\n")}\n\n以上内容只来自本次运行精确绑定且仍有效的上下文包。`);
    }
    return constrained(sourceLines.length
      ? `## 冻结证据清单\n${sourceLines.join("\n")}\n\n本次运行未绑定上下文包，仅使用不可变来源元数据快照。`
      : "## 冻结证据清单\n当前运行没有绑定来源快照；后续节点必须把外部事实标记为证据缺口。");
  }
  if (input.node.kind === "analyze" || input.node.kind === "outline") {
    const evidenceState = contextEvidenceSynthesis.length
      ? `已从精确上下文包选中 ${contextEvidenceSynthesis.length} 项可追溯证据。`
      : sourceLines.length ? `已冻结 ${sourceLines.length} 条可追溯来源。` : "尚无冻结来源，不能形成外部事实断言。";
    return constrained(`## 证据分析与结构\n研究目标：${plainInline(input.goal, 500)}\n\n${evidenceState}\n\n结构：现有正文基线 → 研究目的 → 证据范围与缺口。`);
  }
  if (input.node.kind === "draft") {
    const draft = composeFrozenResearchAnswer(input.goal, input.sections, input.sources);
    return constrained(contextEvidenceSynthesis.length
      ? `${draft}\n\n## 上下文证据综合\n${contextEvidenceSynthesis.join("\n\n")}`.slice(0, 24_000)
      : draft);
  }
  if (input.node.kind === "review") {
    const draft = input.dependencyOutputs.find((value) => value.trim())
      ?? composeFrozenResearchAnswer(input.goal, input.sections, input.sources);
    const note = contextEvidenceSynthesis.length
      ? "复核结果：上下文证据综合只来自本次精确绑定且仍有效的分片或分层摘要；未加入包外事实。"
      : sourceLines.length
      ? "复核结果：文中的来源名称、DOI 与快照摘要均来自本次冻结输入；未加入模型记忆中的新事实。"
      : "复核结果：当前缺少冻结来源，文本仅保留研究目的并明确证据缺口；未补写无法核验的事实。";
    return constrained(`${draft}\n\n${note}`);
  }
  return constrained(input.dependencyOutputs.find((value) => value.trim())
    ?? composeFrozenResearchAnswer(input.goal, input.sections, input.sources));
}

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

/**
 * Execute the materialized DAG against frozen inputs. Model configuration and
 * shared budgets come from the run snapshot; each dispatched call has a durable ledger row.
 */
async function executeMaterializedResearchPlan(
  runId: number,
  owner: string,
  leaseMs: number,
  beforeNode?: (nodeKey: string) => Promise<void>
): Promise<boolean> {
  type PlanNodeRow = typeof researchPlanNodeRuns.$inferSelect;
  const [binding] = await db.select().from(agentRunResearchBindings)
    .where(eq(agentRunResearchBindings.runId, runId)).limit(1);
  if (!binding?.planVersionId) return false;
  if (!await generatedPlanContentVisible(db, binding.projectId, binding.planVersionId)) {
    await cancelAgentRunForInvalidResearchContext(runId, "generated_plan");
    return true;
  }
  const initialRows = await db.select().from(researchPlanNodeRuns)
    .where(and(eq(researchPlanNodeRuns.runId, runId), eq(researchPlanNodeRuns.planVersionId, binding.planVersionId)))
    .orderBy(asc(researchPlanNodeRuns.ordinal));
  if (!initialRows.length) return false;
  const [version] = await db.select({ planJson: researchPlanVersions.planJson, contentHash: researchPlanVersions.contentHash })
    .from(researchPlanVersions).where(eq(researchPlanVersions.id, binding.planVersionId)).limit(1);
  let validated: ReturnType<typeof validateResearchPlan>;
  try {
    validated = validateResearchPlan(version?.planJson);
  } catch {
    await terminateRun(runId, owner, "internal_error", "invalid_plan_contract");
    return true;
  }
  const specByKey = new Map(validated.plan.nodes.map((node) => [node.key, node]));
  const runIdentity = await findAgentRunById(runId);
  if (!runIdentity) return true;
  const execution = readResearchExecution(runIdentity.state);

  // Every mutation follows project -> member -> run -> node. This is also the
  // order used by pause/cancel/revoke, so parallel branches cannot deadlock a control action.
  const lockExecutingRun = async (tx: AgentRunTransaction) => {
    const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
      .where(eq(researchProjects.id, binding.projectId)).for("update").limit(1);
    const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
      .where(and(eq(projectMembers.projectId, binding.projectId), eq(projectMembers.userId, runIdentity.userId)))
      .for("update").limit(1);
    if (project?.status !== "active" || (member?.role !== "owner" && member?.role !== "editor")) return null;
    const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, runId)).for("update").limit(1);
    if (run?.status !== "running" || run.leaseOwner !== owner
      || !run.leaseExpiresAt || run.leaseExpiresAt.getTime() <= Date.now()) return null;
    const [liveBinding] = await tx.select({ planVersionId: agentRunResearchBindings.planVersionId })
      .from(agentRunResearchBindings).where(eq(agentRunResearchBindings.runId, runId)).for("update").limit(1);
    if (liveBinding?.planVersionId !== binding.planVersionId
      || !await generatedPlanContentVisible(tx, binding.projectId, binding.planVersionId!)) return null;
    return run;
  };

  const frozen = await loadBoundResearchInput(runId);
  if (!frozen) {
    if (binding.contextPacketId && binding.contextPacketHash) await cancelAgentRunForInvalidResearchContext(runId);
    else await terminateRun(runId, owner, "internal_error", "missing_research_binding");
    return true;
  }
  const sourceSnapshotIds = (await db.select({ id: agentRunResearchSources.sourceSnapshotId })
    .from(agentRunResearchSources).where(eq(agentRunResearchSources.runId, runId))
    .orderBy(asc(agentRunResearchSources.sourceSnapshotId))).map((row) => row.id);
  const maxConcurrency = Math.max(1, Math.min(validated.plan.budget.maxConcurrency, 8));

  const executionInputHashFor = (node: PlanNodeRow, rows: readonly PlanNodeRow[]) => {
    const dependencies = specByKey.get(node.nodeKey)?.dependsOn ?? [];
    const dependencyRows = rows.filter((row) => dependencies.includes(row.nodeKey));
    return {
      dependencyRows,
      hash: hashStructured({
        executionBasisHash: node.executionBasisHash ?? hashStructured({ planContentHash: version?.contentHash, nodeSpecHash: node.nodeSpecHash }),
        dependencyOutputs: dependencyRows.map((row) => ({ key: row.nodeKey, hash: row.outputHash })),
        inputRevisionId: binding.inputRevisionId,
        contextPacketHash: binding.contextPacketHash,
        sourceSnapshotIds
      })
    };
  };

  const syncDagState = async (): Promise<PlanNodeRow[] | null> => db.transaction(async (tx) => {
    if (!await lockExecutingRun(tx)) return null;
    const nodes = await tx.select().from(researchPlanNodeRuns).where(and(
      eq(researchPlanNodeRuns.runId, runId), eq(researchPlanNodeRuns.planVersionId, binding.planVersionId!)
    )).orderBy(asc(researchPlanNodeRuns.ordinal)).for("update");
    const statusByKey = new Map(nodes.map((node) => [node.nodeKey, node.status]));
    for (const node of nodes) {
      if (node.status !== "pending" && node.status !== "ready") continue;
      const spec = specByKey.get(node.nodeKey);
      const dependencies = spec?.dependsOn ?? [];
      const dependencyFailed = dependencies?.some((key) => ["failed", "cancelled", "superseded"].includes(statusByKey.get(key) ?? ""));
      const retryExhausted = node.attempt >= node.maxAttempts;
      if (!spec || dependencyFailed || retryExhausted) {
        await tx.update(researchPlanNodeRuns).set({
          status: "failed", retryable: false,
          errorCategory: !spec ? "node_spec_missing" : retryExhausted ? "retry_exhausted" : "dependency_failed",
          errorSummary: !spec ? "节点规格不存在" : retryExhausted ? "节点重试次数已耗尽" : "上游节点未成功完成",
          completedAt: new Date(), version: sql`${researchPlanNodeRuns.version} + 1`
        }).where(eq(researchPlanNodeRuns.id, node.id));
        node.status = "failed";
      } else {
        const nextStatus = dependencies.every((key) => statusByKey.get(key) === "succeeded") ? "ready" : "pending";
        if (node.status !== nextStatus) {
          await tx.update(researchPlanNodeRuns).set({ status: nextStatus, version: sql`${researchPlanNodeRuns.version} + 1` })
            .where(eq(researchPlanNodeRuns.id, node.id));
          node.status = nextStatus;
        }
      }
      statusByKey.set(node.nodeKey, node.status);
    }
    return nodes;
  });

  const claimNode = async (node: PlanNodeRow, nodeExecutionInputHash: string, dependencyRows: readonly PlanNodeRow[]): Promise<number | null> => db.transaction(async (tx) => {
    if (!await lockExecutingRun(tx)) return null;
    const dependencies = specByKey.get(node.nodeKey)?.dependsOn ?? [];
    const liveDependencies = dependencies.length
      ? await tx.select({ nodeKey: researchPlanNodeRuns.nodeKey, status: researchPlanNodeRuns.status, outputHash: researchPlanNodeRuns.outputHash })
        .from(researchPlanNodeRuns).where(and(
          eq(researchPlanNodeRuns.runId, runId), eq(researchPlanNodeRuns.planVersionId, binding.planVersionId!),
          inArray(researchPlanNodeRuns.nodeKey, dependencies)
        )).for("update")
      : [];
    if (liveDependencies.length !== dependencies.length || liveDependencies.some((dependency) =>
      dependency.status !== "succeeded" || !dependency.outputHash
      || dependency.outputHash !== dependencyRows.find((row) => row.nodeKey === dependency.nodeKey)?.outputHash
    )) return null;
    const [liveNode] = await tx.select().from(researchPlanNodeRuns).where(and(
      eq(researchPlanNodeRuns.id, node.id), eq(researchPlanNodeRuns.runId, runId),
      eq(researchPlanNodeRuns.planVersionId, binding.planVersionId!)
    )).for("update").limit(1);
    if (liveNode?.status !== "ready" || liveNode.attempt >= liveNode.maxAttempts) return null;
    const claimedVersion = liveNode.version + 1;
    await tx.update(researchPlanNodeRuns).set({
      status: "running", attempt: sql`${researchPlanNodeRuns.attempt} + 1`, executionInputHash: nodeExecutionInputHash,
      startedAt: sql`coalesce(${researchPlanNodeRuns.startedAt}, ${new Date()})`, retryable: false,
      errorCategory: null, errorSummary: null, version: claimedVersion
    }).where(eq(researchPlanNodeRuns.id, liveNode.id));
    await tx.update(agentRuns).set({ phase: "nodes", version: sql`${agentRuns.version} + 1` }).where(eq(agentRuns.id, runId));
    await tx.insert(agentRunEvents).values({
      runId, eventType: "status", payload: { status: "running", phase: "nodes", nodeKey: node.nodeKey, stage: `并行执行计划节点：${specByKey.get(node.nodeKey)?.title ?? node.nodeKey}` }
    });
    return claimedVersion;
  });

  const completeNode = async (node: PlanNodeRow, claimedVersion: number, nodeExecutionInputHash: string, output: string, outputHash: string, elapsed: number,
    modelMetrics?: { inputTokens: number; outputTokens: number; costMicros: number; modelAlias: string; promptVersion: string }): Promise<boolean> => db.transaction(async (tx) => {
    if (!await lockExecutingRun(tx)) return false;
    const [liveNode] = await tx.select().from(researchPlanNodeRuns).where(eq(researchPlanNodeRuns.id, node.id)).for("update").limit(1);
    if (liveNode?.status !== "running" || liveNode.version !== claimedVersion || liveNode.executionInputHash !== nodeExecutionInputHash) return false;
    await tx.update(researchPlanNodeRuns).set({
      ...(modelMetrics ? {
        usedInputTokens: modelMetrics.inputTokens, usedOutputTokens: modelMetrics.outputTokens,
        usedCostMicros: modelMetrics.costMicros, modelAlias: modelMetrics.modelAlias, promptVersion: modelMetrics.promptVersion
      } : {}),
      status: "succeeded", activeWallTimeMs: sql`${researchPlanNodeRuns.activeWallTimeMs} + ${elapsed}`, outputKind: "text", outputContent: output, outputHash,
      completedAt: new Date(), checkpointVersion: sql`${researchPlanNodeRuns.checkpointVersion} + 1`,
      checkpoint: { executionInputHash: nodeExecutionInputHash, outputHash }, version: sql`${researchPlanNodeRuns.version} + 1`
    }).where(eq(researchPlanNodeRuns.id, node.id));
    const runResult = await tx.update(agentRuns).set({
      currentStep: sql`${agentRuns.currentStep} + 1`, leaseExpiresAt: new Date(Date.now() + leaseMs), version: sql`${agentRuns.version} + 1`
    }).where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "running"), eq(agentRuns.leaseOwner, owner)));
    if (affectedRows(runResult) !== 1) throw new Error("AGENT_LEASE_LOST");
    await tx.insert(agentRunEvents).values({
      runId, eventType: "status", payload: { status: "running", phase: "nodes", nodeKey: node.nodeKey, stage: `计划节点已完成：${specByKey.get(node.nodeKey)?.title ?? node.nodeKey}`, outputHash }
    });
    return true;
  });

  const failNode = async (node: PlanNodeRow, claimedVersion: number, nodeExecutionInputHash: string, elapsed: number,
    category = "deterministic_executor_error", summary = "计划节点执行失败"): Promise<boolean> => db.transaction(async (tx) => {
    if (!await lockExecutingRun(tx)) return false;
    const [liveNode] = await tx.select().from(researchPlanNodeRuns).where(eq(researchPlanNodeRuns.id, node.id)).for("update").limit(1);
    if (liveNode?.status !== "running" || liveNode.version !== claimedVersion || liveNode.executionInputHash !== nodeExecutionInputHash) return false;
    await tx.update(researchPlanNodeRuns).set({
      status: "failed", retryable: false, errorCategory: category, errorSummary: summary,
      activeWallTimeMs: sql`${researchPlanNodeRuns.activeWallTimeMs} + ${elapsed}`, completedAt: new Date(), version: sql`${researchPlanNodeRuns.version} + 1`
    }).where(eq(researchPlanNodeRuns.id, node.id));
    return true;
  });

  for (let guard = 0; guard < validated.plan.nodes.length * 3 + 3; guard += 1) {
    const run = await findAgentRunById(runId);
    if (run?.status !== "running" || run.leaseOwner !== owner) return true;
    if (!await generatedPlanContentVisible(db, binding.projectId, binding.planVersionId)) {
      await cancelAgentRunForInvalidResearchContext(runId, "generated_plan");
      return true;
    }
    if (!await hasAgentRunExecutionAccess(runId)) {
      await cancelAgentRunForLostResearchAccess(runId);
      return true;
    }
    if (binding.contextPacketId && binding.contextPacketHash && !await loadReadyResearchContextEvidence({
      projectId: binding.projectId, packetId: binding.contextPacketId, packetHash: binding.contextPacketHash
    })) {
      await cancelAgentRunForInvalidResearchContext(runId);
      return true;
    }
    const rows = await syncDagState();
    if (!rows) return true;
    if (rows.some((node) => ["failed", "cancelled", "superseded"].includes(node.status))) {
      await terminateRun(runId, owner, "internal_error", "dag_node_failed");
      return true;
    }
    if (rows.every((node) => node.status === "succeeded")) {
      const dependedOn = new Set(validated.plan.nodes.flatMap((node) => node.dependsOn));
      const terminalNodes = rows.filter((node) => !dependedOn.has(node.nodeKey) && node.outputContent?.trim());
      const answer = execution?.mode === "model"
        ? terminalNodes.map((node) => terminalNodes.length > 1
          ? `## ${specByKey.get(node.nodeKey)?.title ?? node.nodeKey}\n\n${node.outputContent}` : node.outputContent).join("\n\n")
        : [...rows].reverse().find((node) => node.outputContent?.trim())?.outputContent
          ?? composeFrozenResearchAnswer("研究任务", frozen.sections, frozen.sources);
      if (!answer?.trim() || Buffer.byteLength(answer, "utf8") > 60_000) {
        await terminateRun(runId, owner, "internal_error", "output_budget");
        return true;
      }
      await finishAgentRun({
        runId, owner, status: "completed", reason: "completed", answer,
        events: [
          { type: "replace", payload: { text: answer } },
          { type: "done", payload: { status: "completed", terminationReason: "completed" } }
        ]
      });
      return true;
    }
    const readyNodes = rows.filter((node) => node.status === "ready");
    const approvalCandidate = readyNodes.find((node) => specByKey.get(node.nodeKey)?.requiresUserApproval);
    const parallelCandidates = readyNodes.filter((node) => !specByKey.get(node.nodeKey)?.requiresUserApproval).slice(0, maxConcurrency);
    let runnableCandidates = parallelCandidates;
    if (!runnableCandidates.length && approvalCandidate) {
      const spec = specByKey.get(approvalCandidate.nodeKey);
      if (!spec) {
        await terminateRun(runId, owner, "internal_error", "node_spec_missing");
        return true;
      }
      const { hash: executionInputHash } = executionInputHashFor(approvalCandidate, rows);
      const checkpoint = approvalCandidate.checkpoint && typeof approvalCandidate.checkpoint === "object"
        ? approvalCandidate.checkpoint as { approval?: { commandId?: unknown; approvalHash?: unknown; nodeSpecHash?: unknown } }
        : null;
      const commandId = typeof checkpoint?.approval?.commandId === "string" ? checkpoint.approval.commandId : "";
      const fingerprintMatches = checkpoint?.approval?.approvalHash === executionInputHash
        && checkpoint.approval.nodeSpecHash === approvalCandidate.nodeSpecHash;
      const [approved] = commandId && fingerprintMatches ? await db.select({ id: agentRunCommands.id }).from(agentRunCommands).where(and(
        eq(agentRunCommands.publicId, commandId), eq(agentRunCommands.runId, runId), eq(agentRunCommands.nodeRunId, approvalCandidate.id),
        eq(agentRunCommands.commandType, "approve_node"), eq(agentRunCommands.status, "applied")
      )).limit(1) : [];
      if (!approved) {
        await db.transaction(async (tx) => {
          const liveRun = await lockExecutingRun(tx);
          if (!liveRun) return;
          const [liveNode] = await tx.select({ status: researchPlanNodeRuns.status }).from(researchPlanNodeRuns)
            .where(eq(researchPlanNodeRuns.id, approvalCandidate.id)).for("update").limit(1);
          if (liveNode?.status !== "ready") return;
          await tx.update(researchPlanNodeRuns).set({
            status: "waiting_for_user", waitingReason: "node_approval",
            waitingPayload: { nodeKey: spec.key, title: spec.title, instruction: spec.instructions.slice(0, 500) },
            executionInputHash, version: sql`${researchPlanNodeRuns.version} + 1`
          }).where(and(eq(researchPlanNodeRuns.id, approvalCandidate.id), eq(researchPlanNodeRuns.status, "ready")));
          await tx.update(agentRuns).set({ status: "waiting_for_user", phase: "approval", leaseOwner: null, leaseExpiresAt: null, version: sql`${agentRuns.version} + 1` })
            .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "running"), eq(agentRuns.leaseOwner, owner)));
          await tx.insert(agentRunEvents).values({
            runId, eventType: "status", payload: { status: "waiting_for_user", phase: "approval", stage: `等待确认节点：${spec.title}`, at: new Date().toISOString() }
          });
        });
        return true;
      }
      // An already applied approval is a durable checkpoint. Continue through
      // the normal claim/execute path so approval cannot leave the DAG stuck.
      runnableCandidates = [approvalCandidate];
    }
    if (!runnableCandidates.length) {
      await terminateRun(runId, owner, "internal_error", "dag_deadlock");
      return true;
    }

    let branchFailed = false;
    let branchErrorCategory = "deterministic_executor_error";
    const executeNode = async (node: PlanNodeRow): Promise<void> => {
      const nodeSpec = specByKey.get(node.nodeKey);
      if (!nodeSpec) return;
      const { dependencyRows, hash: nodeExecutionInputHash } = executionInputHashFor(node, rows);
      const claimedVersion = await claimNode(node, nodeExecutionInputHash, dependencyRows);
      if (claimedVersion === null) return;
      const startedAt = Date.now();
      let modelStep: { stepId: number; requestHash: string } | undefined;
      let modelMetrics: { inputTokens: number; outputTokens: number; costMicros: number; modelAlias: string; promptVersion: string } | undefined;
      try {
        if (beforeNode) await withLeaseHeartbeat(runId, owner, leaseMs, () => beforeNode(nodeSpec.key));
        if (!await hasAgentRunExecutionAccess(runId)) {
          await cancelAgentRunForLostResearchAccess(runId);
          return;
        }
        if (binding.contextPacketId && binding.contextPacketHash && !await loadReadyResearchContextEvidence({
          projectId: binding.projectId, packetId: binding.contextPacketId, packetHash: binding.contextPacketHash
        })) {
          await cancelAgentRunForInvalidResearchContext(runId);
          return;
        }
        let output: string;
        const modelNode = execution?.mode === "model" && ["analyze", "outline", "draft", "review"].includes(nodeSpec.kind);
        if (modelNode && execution) {
          const usage = await getResearchNodeBudgetUsage(runId);
          const nodeUsage = usage.byNode[node.nodeKey];
          const remainingTokens = Math.min(
            execution.limits.maxTokens - usage.inputTokens - usage.outputTokens,
            node.maxTokens - (nodeUsage?.inputTokens ?? 0) - (nodeUsage?.outputTokens ?? 0)
          );
          const timeoutMs = Math.min(execution.config.timeoutMs,
            execution.limits.maxWallTimeMs - usage.activeWallTimeMs,
            node.maxWallTimeMs - (nodeUsage?.activeWallTimeMs ?? 0));
          if (timeoutMs <= 0) throw new Error("RESEARCH_NODE_WALL_TIME");
          const prepared = prepareResearchNodeModelCall({
            config: execution.config, userId: runIdentity.userId, objective: validated.plan.objective,
            constraints: validated.plan.constraints, node: nodeSpec,
            sections: frozen.sections, sources: frozen.sources, contextEvidence: frozen.contextEvidence,
            dependencyOutputs: dependencyRows.map((dependency) => dependency.outputContent ?? ""), remainingTokens
          });
          const reserved = await reserveResearchNodeCall({
            projectId: binding.projectId, runId, planVersionId: binding.planVersionId!, nodeRunId: node.id,
            nodeVersion: claimedVersion, executionInputHash: nodeExecutionInputHash, owner,
            modelAlias: prepared.modelAlias, promptVersion: prepared.promptVersion, requestHash: prepared.requestHash,
            reserved: prepared.reserved, limits: execution.limits, nodeMaxTokens: node.maxTokens, timeoutMs
          });
          modelStep = { stepId: reserved.stepId, requestHash: prepared.requestHash };
          const result = await withResearchModelControl({
            runId, owner, leaseMs, timeoutMs, nodeId: node.id, nodeVersion: claimedVersion,
            planVersionId: binding.planVersionId!, projectId: binding.projectId,
            context: binding.contextPacketId && binding.contextPacketHash ? {
              projectId: binding.projectId, packetId: binding.contextPacketId, packetHash: binding.contextPacketHash
            } : undefined
          }, (signal) => prepared.execute(signal));
          await settleResearchNodeCall({ ...modelStep, runId, usage: result.usage });
          modelStep = undefined;
          const settledUsage = await getResearchNodeBudgetUsage(runId, node.nodeKey);
          modelMetrics = { inputTokens: settledUsage.inputTokens, outputTokens: settledUsage.outputTokens,
            costMicros: settledUsage.costMicros, modelAlias: prepared.modelAlias, promptVersion: prepared.promptVersion };
          output = result.text;
        } else {
          output = safeNodeOutput({
            node: nodeSpec, goal: (await findAgentRunById(runId))?.goal ?? validated.plan.objective,
            globalConstraints: validated.plan.executionBasisVersion === 2 ? validated.plan.constraints : undefined,
            sections: frozen.sections, sources: frozen.sources, contextEvidence: frozen.contextEvidence,
            dependencyOutputs: dependencyRows.map((dependency) => dependency.outputContent ?? "")
          }).slice(0, 24_000);
        }
        const outputHash = hashStructured(output);
        await completeNode(node, claimedVersion, nodeExecutionInputHash, output, outputHash, Date.now() - startedAt, modelMetrics);
      } catch (error) {
        const failure = researchNodeFailure(error);
        if (modelStep) await settleResearchNodeCall({ ...modelStep, runId, errorCategory: failure.category });
        if ((error as Error).message === "AGENT_LEASE_LOST") return;
        if (await failNode(node, claimedVersion, nodeExecutionInputHash, Date.now() - startedAt, failure.category, failure.message)) {
          branchFailed = true;
          branchErrorCategory = failure.category;
        }
      }
    };
    const results = await Promise.allSettled(runnableCandidates.map((node) => executeNode(node)));
    // Drain the whole batch before releasing its lease or finishing the run.
    if (branchFailed || results.some((result) => result.status === "rejected")) {
      const current = await findAgentRunById(runId);
      if (current?.status === "running" && current.leaseOwner === owner) {
        await terminateRun(runId, owner, "internal_error", branchErrorCategory);
      }
      return true;
    }
  }
  await terminateRun(runId, owner, "internal_error", "dag_guard_exhausted");
  return true;
}

function researchNodeFailure(error: unknown): { category: string; message: string } {
  const category = error && typeof error === "object" && "category" in error ? String(error.category) : "";
  if (category === "budget_exceeded" || category === "input_budget" || category === "token_budget") {
    return { category: "budget_exceeded", message: "任务或节点的剩余额度不足，已在模型调用前停止。重试不会清空历史用量。" };
  }
  if (category === "dispatch_unknown") {
    return { category, message: "上次调用的结果尚未确认，已保留预留额度并停止自动重发。" };
  }
  if (category === "configuration") return { category, message: "模型服务或计价配置不完整，未能执行此节点。" };
  if (category === "output_budget") return { category, message: "节点输出超过保存限制，未截断或发布不完整正文。" };
  if (error instanceof Error && error.message === "RESEARCH_NODE_WALL_TIME") {
    return { category: "wall_time", message: "节点已达到执行时间预算，调用已停止。" };
  }
  if (category === "lease_lost" || category === "conflict") return { category, message: "任务状态已变化，本次结果未写入。" };
  return { category: "node_execution_error", message: "计划节点执行失败，请检查服务状态后重试。" };
}

async function withResearchModelControl<T>(input: {
  runId: number; owner: string; leaseMs: number; timeoutMs: number;
  nodeId: number; nodeVersion: number; planVersionId: number;
  projectId: number;
  context?: { projectId: number; packetId: number; packetHash: string };
}, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const assertLive = async () => {
    const run = await findAgentRunById(input.runId);
    if (!run || run.status !== "running" || run.leaseOwner !== input.owner
      || !run.leaseExpiresAt || run.leaseExpiresAt.getTime() <= Date.now()) throw new Error("AGENT_LEASE_LOST");
    const [node] = await db.select({ version: researchPlanNodeRuns.version, status: researchPlanNodeRuns.status })
      .from(researchPlanNodeRuns).where(and(eq(researchPlanNodeRuns.id, input.nodeId),
        eq(researchPlanNodeRuns.planVersionId, input.planVersionId))).limit(1);
    if (node?.status !== "running" || node.version !== input.nodeVersion) throw new Error("AGENT_LEASE_LOST");
    if (!await generatedPlanContentVisible(db, input.projectId, input.planVersionId)) {
      await cancelAgentRunForInvalidResearchContext(input.runId, "generated_plan");
      throw new Error("AGENT_LEASE_LOST");
    }
    if (!await hasAgentRunExecutionAccess(input.runId)) {
      await cancelAgentRunForLostResearchAccess(input.runId);
      throw new Error("AGENT_LEASE_LOST");
    }
    if (input.context && !await loadReadyResearchContextEvidence(input.context)) {
      await cancelAgentRunForInvalidResearchContext(input.runId);
      throw new Error("AGENT_LEASE_LOST");
    }
  };
  await assertLive();
  let checking = false;
  const interval = setInterval(() => {
    if (checking || controller.signal.aborted) return;
    checking = true;
    void assertLive().catch(() => controller.abort(new Error("AGENT_LEASE_LOST"))).finally(() => { checking = false; });
  }, 500);
  const deadline = setTimeout(() => controller.abort(new Error("RESEARCH_NODE_WALL_TIME")), input.timeoutMs);
  interval.unref();
  deadline.unref();
  let rejectAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", rejectAbort, { once: true });
  });
  try {
    return await withLeaseHeartbeat(input.runId, input.owner, input.leaseMs,
      () => Promise.race([task(controller.signal), aborted]));
  } finally {
    clearInterval(interval);
    clearTimeout(deadline);
    controller.signal.removeEventListener("abort", rejectAbort);
  }
}

function hardStopAnswer(reason: AgentTerminationReason): string {
  const labels: Record<AgentTerminationReason, string> = {
    completed: "任务已完成。",
    cancelled: "任务已取消。",
    access_revoked: "项目执行权限已撤销，任务已取消。",
    max_steps: "任务达到最大步骤数，已安全停止。",
    max_tool_calls: "任务达到最大工具调用次数，已安全停止。",
    wall_time: "任务达到最长执行时间，已安全停止。",
    repeated_action: "检测到重复动作，已阻止 Agent 继续循环。",
    no_progress: "连续步骤没有产生新信息，已安全停止。",
    tool_error: "只读工具执行失败，任务已停止。",
    internal_error: "Agent 执行异常，任务已安全停止。"
  };
  return labels[reason];
}

async function withLeaseHeartbeat<T>(runId: number, owner: string, leaseMs: number, task: () => Promise<T>): Promise<T> {
  let leaseLost = false;
  let renewing = false;
  const intervalMs = Math.max(1_000, Math.floor(leaseMs / 3));
  const timer = setInterval(() => {
    if (renewing || leaseLost) return;
    renewing = true;
    void renewAgentLease(runId, owner, leaseMs)
      .then((renewed) => { if (!renewed) leaseLost = true; })
      .catch(() => { leaseLost = true; })
      .finally(() => { renewing = false; });
  }, intervalMs);
  timer.unref();
  try {
    const result = await task();
    if (leaseLost) throw new Error("AGENT_LEASE_LOST");
    return result;
  } finally {
    clearInterval(timer);
  }
}

async function terminateRun(runId: number, owner: string, reason: AgentHardStopReason, errorCategory?: string) {
  const answer = hardStopAnswer(reason);
  await finishAgentRun({
    runId, owner, status: "failed", reason, answer, errorCategory: errorCategory ?? reason,
    events: [
      { type: "error", payload: { message: answer, terminationReason: reason } },
      { type: "done", payload: { status: "failed", terminationReason: reason } }
    ]
  });
}

export interface ExecuteAgentRunOptions {
  owner?: string;
  leaseMs?: number;
  limits?: Partial<AgentLoopLimits>;
  executeTool?: (name: string, query: string, subject?: string) => Promise<ToolResult | null>;
  /** 隔离测试的故障注入点；生产不配置。用于证明节点执行中撤权/崩溃不会回写。 */
  beforePlanNode?: (nodeKey: string) => Promise<void>;
}

/**
 * 从数据库检查点执行到终态。每个工具动作结束后才推进 currentStep；进程若在动作中崩溃，
 * 租约过期后新实例会为同一 ordinal 建立新 attempt，而不会把半步当成已完成。
 */
export async function executeAgentRun(runId: number, options: ExecuteAgentRunOptions = {}): Promise<void> {
  const owner = options.owner ?? `${workerInstanceId}-${randomUUID().slice(0, 8)}`;
  const leaseMs = options.leaseMs ?? (Number(process.env.AGENT_LEASE_MS) || AGENT_DEFAULT_LEASE_MS);
  const limits: AgentLoopLimits = {
    wallTimeMs: options.limits?.wallTimeMs ?? (Number(process.env.AGENT_WALL_TIME_MS) || AGENT_DEFAULT_WALL_TIME_MS),
    repeatLimit: options.limits?.repeatLimit ?? AGENT_REPEAT_LIMIT,
    noProgressLimit: options.limits?.noProgressLimit ?? AGENT_NO_PROGRESS_LIMIT
  };
  const executeTool = options.executeTool ?? runReadOnlyAgentTool;
  if (!await hasAgentRunExecutionAccess(runId)) {
    await cancelAgentRunForLostResearchAccess(runId);
    return;
  }
  if (!await claimAgentLease(runId, owner, leaseMs)) return;
  if (!await hasAgentRunExecutionAccess(runId)) {
    await cancelAgentRunForLostResearchAccess(runId);
    return;
  }
  await appendAgentEvent(runId, "status", { status: "running", phase: "planning", stage: "Agent 已开始执行" });

  try {
    if (await executeMaterializedResearchPlan(runId, owner, leaseMs, options.beforePlanNode)) return;
    for (;;) {
      const run = await findAgentRunById(runId);
      if (!run || run.status === "cancelled" || run.status === "completed" || run.status === "failed") return;
      if (run.leaseOwner !== owner) return;
      if (!await hasAgentRunExecutionAccess(run.id)) {
        await cancelAgentRunForLostResearchAccess(run.id);
        return;
      }
      const state = parseAgentState(run.state);
      const action = nextAgentAction(run, state);
      const actionHash = hashStructured(action);
      const hardStop = evaluateAgentHardStop({ run, state, action, actionHash, nowMs: Date.now(), limits });
      if (hardStop) {
        await terminateRun(run.id, owner, hardStop);
        return;
      }

      if (action.type === "finish") {
        const startedAt = Date.now();
        const step = await beginAgentStep({
          run, owner, kind: "finish", actionName: "finish", actionHash, args: { resultCount: state.results.length }
        });
        if (!await hasAgentRunExecutionAccess(run.id)) {
          await cancelAgentRunForLostResearchAccess(run.id);
          return;
        }
        const answer = await composeBoundResearchAnswer(run.id, run.goal)
          ?? composeAgentAnswer(run.goal, state.results);
        if (!await hasAgentRunExecutionAccess(run.id)) {
          await cancelAgentRunForLostResearchAccess(run.id);
          return;
        }
        try {
          await completeAgentStep({
            runId: run.id, stepId: step.id, owner, state, phase: "finalizing",
            result: { answerChars: answer.length, sourceCount: state.results.length },
            latencyMs: Date.now() - startedAt, leaseMs
          });
        } catch (error) {
          if ((error as Error).message === "AGENT_LEASE_LOST") return;
          throw error;
        }
        const finished = await finishAgentRun({
          runId: run.id, owner, status: "completed", reason: "completed", answer,
          events: [
            { type: "replace", payload: { text: answer } },
            { type: "done", payload: { status: "completed", terminationReason: "completed" } }
          ]
        });
        if (!finished) return;
        return;
      }

      const startedAt = Date.now();
      const step = await beginAgentStep({
        run, owner, kind: "tool", actionName: action.name, actionHash,
        args: { query: action.args.query.slice(0, 500), ...(action.args.subject ? { subject: action.args.subject } : {}) }
      });
      await appendAgentEvent(run.id, "status", {
        status: "running", phase: "tool", step: run.currentStep + 1, stage: `正在执行只读工具：${action.name}`
      });
      try {
        const raw = await withLeaseHeartbeat(run.id, owner, leaseMs, () => executeTool(action.name, action.args.query, action.args.subject));
        if (!await hasAgentRunExecutionAccess(run.id)) {
          await cancelAgentRunForLostResearchAccess(run.id);
          return;
        }
        const summary = summarizeToolResult(raw);
        const nextState = advanceAgentState(state, actionHash, summary);
        await completeAgentStep({
          runId: run.id, stepId: step.id, owner, state: nextState, phase: "planning", toolCallIncrement: 1,
          result: { tool: summary.tool, label: summary.label, lines: summary.lines, citations: summary.citations },
          newInfoHash: summary.informationHash, latencyMs: Date.now() - startedAt, leaseMs
        });
        await appendAgentEvent(run.id, "status", {
          status: "running", phase: "planning", step: run.currentStep + 1,
          stage: summary.lines.length ? `只读工具 ${action.name} 已返回 ${summary.lines.length} 条结果` : `只读工具 ${action.name} 未返回结果`
        });
        if (nextState.noProgressCount >= limits.noProgressLimit) {
          await terminateRun(run.id, owner, "no_progress");
          return;
        }
      } catch (error) {
        if ((error as Error).message === "AGENT_LEASE_LOST") return;
        await failAgentStep(step.id, "tool_error", Date.now() - startedAt);
        await terminateRun(run.id, owner, "tool_error", "tool_error");
        return;
      }
    }
  } catch {
    await terminateRun(runId, owner, "internal_error", "internal_error").catch(() => undefined);
  } finally {
    await releaseAgentLease(runId, owner).catch(() => undefined);
  }
}

export function kickAgentRun(runId: number): Promise<void> {
  const existing = activeExecutions.get(runId);
  if (existing) {
    pendingExecutionKicks.add(runId);
    return existing;
  }
  const execution = executeAgentRun(runId)
    .catch(() => undefined)
    .finally(() => {
      activeExecutions.delete(runId);
      if (pendingExecutionKicks.delete(runId)) void kickAgentRun(runId);
    });
  activeExecutions.set(runId, execution);
  return execution;
}

export function parseAgentRecoveryMaxConcurrency(value: string | undefined, fallback = 4): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function selectRecoverableAgentRunIds(
  recoverableIds: readonly number[],
  activeIds: ReadonlySet<number>,
  maxConcurrency: number
): number[] {
  const availableSlots = Math.max(0, maxConcurrency - activeIds.size);
  if (availableSlots === 0) return [];
  const selected: number[] = [];
  const seen = new Set<number>();
  for (const id of recoverableIds) {
    if (selected.length >= availableSlots) break;
    if (activeIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    selected.push(id);
  }
  return selected;
}

export async function recoverAgentRuns(): Promise<number> {
  const ids = await recoverableAgentRunIds();
  // Recovery scans may see thousands of pending runs after an outage. Starting
  // every run at once creates an unbounded burst of DB/model/tool work and
  // defeats the lease based backpressure. Keep a small process-local window;
  // the next scan will pick up the remaining recoverable runs.
  const maxConcurrency = parseAgentRecoveryMaxConcurrency(process.env.AGENT_RECOVERY_MAX_CONCURRENCY);
  const selected = selectRecoverableAgentRunIds(ids, new Set(activeExecutions.keys()), maxConcurrency);
  for (const id of selected) void kickAgentRun(id);
  return selected.length;
}

export function startAgentRecoveryWorker(intervalMs = Number(process.env.AGENT_RECOVERY_INTERVAL_MS) || 15_000): () => void {
  void recoverAgentRuns().catch(() => undefined);
  const timer = setInterval(() => { void recoverAgentRuns().catch(() => undefined); }, Math.max(1_000, intervalMs));
  timer.unref();
  return () => clearInterval(timer);
}
