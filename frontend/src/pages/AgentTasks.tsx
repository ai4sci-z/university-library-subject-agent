import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import { Link } from "react-router";
import { api } from "@/lib/api";
import { isResearchPlanContentUnavailable } from "@/lib/research-plan-errors";
import { subjects } from "@/lib/constants";
import { useAuth } from "@/hooks/useAuth";
import { ResearchContextPacketPanel, type ReadyResearchContextPacket } from "@/components/research/ResearchContextPacketPanel";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ResearchModelCallsPanel } from "@/components/research/ResearchModelCallsPanel";
import { ResearchReplanGenerationPanel, type ReplanGenerationEligibility, type ReplanGenerationState } from "@/components/research/ResearchReplanGenerationPanel";
import { ResearchPlanApprovalPolicy, type ApprovalPolicyNode, type ApprovalPolicyState } from "@/components/research/ResearchPlanApprovalPolicy";
import "./agent-run-constraint.css";

type RunStatus = "pending" | "running" | "waiting" | "waiting_for_user" | "paused" | "completed" | "partial" | "failed" | "cancelled";
type PlanNodeRun = {
  id: string;
  key: string;
  title: string;
  kind: string;
  status: "pending" | "ready" | "running" | "waiting_for_user" | "succeeded" | "failed" | "cancelled" | "superseded";
  ordinal: number;
  dependencyKeys: string[];
  attempt: number;
  maxAttempts: number;
  maxTokens: number;
  usedInputTokens: number;
  usedOutputTokens: number;
  usedCostMicros?: number;
  maxWallTimeMs: number;
  activeWallTimeMs: number;
  outputHash: string | null;
  reused?: boolean;
  version: number;
  waitingReason: string | null;
  approvalContext: {
    upstreamTitle: string;
    upstreamOutputHash: string | null;
    approvalHash: string;
    preview: string;
    nodeTitle?: string;
    nodeKind?: string;
    instruction?: string;
    inputs?: Array<{ nodeKey: string; title: string; outputHash: string; preview: string; truncated: boolean }>;
    frozenInput?: { revisionId: number; sourceSnapshotCount: number };
  } | null;
  errorCategory: string | null;
  errorSummary: string | null;
};
type AgentRun = {
  id: string;
  sessionId: string;
  status: RunStatus;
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
  createdAt: string | Date;
  updatedAt: string | Date;
  startedAt: string | Date | null;
  completedAt: string | Date | null;
  replanGeneration?: ReplanGenerationEligibility;
  researchBudget?: {
    mode: "deterministic" | "model";
    inputTokens: number; outputTokens: number; costMicros: number; unknownCalls: number;
    maxTokens: number; maxCostMicros: number;
  } | null;
  researchContext: {
    projectId: number;
    manuscriptId: number;
    inputRevisionId: number;
    outputProposalId: number | null;
    planId: number | null;
    planVersionId: number | null;
    planVersionPublicId?: string | null;
    planContentHash?: string | null;
    sourceSnapshotIds: number[];
    contextPacketBound: boolean;
    contextPacketHash: string | null;
  } | null;
  planNodes: PlanNodeRun[];
};
type AgentEvent = { id: number; type: string; payload: unknown; createdAt: string | Date };
type ProjectOption = { id: number; title: string; role: string };
type ManuscriptOption = { id: number; title: string; version: number; currentRevisionId: number | null };
type FrozenSection = { sectionKey: string; heading: string; level: number; content: string };
type ResearchPlanNode = ApprovalPolicyNode;
type ResearchPlanView = {
  execution?: { available: boolean; mode: "deterministic" | "model"; modelAlias: string | null; confirmationHash: string | null };
  id: string;
  projectId: number;
  manuscriptId: number;
  inputRevisionId: number;
  title: string;
  objective: string;
  constraints: string[];
  status: "active" | "archived";
  version: number;
  currentVersion: {
    id: string;
    versionNo: number;
    status: "draft" | "approved" | "rejected" | "superseded" | "revoked";
    contentHash: string;
    plan: { nodes: ResearchPlanNode[]; sourceRequirements: string[]; constraints: string[] };
    topologicalOrder: string[];
    plannerSource: "deterministic" | "model" | "deterministic_fallback";
    decidedAt: string | Date | null;
  };
};
type AgentControlAction = {
  kind: "pause" | "resume" | "cancel" | "retry_node";
  runId: string;
  runVersion: number;
  nodeId?: string;
  nodeVersion?: number;
  nodeTitle?: string;
};
type AgentReplanNode = {
  nodeId: string | null;
  nodeKey: string;
  title: string;
  action: "reuse" | "rerun";
  direct: boolean;
};
type AgentReplan = {
  id: string;
  scope?: "node" | "plan";
  operation?: "append" | "replace";
  replaces?: null | { replanId: string; constraintHash: string; constraint: string };
  replaceable?: boolean;
  replacementBasePlanVersion?: null | { id: string; hash: string };
  targetNodeKey?: string | null;
  constraint?: string;
  status: "proposed" | "approved" | "rejected";
  version: number;
  constraintHash: string;
  previewHash: string;
  basePlanVersion: { id: string; hash: string };
  candidatePlanVersion: { id: string; hash: string };
  contextPacketInherited: boolean;
  nodes: AgentReplanNode[];
  createdAt: string | Date;
  decidedAt: string | Date | null;
};
type AgentReplanDecision = { runId: string; runVersion: number; replan: AgentReplan; decision: "approve" | "reject" };

function replacementIdentity(replan: AgentReplan) {
  return JSON.stringify([replan.id, replan.constraintHash,
    replan.replacementBasePlanVersion?.id, replan.replacementBasePlanVersion?.hash]);
}

const statusText: Record<RunStatus, string> = {
  pending: "排队中", running: "执行中", waiting: "等待恢复", waiting_for_user: "等待你确认", paused: "已暂停",
  completed: "已完成", partial: "部分完成", failed: "未完成", cancelled: "已取消"
};
const terminal = new Set<RunStatus>(["completed", "partial", "failed", "cancelled"]);
const nodeStatusText: Record<PlanNodeRun["status"], string> = {
  pending: "等待依赖", ready: "可执行", running: "执行中", waiting_for_user: "等待确认",
  succeeded: "已完成", failed: "失败", cancelled: "已取消", superseded: "已替代"
};
const pauseable = new Set<RunStatus>(["pending", "running", "waiting", "waiting_for_user"]);
const retryableRun = new Set<RunStatus>(["paused", "failed", "cancelled"]);
const nonRetryableRevocationErrors = new Set(["access_revoked", "authorization_revoked", "research_context_invalidated"]);

function requestKey() {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (value) => {
    const random = Math.floor(Math.random() * 16);
    return (value === "x" ? random : (random & 0x3) | 0x8).toString(16);
  });
}

function timeText(value: string | Date | null) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { hour12: false });
}

function eventSummary(event: AgentEvent) {
  const labels: Record<string, string> = {
    status: "执行状态", delta: "增量结果", replace: "结果已确认", done: "任务结束", error: "任务停止"
  };
  let detail = "";
  if (typeof event.payload === "string") detail = event.payload;
  else if (event.payload && typeof event.payload === "object") {
    const value = event.payload as Record<string, unknown>;
    detail = [value.stage, value.message, value.summary, value.tool, value.reason, value.terminationReason]
      .find((item): item is string => typeof item === "string") ?? "";
  }
  return `${labels[event.type] ?? event.type}${detail ? `：${detail}` : ""}`;
}

function approvalInputs(node: PlanNodeRun) {
  const context = node.approvalContext;
  if (!context) return [];
  return context.inputs ?? (context.upstreamTitle ? [{
    nodeKey: node.dependencyKeys.at(-1) ?? "upstream", title: context.upstreamTitle,
    outputHash: context.upstreamOutputHash, preview: context.preview, truncated: false
  }] : []);
}

export function AgentTasks() {
  const { user } = useAuth();
  const [goal, setGoal] = useState("");
  const [subject, setSubject] = useState("");
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [pollRevision, setPollRevision] = useState(0);
  const [current, setCurrent] = useState<AgentRun | null>(null);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [starting, setStarting] = useState(false);
  const [controlBusy, setControlBusy] = useState(false);
  const [pendingControl, setPendingControl] = useState<AgentControlAction | null>(null);
  const [controlReason, setControlReason] = useState("");
  const [decidingNodeId, setDecidingNodeId] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const [pendingNodeReject, setPendingNodeReject] = useState<PlanNodeRun | null>(null);
  const [error, setError] = useState("");
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [projectId, setProjectId] = useState(0);
  const [manuscripts, setManuscripts] = useState<ManuscriptOption[]>([]);
  const [manuscriptId, setManuscriptId] = useState(0);
  const [manuscriptVersion, setManuscriptVersion] = useState(0);
  const [inputRevisionId, setInputRevisionId] = useState(0);
  const [frozenSections, setFrozenSections] = useState<FrozenSection[]>([]);
  const [targetSectionKey, setTargetSectionKey] = useState("");
  const [savingProposal, setSavingProposal] = useState(false);
  const [proposalNotice, setProposalNotice] = useState("");
  const [plan, setPlan] = useState<ResearchPlanView | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [approvalPolicyState, setApprovalPolicyState] = useState<ApprovalPolicyState | null>(null);
  const [revisionSummary, setRevisionSummary] = useState("");
  const [contextPacket, setContextPacket] = useState<ReadyResearchContextPacket | null>(null);
  const [executionConfirmed, setExecutionConfirmed] = useState(false);
  const [replans, setReplans] = useState<AgentReplan[]>([]);
  const [replanScope, setReplanScope] = useState<"node" | "plan">("node");
  const [replanOperation, setReplanOperation] = useState<"append" | "replace">("append");
  const [replanReplacementTarget, setReplanReplacementTarget] = useState("");
  const [replanReplacementConstraint, setReplanReplacementConstraint] = useState("");
  const [replanNodeId, setReplanNodeId] = useState("");
  const [replanConstraint, setReplanConstraint] = useState("");
  const [replanBusy, setReplanBusy] = useState(false);
  const [replanLoading, setReplanLoading] = useState(false);
  const [replanError, setReplanError] = useState("");
  const [pendingReplanDecision, setPendingReplanDecision] = useState<AgentReplanDecision | null>(null);
  const [replanDecisionReason, setReplanDecisionReason] = useState("");
  const [generationState, setGenerationState] = useState<ReplanGenerationState | null>(null);
  const [generationRevision, setGenerationRevision] = useState(0);
  const cursorRef = useRef(0);
  const planListRequestRef = useRef(0);
  const selectionRef = useRef({ id: selectedId });
  if (selectionRef.current.id !== selectedId) selectionRef.current = { id: selectedId };
  const planIdentity = [projectId, manuscriptId, plan?.id, plan?.version, plan?.currentVersion.id, plan?.currentVersion.contentHash].join(":");
  const planSelectionRef = useRef({ identity: planIdentity });
  if (planSelectionRef.current.identity !== planIdentity) planSelectionRef.current = { identity: planIdentity };
  const renderedPlanSelection = planSelectionRef.current;
  const planContextIdentity = `${projectId}:${manuscriptId}`;
  const planContextRef = useRef({ identity: planContextIdentity });
  if (planContextRef.current.identity !== planContextIdentity) planContextRef.current = { identity: planContextIdentity };
  const approvalPolicyBlocked = approvalPolicyState?.identity === planIdentity && (approvalPolicyState.dirty || approvalPolicyState.saving);
  const approvalPolicySaving = approvalPolicyState?.identity === planIdentity && approvalPolicyState.saving;
  const planProjectRole = projects.find((project) => project.id === plan?.projectId)?.role;
  const canWritePlan = Boolean(plan && plan.projectId === projectId && plan.manuscriptId === manuscriptId && plan.status === "active"
    && (planProjectRole === "owner" || planProjectRole === "editor"));
  const decisionKeyRef = useRef<Record<string, string>>({});
  const controlKeyRef = useRef<Record<string, string>>({});
  const replanKeyRef = useRef<Record<string, string>>({});
  const replanDecisionKeyRef = useRef<Record<string, string>>({});
  const replanListRequestRef = useRef(0);
  const boundInputPending = Boolean(projectId) && (!manuscriptId || !manuscriptVersion || !inputRevisionId);
  const modelExecutionNeedsConfirmation = plan?.execution?.mode === "model";
  const executionBlocked = plan?.execution?.available === false || (modelExecutionNeedsConfirmation && !executionConfirmed);
  useEffect(() => { setExecutionConfirmed(false); }, [plan?.currentVersion.id, plan?.execution?.confirmationHash, contextPacket?.id]);

  const clearUnavailablePlan = useCallback((cause: unknown, selection: { identity: string }) => {
    if (!isResearchPlanContentUnavailable(cause) || planSelectionRef.current !== selection) return false;
    ++planListRequestRef.current;
    // Fence both outstanding list reads and mutations before the next render.
    planSelectionRef.current = { identity: selection.identity };
    setPlan(null);
    setContextPacket(null);
    setExecutionConfirmed(false);
    setApprovalPolicyState(null);
    setPlanBusy(false);
    setError(cause.message);
    return true;
  }, []);

  const acceptContextPacket = useCallback((packet: ReadyResearchContextPacket | null) => {
    if (planSelectionRef.current === renderedPlanSelection) setContextPacket(packet);
  }, [renderedPlanSelection]);

  const loadRuns = useCallback(async () => {
    try {
      const result = await api.agentRuns.list.query({ limit: 20 });
      const items = result.items as AgentRun[];
      setRuns(items);
      setCurrent((value) => value ? items.find((item) => item.id === value.id) ?? null : value);
      setSelectedId((id) => items.some((item) => item.id === id) ? id : items[0]?.id || "");
    } catch {
      setError("暂时无法读取任务记录，请稍后重试。");
    }
  }, []);

  useEffect(() => { void loadRuns(); }, [loadRuns]);

  const refreshReconciledRun = useCallback(async (runId: string) => {
    const selection = selectionRef.current;
    if (selection.id !== runId) return;
    const [statusResult, listResult] = await Promise.all([
      api.agentRuns.status.query({ id: runId }),
      api.agentRuns.list.query({ limit: 20 })
    ]);
    if (selectionRef.current !== selection) return;
    const refreshed = statusResult.run as AgentRun;
    setCurrent((value) => value?.id === runId && value.version <= refreshed.version ? refreshed : value);
    setRuns((previous) => (listResult.items as AgentRun[]).map((item) => {
      const existing = previous.find((row) => row.id === item.id);
      const latest = item.id === runId && refreshed.version > item.version ? refreshed : item;
      return existing && existing.version > latest.version ? existing : latest;
    }));
  }, []);

  const loadProjects = useCallback(async () => {
    try {
      const result = await api.researchProjects.list.query({ status: "active" });
      const items = result.items as ProjectOption[];
      setProjects(items);
      setProjectId((value) => items.some((item) => item.id === value) ? value : items[0]?.id || 0);
    } catch {
      setError("论文项目暂时无法读取；仍可建立不绑定文稿的通用任务。");
    }
  }, []);

  useEffect(() => { void loadProjects(); }, [loadProjects]);

  useEffect(() => {
    if (!projectId) { setManuscripts([]); setManuscriptId(0); return; }
    let active = true;
    void api.researchManuscripts.list.query({ projectId }).then((result) => {
      if (!active) return;
      const items = result.items as ManuscriptOption[];
      setManuscripts(items);
      setManuscriptId((value) => items.some((item) => item.id === value) ? value : items[0]?.id || 0);
    }).catch(() => { if (active) setManuscripts([]); });
    return () => { active = false; };
  }, [projectId]);

  useEffect(() => {
    if (!projectId || !manuscriptId) { setManuscriptVersion(0); setInputRevisionId(0); return; }
    let active = true;
    void api.researchManuscripts.byId.query({ projectId, manuscriptId }).then((value) => {
      if (!active || !value) return;
      setManuscriptVersion(value.version);
      setInputRevisionId(value.currentRevision.id);
    }).catch(() => { if (active) { setManuscriptVersion(0); setInputRevisionId(0); } });
    return () => { active = false; };
  }, [projectId, manuscriptId]);

  const reloadPlans = useCallback(async () => {
    if (!projectId || !manuscriptId) return;
    const context = planContextRef.current;
    const request = ++planListRequestRef.current;
    const isCurrent = () => planContextRef.current === context && request === planListRequestRef.current;
    try {
      const result = await api.researchPlans.list.query({ projectId, manuscriptId });
      if (isCurrent()) setPlan((result.items[0] as ResearchPlanView | undefined) ?? null);
    } catch (cause) {
      if (!isCurrent()) return;
      if (!clearUnavailablePlan(cause, planSelectionRef.current)) {
        setError(cause instanceof Error ? cause.message : "研究计划暂时无法读取，请刷新后重试。");
      }
    }
  }, [projectId, manuscriptId, clearUnavailablePlan]);

  useEffect(() => {
    setPlan(null);
    setPlanBusy(false);
    setApprovalPolicyState(null);
    void reloadPlans();
    return () => { ++planListRequestRef.current; };
  }, [reloadPlans]);

  useEffect(() => { setContextPacket(null); }, [plan?.id, plan?.currentVersion.id, plan?.currentVersion.contentHash]);

  useEffect(() => {
    const context = current?.researchContext;
    if (!context) { setFrozenSections([]); setTargetSectionKey(""); return; }
    void api.researchManuscripts.revisionById.query({
      projectId: context.projectId,
      manuscriptId: context.manuscriptId,
      revisionId: context.inputRevisionId
    }).then((result) => {
      const sections = result.sections as FrozenSection[];
      setFrozenSections(sections);
      setTargetSectionKey((value) => sections.some((section) => section.sectionKey === value) ? value : sections[0]?.sectionKey || "");
    }).catch(() => setError("Agent 的冻结输入版本暂时无法读取。"));
  }, [current?.researchContext?.projectId, current?.researchContext?.manuscriptId, current?.researchContext?.inputRevisionId]);

  useEffect(() => {
    cursorRef.current = 0;
    setCurrent(null);
    setEvents([]);
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    let stopped = false;
    let timer = 0;
    const poll = async () => {
      try {
        const [statusResult, eventResult] = await Promise.all([
          api.agentRuns.status.query({ id: selectedId }),
          api.agentRuns.events.query({ id: selectedId, afterId: cursorRef.current, limit: 200 })
        ]);
        if (stopped) return;
        const run = statusResult.run as AgentRun;
        const nextEvents = eventResult.items as AgentEvent[];
        setCurrent((value) => value?.id === run.id && value.version > run.version ? value : run);
        if (nextEvents.length) {
          cursorRef.current = eventResult.cursor;
          setEvents((items) => [...items, ...nextEvents].filter((item, index, all) => all.findIndex((row) => row.id === item.id) === index));
        }
        setRuns((items) => {
          const existing = items.find((item) => item.id === run.id);
          return [existing && existing.version > run.version ? existing : run, ...items.filter((item) => item.id !== run.id)];
        });
        // 终态数据和最后一页事件已经在同一轮取回，不再制造永久轮询；手工“刷新”仍可复核数据库真值。
        if (!terminal.has(run.status)) timer = window.setTimeout(poll, 900);
      } catch {
        if (!stopped) {
          setError("任务状态暂时中断，系统会继续保存进度；可稍后刷新恢复。");
          timer = window.setTimeout(poll, 3_000);
        }
      }
    };
    void poll();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [selectedId, pollRevision]);

  const loadReplans = useCallback(async (runId: string) => {
    const selection = selectionRef.current;
    if (selection.id !== runId) return;
    const request = ++replanListRequestRef.current;
    const isCurrent = () => selectionRef.current === selection && request === replanListRequestRef.current;
    setReplanLoading(true);
    try {
      const result = await api.agentRuns.replans.query({ id: runId });
      if (!isCurrent()) return;
      const items = result.items as AgentReplan[];
      setReplans(items);
      const proposed = items.find((item) => item.status === "proposed");
      if (proposed) {
        setReplanScope(proposed.scope ?? "node");
        const target = proposed.nodes.find((node) => proposed.targetNodeKey ? node.nodeKey === proposed.targetNodeKey : node.direct);
        if (proposed.scope !== "plan" && target?.nodeId) setReplanNodeId(target.nodeId);
      }
      return true;
    } catch {
      if (isCurrent()) setReplanError("计划影响记录暂时无法读取，请刷新后重试。");
      return false;
    } finally {
      if (isCurrent()) setReplanLoading(false);
    }
  }, []);

  const refreshGeneratedReplan = useCallback(async (runId: string) => {
    const selection = selectionRef.current;
    if (selection.id !== runId) return;
    await refreshReconciledRun(runId);
    if (selectionRef.current !== selection) return;
    setGenerationRevision((value) => value + 1);
    if (!await loadReplans(runId) && selectionRef.current === selection) throw new Error("影响预览尚未刷新。");
  }, [refreshReconciledRun, loadReplans]);

  const receiveGenerationState = useCallback((state: ReplanGenerationState) => {
    if (selectionRef.current.id === state.runId) setGenerationState(state);
  }, []);

  function changeReplanSelection() {
    // A list captured before a form selection must not restore an older target or preview.
    ++replanListRequestRef.current;
    setReplanError("");
    // Replace an invalidated read so post-approval eligibility is never lost.
    if (replanLoading && current?.id === selectedId && current.status === "paused") void loadReplans(current.id);
    else setReplanLoading(false);
  }

  useEffect(() => {
    ++replanListRequestRef.current;
    setReplans([]);
    setReplanScope("node");
    setReplanOperation("append");
    setReplanReplacementTarget("");
    setReplanReplacementConstraint("");
    setReplanNodeId("");
    setReplanConstraint("");
    setReplanBusy(false);
    setReplanLoading(false);
    setReplanError("");
    setPendingReplanDecision(null);
    setReplanDecisionReason("");
    setGenerationState(null);
  }, [selectedId]);

  const currentPlanNodeIdentity = current?.planNodes
    .map((node) => `${node.id}:${node.version}:${node.status}`).join("|") ?? "";

  useEffect(() => {
    if (!current?.researchContext || current.id !== selectedId || current.status !== "paused") {
      ++replanListRequestRef.current;
      setReplans([]);
      setReplanNodeId("");
      setReplanLoading(false);
      return;
    }
    const candidates = current.planNodes.filter((node) => node.status !== "superseded");
    setReplanNodeId((value) => candidates.some((node) => node.id === value) ? value : candidates[0]?.id ?? "");
    void loadReplans(current.id);
  }, [selectedId, current?.id, current?.status, current?.version, current?.researchContext?.planVersionId,
    current?.researchContext?.planVersionPublicId, current?.researchContext?.planContentHash, currentPlanNodeIdentity, loadReplans]);

  async function start(event: FormEvent) {
    event.preventDefault();
    const content = goal.trim();
    if (!content || starting || planBusy || approvalPolicySaving || !user) return;
    const planSelection = planSelectionRef.current;
    // 选中了论文项目就必须等精确 manuscript/revision 血缘加载完成。这里绝不能
    // 静默降级成通用任务，否则用户以为创建了论文计划，实际却产生无绑定 run。
    if (projectId && (!manuscriptId || !manuscriptVersion || !inputRevisionId)) {
      setError("论文文稿版本仍在加载；请等待显示固定 revision 后再生成研究计划。");
      return;
    }
    setStarting(true); setError("");
    // Do not leave the previous completed run actionable while the new run is being created.
    setCurrent(null);
    setProposalNotice("");
    setFrozenSections([]);
    setTargetSectionKey("");
    try {
      if (projectId && manuscriptId && manuscriptVersion && inputRevisionId) {
        // A new create invalidates this selection's initial list, including before create resolves.
        planListRequestRef.current += 1;
        const created = await api.researchPlans.create.mutate({
          projectId, manuscriptId, manuscriptVersion, inputRevisionId, requestKey: requestKey(),
          title: content.slice(0, 120), objective: content, constraints: [], sourceRequirements: []
        });
        if (planSelectionRef.current !== planSelection) return;
        ++planListRequestRef.current;
        setPlan(created.plan as ResearchPlanView);
        setRevisionSummary("");
        return;
      }
      const result = await api.agentRuns.start.mutate({
        requestKey: requestKey(), sessionId: `agent-${user.id}`, goal: content,
        ...(subject ? { subject } : {}),
      });
      const run = result.run as AgentRun;
      setRuns((items) => [run, ...items.filter((item) => item.id !== run.id)]);
      setCurrent(run);
      setSelectedId(run.id);
      setGoal("");
    } catch (cause) {
      if (planSelectionRef.current === planSelection && !clearUnavailablePlan(cause, planSelection)) {
        setError("任务没有成功建立，请稍后重试；系统不会重复创建半成品任务。");
      }
    } finally {
      setStarting(false);
    }
  }

  async function approvePlan() {
    if (!plan || planBusy || starting || approvalPolicyBlocked || !canWritePlan) return;
    const selection = planSelectionRef.current;
    setPlanBusy(true); setError("");
    try {
      const result = await api.researchPlans.decide.mutate({
        projectId: plan.projectId, planId: plan.id, planVersionId: plan.currentVersion.id,
        contentHash: plan.currentVersion.contentHash, decision: "approve", decisionKey: requestKey(),
        reason: "用户已在任务工作台核对当前计划版本"
      });
      if (planSelectionRef.current !== selection) return;
      ++planListRequestRef.current;
      setPlan(result.plan as ResearchPlanView);
    } catch (cause) {
      if (planSelectionRef.current === selection && !clearUnavailablePlan(cause, selection)) {
        setError(cause instanceof Error ? cause.message : "计划批准失败，请刷新后重新核对版本。");
      }
    } finally { if (planSelectionRef.current === selection) setPlanBusy(false); }
  }

  async function revisePlan() {
    if (!plan || planBusy || starting || approvalPolicyBlocked || !canWritePlan || !revisionSummary.trim()) return;
    const selection = planSelectionRef.current;
    setPlanBusy(true); setError("");
    try {
      const objective = goal.trim() || plan.objective;
      const result = await api.researchPlans.revise.mutate({
        projectId: plan.projectId, planId: plan.id, expectedPlanVersion: plan.version,
        parentVersionId: plan.currentVersion.id, parentContentHash: plan.currentVersion.contentHash,
        requestKey: requestKey(), changeSummary: revisionSummary.trim(), title: plan.title, objective,
        constraints: plan.currentVersion.plan.constraints, sourceRequirements: plan.currentVersion.plan.sourceRequirements
      });
      if (planSelectionRef.current !== selection) return;
      ++planListRequestRef.current;
      setPlan(result.plan as ResearchPlanView);
      setGoal(objective);
      setRevisionSummary("");
    } catch (cause) {
      if (planSelectionRef.current === selection && !clearUnavailablePlan(cause, selection)) {
        setError(cause instanceof Error ? cause.message : "计划修订失败，请刷新后重试。");
      }
    } finally { if (planSelectionRef.current === selection) setPlanBusy(false); }
  }

  async function startApprovedPlan() {
    if (!plan || plan.currentVersion.status !== "approved" || planBusy || starting || !user || executionBlocked) return;
    const selection = planSelectionRef.current;
    setPlanBusy(true); setError("");
    // 启动 RPC 返回前不得保留上一条已完成任务的可操作结果，否则用户可能把旧
    // 输出误存到旧项目；这与通用 start() 的切换语义保持一致。
    setCurrent(null);
    setProposalNotice("");
    setFrozenSections([]);
    setTargetSectionKey("");
    try {
      const result = await api.researchPlans.startRun.mutate({
        projectId: plan.projectId, planId: plan.id, planVersionId: plan.currentVersion.id,
        contentHash: plan.currentVersion.contentHash, requestKey: requestKey(), sessionId: `agent-${user.id}`,
        ...(subject ? { subject } : {}), sourceSnapshotIds: [],
        ...(modelExecutionNeedsConfirmation && plan.execution?.confirmationHash
          ? { executionConfirmation: plan.execution.confirmationHash } : {}),
        ...(contextPacket ? { contextPacketId: contextPacket.id, contextPacketHash: contextPacket.packetHash } : {})
      });
      if (planSelectionRef.current !== selection) return;
      const run = result.run as AgentRun;
      setRuns((items) => [run, ...items.filter((item) => item.id !== run.id)]);
      setCurrent(run);
      setSelectedId(run.id);
      setExecutionConfirmed(false);
    } catch (cause) {
      if (planSelectionRef.current === selection && !clearUnavailablePlan(cause, selection)) {
        setError(cause instanceof Error ? cause.message : "批准版本未能启动，请刷新计划状态后重试。");
      }
    } finally { if (planSelectionRef.current === selection) setPlanBusy(false); }
  }

  async function saveAsProposal() {
    if (!current?.answer || !current.researchContext || !targetSectionKey || savingProposal) return;
    setSavingProposal(true); setProposalNotice(""); setError("");
    try {
      const target = frozenSections.find((section) => section.sectionKey === targetSectionKey);
      const result = await api.researchProposals.createFromAgentRun.mutate({
        projectId: current.researchContext.projectId,
        manuscriptId: current.researchContext.manuscriptId,
        baseRevisionId: current.researchContext.inputRevisionId,
        requestKey: requestKey(),
        title: `Agent 任务 ${current.id.slice(0, 8)} 的待审输出`,
        summary: target ? `用 Agent 结果建议修改「${target.heading}」` : "Agent 待审输出",
        agentRunPublicId: current.id,
        targetSectionKey
      });
      const status = await api.agentRuns.status.query({ id: current.id });
      setCurrent(status.run as AgentRun);
      setProposalNotice(`已保存为待审建议 #${result.proposal.id}；正文尚未改变。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Agent 结果未能保存为待审建议。");
    } finally {
      setSavingProposal(false);
    }
  }

  function openControl(kind: AgentControlAction["kind"], node?: PlanNodeRun) {
    if (!current || controlBusy) return;
    if ((kind === "resume" || kind === "retry_node") && generationControlBlocked) return;
    setPendingControl({
      kind,
      runId: current.id,
      runVersion: current.version,
      ...(node ? { nodeId: node.id, nodeVersion: node.version, nodeTitle: node.title } : {})
    });
  }

  async function executeControl() {
    if (!pendingControl || controlBusy) return;
    if ((pendingControl.kind === "resume" || pendingControl.kind === "retry_node") && generationControlBlocked) {
      setError("请先处理重做建议生成、待审批预览或待核对调用。");
      setPendingControl(null);
      return;
    }
    const reason = controlReason.trim().slice(0, 500);
    const identity = [
      pendingControl.kind, pendingControl.runId, pendingControl.runVersion,
      pendingControl.nodeId ?? "", pendingControl.nodeVersion ?? ""
    ].join(":");
    controlKeyRef.current[identity] ||= requestKey();
    const selection = selectionRef.current;
    setControlBusy(true); setError("");
    try {
      let run: AgentRun | null = null;
      let refreshFullRun = false;
      if (pendingControl.kind === "pause") {
        await api.agentRuns.pause.mutate({
          id: pendingControl.runId,
          expectedRunVersion: pendingControl.runVersion,
          requestKey: controlKeyRef.current[identity],
          ...(reason ? { reason } : {})
        });
        refreshFullRun = true;
      } else if (pendingControl.kind === "resume") {
        await api.agentRuns.resume.mutate({
          id: pendingControl.runId,
          expectedRunVersion: pendingControl.runVersion,
          requestKey: controlKeyRef.current[identity]
        });
        refreshFullRun = true;
      } else if (pendingControl.kind === "retry_node") {
        if (!pendingControl.nodeId || !pendingControl.nodeVersion) throw new Error("重试节点版本缺失，请刷新任务。");
        await api.agentRuns.retryFromNode.mutate({
          id: pendingControl.runId,
          nodeId: pendingControl.nodeId,
          expectedRunVersion: pendingControl.runVersion,
          expectedNodeVersion: pendingControl.nodeVersion,
          requestKey: controlKeyRef.current[identity],
          ...(reason ? { reason } : {})
        });
        refreshFullRun = true;
      } else {
        const result = await api.agentRuns.cancel.mutate({ id: pendingControl.runId });
        run = result.run as AgentRun;
      }
      // A terminal run stopped polling; an accepted retry must rearm it without clearing events.
      if (selectionRef.current === selection && selection.id === pendingControl.runId) setPollRevision((value) => value + 1);
      if (refreshFullRun) {
        const refreshed = await api.agentRuns.status.query({ id: pendingControl.runId });
        run = refreshed.run as AgentRun;
      }
      if (!run) throw new Error("控制命令已提交，但完整任务状态未能读取，请刷新复核。");
      const updatedRun = run;
      if (selectionRef.current === selection && selection.id === updatedRun.id) {
        setCurrent((value) => value?.id === updatedRun.id && value.version > updatedRun.version ? value : updatedRun);
      }
      setRuns((items) => {
        const existing = items.find((item) => item.id === updatedRun.id);
        return [existing && existing.version > updatedRun.version ? existing : updatedRun,
          ...items.filter((item) => item.id !== updatedRun.id)];
      });
      delete controlKeyRef.current[identity];
      setPendingControl(null);
      setControlReason("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "控制请求未能确认；同一请求标识已保留，可安全重试或刷新核对。 ");
    } finally {
      setControlBusy(false);
    }
  }

  async function proposeReplan() {
    if (!current?.researchContext || !canControlCurrent || current.id !== selectedId || current.status !== "paused"
      || generationBusy || replanBusy || replanLoading || replans.some((item) => item.status === "proposed")) return;
    const target = current.planNodes.find((node) => node.id === replanNodeId && node.status !== "superseded");
    const constraint = (replanOperation === "replace" ? replanReplacementConstraint : replanConstraint).trim();
    if (!constraint || constraint.length > 500 || (effectiveReplanScope === "node" && !target)) {
      setReplanError("请选择约束范围并填写不超过 500 字的约束。");
      return;
    }
    if (effectiveReplanScope === "plan" && !replanPlanBase) {
      setReplanError("当前任务的精确计划版本尚不可用，请刷新任务后重试。");
      return;
    }
    if (replanOperation === "replace" && !replacementTarget) {
      setReplanError("请选择当前可纠正的全局约束。");
      return;
    }
    const scopeInput = effectiveReplanScope === "plan" && replanPlanBase
      ? { scope: "plan" as const, expectedPlanVersionId: replanPlanBase.id, expectedPlanContentHash: replanPlanBase.hash,
        ...(replanOperation === "replace" && replacementTarget ? {
          operation: "replace" as const, targetReplanId: replacementTarget.id,
          expectedTargetConstraintHash: replacementTarget.constraintHash
        } : {}) }
      : { nodeId: target!.id, expectedNodeVersion: target!.version };
    const input = { id: current.id, expectedRunVersion: current.version, ...scopeInput, constraint };
    const identity = JSON.stringify([replanScope, current.researchContext.planVersionId,
      current.researchContext.planVersionPublicId, current.researchContext.planContentHash, input]);
    replanKeyRef.current[identity] ||= requestKey();
    const selection = selectionRef.current;
    ++replanListRequestRef.current;
    setReplanBusy(true); setReplanError("");
    try {
      const result = await api.agentRuns.proposeReplan.mutate({
        ...input, requestKey: replanKeyRef.current[identity]
      });
      if (selectionRef.current !== selection) return;
      ++replanListRequestRef.current;
      setReplanLoading(false);
      setReplans((items) => [result.replan, ...items.filter((item) => item.id !== result.replan.id)]);
      delete replanKeyRef.current[identity];
      if (replanOperation === "replace") {
        setReplanOperation("append");
        setReplanReplacementTarget("");
        setReplanReplacementConstraint("");
      } else setReplanConstraint("");
    } catch (cause) {
      if (selectionRef.current === selection) setReplanError(cause instanceof Error ? cause.message : "影响预览未能建立；同一请求标识已保留，可安全重试。");
    } finally {
      if (selectionRef.current === selection) setReplanBusy(false);
    }
  }

  async function decideReplan() {
    if (!current || !canControlCurrent || current.id !== selectedId || current.status !== "paused"
      || !pendingReplanDecision || pendingReplanDecision.runId !== current.id || replanBusy) return;
    const { replan, decision, runId, runVersion } = pendingReplanDecision;
    const reason = replanDecisionReason.trim();
    if (decision === "reject" && !reason) {
      setReplanError("拒绝计划修订时，请填写简短理由。");
      return;
    }
    const identity = JSON.stringify([replan.scope ?? "node", runId, runVersion, replan.basePlanVersion,
      replan.id, replan.version, replan.previewHash, decision, reason]);
    replanDecisionKeyRef.current[identity] ||= requestKey();
    const selection = selectionRef.current;
    ++replanListRequestRef.current;
    setReplanLoading(false);
    setReplanBusy(true); setReplanError("");
    try {
      const result = await api.agentRuns.decideReplan.mutate({
        id: runId,
        replanId: replan.id,
        decision,
        expectedRunVersion: runVersion,
        expectedReplanVersion: replan.version,
        previewHash: replan.previewHash,
        requestKey: replanDecisionKeyRef.current[identity],
        ...(reason ? { reason } : {})
      });
      if (selectionRef.current !== selection) return;
      ++replanListRequestRef.current;
      const refreshed = await api.agentRuns.status.query({ id: runId });
      if (selectionRef.current !== selection) return;
      const run = refreshed.run as AgentRun;
      setCurrent((value) => value?.id === run.id && value.version > run.version ? value : run);
      setRuns((items) => items.map((item) => item.id === run.id && item.version <= run.version ? run : item));
      setReplans((items) => [result.replan, ...items.filter((item) => item.id !== result.replan.id)]);
      void loadReplans(run.id);
      delete replanDecisionKeyRef.current[identity];
      setPendingReplanDecision(null);
      setReplanDecisionReason("");
    } catch (cause) {
      if (selectionRef.current === selection) setReplanError(cause instanceof Error ? cause.message : "计划修订决定未能确认；同一请求标识已保留，可安全重试。");
    } finally {
      if (selectionRef.current === selection) setReplanBusy(false);
    }
  }

  async function decideNode(node: PlanNodeRun, decision: "approve" | "reject") {
    if (!current || decidingNodeId || node.status !== "waiting_for_user" || !node.approvalContext?.approvalHash) return;
    const reason = decision === "reject" ? rejectReason.trim()
      : `已核对「${node.approvalContext.nodeTitle ?? node.title}」的步骤要求、固定输入与${approvalInputs(node).length}项上游预览，允许执行此步骤`;
    if (decision === "reject" && !reason) {
      setError("拒绝继续执行时，请填写简短理由。");
      return;
    }
    const key = `${current.id}:${node.id}:${decision}`;
    decisionKeyRef.current[key] ||= requestKey();
    setDecidingNodeId(node.id); setError("");
    try {
      const result = await api.agentRuns.decideNode.mutate({
        id: current.id,
        nodeId: node.id,
        decision,
        requestKey: decisionKeyRef.current[key],
        expectedRunVersion: current.version,
        expectedNodeVersion: node.version,
        approvalHash: node.approvalContext.approvalHash,
        reason
      });
      const run = result.run as AgentRun;
      setCurrent(run);
      setRuns((items) => [run, ...items.filter((item) => item.id !== run.id)]);
      delete decisionKeyRef.current[key];
      if (decision === "reject") { setRejectReason(""); setPendingNodeReject(null); }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "节点决定未能确认；系统会复用同一请求标识，可安全重试。");
    } finally {
      setDecidingNodeId("");
    }
  }

  const progress = current ? Math.min(100, Math.round((current.currentStep / Math.max(current.maxSteps, 1)) * 100)) : 0;
  const currentProjectRole = current?.researchContext
    ? projects.find((project) => project.id === current.researchContext?.projectId)?.role
    : null;
  const canControlCurrent = Boolean(current?.researchContext)
    && (currentProjectRole === "owner" || currentProjectRole === "editor");
  const planVersionPublicId = current?.researchContext?.planVersionPublicId;
  const planContentHash = current?.researchContext?.planContentHash;
  const replanPlanBase = typeof planVersionPublicId === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(planVersionPublicId)
    && typeof planContentHash === "string" && /^[a-f0-9]{64}$/.test(planContentHash)
    ? { id: planVersionPublicId, hash: planContentHash } : null;
  const replanPending = replans.some((item) => item.status === "proposed");
  const currentGeneration = generationState?.runId === current?.id ? generationState : null;
  const generationBusy = Boolean(current?.replanGeneration?.active || currentGeneration?.busy);
  const generationPreviewPending = replans.some((item) => item.status === "proposed" && currentGeneration?.replanIds.includes(item.id));
  const generationControlBlocked = generationBusy || generationPreviewPending || Boolean(currentGeneration?.refreshingPreviews)
    || Boolean(currentGeneration?.unknown) || (current?.researchBudget?.unknownCalls ?? 0) > 0;
  const effectiveReplanScope = replanOperation === "replace" ? "plan" : replanScope;
  // These fields control presentation only; the backend revalidates eligibility and authorization.
  const replacementCandidates = replans.filter((item) => item.replaceable === true
    && (item.operation === "append" || item.operation === "replace") && item.replaces !== undefined
    && typeof item.constraint === "string" && Boolean(replanPlanBase)
    && item.replacementBasePlanVersion?.id === replanPlanBase?.id
    && item.replacementBasePlanVersion?.hash === replanPlanBase?.hash);
  const replacementTarget = replacementCandidates.find((item) => replacementIdentity(item) === replanReplacementTarget);
  const canCancelCurrent = Boolean(current) && (!current?.researchContext || canControlCurrent);
  const canRetryNode = (node: PlanNodeRun) => Boolean(current && canControlCurrent
    && retryableRun.has(current.status)
    && !nonRetryableRevocationErrors.has(current.errorCategory ?? "")
    && (node.status === "failed" || node.status === "cancelled")
    && node.dependencyKeys.every((dependencyKey) => current.planNodes
      .find((candidate) => candidate.key === dependencyKey)?.status === "succeeded"));

  return <>
    <section className="simple-hero"><div className="container"><span>AGENT WORKBENCH</span><h1>智能任务工作台</h1><p>把多步骤研究任务交给智能体后台执行；过程有检查点，可取消、可刷新恢复，不保存模型思维链。</p></div></section>
    <section className="container page-content grid gap-5 lg:grid-cols-[320px_minmax(0,1fr)]" aria-label="智能任务工作台">
      <aside className="space-y-4">
        <form onSubmit={start} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="m-0 text-lg text-slate-800">建立研究任务</h2>
          <p className="mt-2 text-xs leading-6 text-slate-500">通用任务最多执行 6 步；论文任务严格按已批准计划的持久节点和依赖关系执行，达到预算、重复或无进展阈值会自动停止。</p>
          <label className="mt-4 block text-xs font-semibold text-slate-600">任务目标
            <textarea className="mt-2 min-h-32 w-full resize-y rounded-xl border border-slate-200 p-3 text-sm leading-6 outline-none focus:border-sky-400" maxLength={4000} value={goal} onChange={(event) => setGoal(event.target.value)} placeholder="例如：调研数字人文领域的代表性期刊、专家与近期活动，给出有来源的研究准备清单。" />
          </label>
          <label className="mt-3 block text-xs font-semibold text-slate-600">限定学科（可选）
            <select className="mt-2 h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm" value={subject} onChange={(event) => setSubject(event.target.value)}>
              <option value="">自动识别</option>{subjects.map((item) => <option key={item}>{item}</option>)}
            </select>
          </label>
          <fieldset className="mt-4 rounded-xl border border-slate-200 p-3">
            <legend className="px-1 text-xs font-semibold text-slate-600">绑定论文版本（可选）</legend>
            <p className="m-0 text-[11px] leading-5 text-slate-400">启动时冻结当前 revision；任务完成后只能保存成待审建议。</p>
            <label className="mt-2 block text-xs text-slate-600">论文项目<select className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs" value={projectId} onChange={(event) => {
              const nextProjectId = Number(event.target.value);
              if (nextProjectId === projectId) return;
              setProjectId(nextProjectId);
              setManuscriptId(0);
              setManuscriptVersion(0);
              setInputRevisionId(0);
              setManuscripts([]);
            }}><option value={0}>不绑定项目</option>{projects.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>
            {projectId ? <label className="mt-2 block text-xs text-slate-600">文稿<select className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-2 text-xs" value={manuscriptId} onChange={(event) => {
              const nextManuscriptId = Number(event.target.value);
              if (nextManuscriptId === manuscriptId) return;
              setManuscriptId(nextManuscriptId);
              setManuscriptVersion(0);
              setInputRevisionId(0);
            }}><option value={0}>请选择文稿</option>{manuscripts.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label> : null}
            {inputRevisionId ? <p className="mb-0 mt-2 text-[11px] text-sky-700">将固定输入 revision #{inputRevisionId}</p> : null}
          </fieldset>
          <button className="btn primary mt-4 w-full" type="submit" disabled={!goal.trim() || starting || planBusy || approvalPolicySaving || boundInputPending}>{starting ? "正在建立…" : boundInputPending ? "正在读取论文版本…" : projectId ? "生成可审阅计划" : "开始智能任务"}</button>
          <Link className="mt-3 block text-center text-xs text-sky-600" to="/chat">只需单轮回答？返回智能问答</Link>
        </form>
        {plan && plan.projectId === projectId && plan.manuscriptId === manuscriptId ? <section className="rounded-2xl border border-sky-200 bg-sky-50/60 p-4 shadow-sm" aria-label="研究计划审批">
          <div className="flex items-center justify-between gap-2"><b className="text-sm text-slate-800">研究计划 v{plan.currentVersion.versionNo}</b><span className="rounded-full bg-white px-2 py-1 text-[11px] text-sky-700">{plan.currentVersion.status === "draft" ? "待批准" : plan.currentVersion.status === "approved" ? "已批准" : "需修订"}</span></div>
          <p className="mb-0 mt-1 text-[11px] text-sky-700">计划来源：{plan.currentVersion.plannerSource === "model" ? "模型 JSON Planner" : plan.currentVersion.plannerSource === "deterministic_fallback" ? "模型未成功，已按显式降级策略生成" : "确定性 Planner"}</p>
          <p className="mt-2 text-xs leading-5 text-slate-600">{plan.objective}</p>
          <code className="block overflow-hidden text-ellipsis whitespace-nowrap rounded bg-white px-2 py-1 text-[10px] text-slate-400" title={plan.currentVersion.contentHash}>sha256:{plan.currentVersion.contentHash.slice(0, 16)}…</code>
          <ResearchPlanApprovalPolicy key={planIdentity} plan={plan} identity={planIdentity} canWrite={canWritePlan} disabled={planBusy || starting}
            onStateChange={(state) => { if (planSelectionRef.current === renderedPlanSelection) setApprovalPolicyState(state); }}
            onContentUnavailable={(cause) => { clearUnavailablePlan(cause, renderedPlanSelection); }}
            onSaved={(saved) => {
              if (planSelectionRef.current !== renderedPlanSelection) return;
              ++planListRequestRef.current;
              setContextPacket(null);
              setExecutionConfirmed(false);
              setApprovalPolicyState(null);
              setPlan(saved as ResearchPlanView);
            }} />
          {plan.currentVersion.status === "draft" ? <button className="btn primary mt-3 w-full" type="button" disabled={planBusy || starting || approvalPolicyBlocked || !canWritePlan} onClick={() => void approvePlan()}>{planBusy ? "处理中…" : `批准并锁定 v${plan.currentVersion.versionNo}`}</button> : null}
          {plan.currentVersion.status === "approved" ? <ResearchContextPacketPanel
            projectId={plan.projectId}
            planId={plan.id}
            planVersionId={plan.currentVersion.id}
            planContentHash={plan.currentVersion.contentHash}
            objective={plan.objective}
            canWrite={projects.find((item) => item.id === plan.projectId)?.role === "owner" || projects.find((item) => item.id === plan.projectId)?.role === "editor"}
            onReady={acceptContextPacket}
          /> : null}
          {plan.currentVersion.status === "approved" && plan.execution?.mode === "model" ? <label className="mt-3 flex items-start gap-2 text-xs leading-5 text-slate-700">
            <input className="mt-1 shrink-0" type="checkbox" checked={executionConfirmed} disabled={!plan.execution.available || planBusy} onChange={(event) => setExecutionConfirmed(event.target.checked)} />
            <span>同意将本任务的冻结文稿、资料和节点结果发送至模型 {plan.execution.modelAlias ?? "（暂不可用）"} 处理。</span>
          </label> : null}
          {plan.currentVersion.status === "approved" && plan.execution?.available === false ? <p className="mb-0 mt-2 text-xs text-amber-700" role="alert">执行模型尚未配置完整，请联系管理员。</p> : null}
          {plan.currentVersion.status === "approved" ? <button className="btn primary mt-3 w-full" type="button" disabled={planBusy || starting || executionBlocked} onClick={() => void startApprovedPlan()}>{planBusy ? "启动中…" : contextPacket ? `按 v${plan.currentVersion.versionNo} + 上下文包启动` : `按 v${plan.currentVersion.versionNo} 启动（未绑定上下文包）`}</button> : null}
          {plan.currentVersion.status === "approved" && !contextPacket ? <p className="mb-0 mt-2 text-[10px] leading-4 text-amber-700">未绑定上下文包时仍可执行已批准计划，但不会获得本轮可解释的语料预算与选中证据。建议先构建。</p> : null}
          <label className="mt-3 block text-[11px] font-semibold text-slate-600">修订说明
            <textarea className="mt-1 min-h-16 w-full rounded-lg border border-slate-200 bg-white p-2 text-xs" maxLength={500} value={revisionSummary} onChange={(event) => setRevisionSummary(event.target.value)} placeholder="说明为什么要生成新版本；可同时修改上方任务目标。" />
          </label>
          <button className="btn ghost mt-2 w-full" type="button" disabled={planBusy || starting || approvalPolicyBlocked || !canWritePlan || !revisionSummary.trim()} onClick={() => void revisePlan()}>生成新计划版本</button>
          <p className="mb-0 mt-2 text-[10px] leading-4 text-slate-400">修订只会创建新版本；旧版本与哈希保留。批准前不会启动模型。</p>
        </section> : null}
        <div className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
          <div className="flex items-center justify-between px-2 py-1"><b className="text-sm text-slate-700">最近任务</b><button className="border-0 bg-transparent text-xs text-sky-600" type="button" onClick={() => { setError(""); void Promise.all([loadRuns(), loadProjects(), reloadPlans()]); }}>刷新</button></div>
          {runs.length === 0 ? <p className="px-2 py-5 text-center text-xs text-slate-400">还没有智能任务。</p> : <div className="mt-2 max-h-[420px] space-y-2 overflow-y-auto">
            {runs.map((run) => <button key={run.id} type="button" onClick={() => setSelectedId(run.id)} className={`block w-full rounded-xl border p-3 text-left ${selectedId === run.id ? "border-sky-300 bg-sky-50" : "border-slate-100 bg-slate-50 hover:border-slate-200"}`}>
              <span className="flex items-center justify-between gap-2"><b className="text-xs text-slate-700">任务 {run.id.slice(0, 8)}</b><em className="shrink-0 text-[11px] not-italic text-sky-700">{statusText[run.status]}</em></span>
              <small className="mt-1 block text-[11px] text-slate-400">{timeText(run.createdAt)} · {run.currentStep}/{run.maxSteps} 步</small>
            </button>)}
          </div>}
        </div>
      </aside>

      <div className="min-w-0 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-label="当前任务">
        {error ? <p className="mb-4 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-800" role="alert">{error}</p> : null}
        {!current ? <div className="grid min-h-80 place-items-center text-center"><div><span className="text-4xl text-sky-300">✦</span><h2 className="text-lg text-slate-700">选择或建立一个任务</h2><p className="text-sm text-slate-400">执行进度会持久保存，离开页面后任务仍可继续。</p></div></div> : <>
          <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
            <div className="min-w-0"><span className="break-all text-[11px] font-bold text-sky-600">RUN {current.id}</span><h2 className="my-1 text-xl text-slate-800">{statusText[current.status]}</h2><p className="m-0 text-xs text-slate-500">阶段：{current.phase} · 更新于 {timeText(current.updatedAt)}</p></div>
            {canControlCurrent || canCancelCurrent ? <div className="flex flex-wrap justify-end gap-2" aria-label="任务控制">
              {canControlCurrent && pauseable.has(current.status) ? <button className="btn ghost" type="button" onClick={() => openControl("pause")} disabled={controlBusy}>暂停任务</button> : null}
              {canControlCurrent && current.status === "paused" ? <button className="btn primary" type="button" onClick={() => openControl("resume")} disabled={controlBusy || generationControlBlocked}>恢复任务</button> : null}
              {canCancelCurrent && !terminal.has(current.status) ? <button className="btn ghost" type="button" onClick={() => openControl("cancel")} disabled={controlBusy}>取消任务</button> : null}
            </div> : null}
          </header>
          {canControlCurrent && (pauseable.has(current.status)
            || current.planNodes.some(canRetryNode)) ? <label className="mt-3 block text-[11px] font-semibold text-slate-600">暂停或节点重试原因（可选，最多 500 字）
              <textarea className="mt-1 min-h-14 w-full rounded-lg border border-slate-200 bg-white p-2 text-xs" maxLength={500} value={controlReason} onChange={(event) => setControlReason(event.target.value)} placeholder="仅随暂停或节点重试命令保存；恢复和取消不使用此原因。" />
            </label> : null}
          {current.id === selectedId && current.researchContext && current.replanGeneration
            && (current.replanGeneration.available || current.replanGeneration.active || current.researchBudget?.mode === "model") ? <ResearchReplanGenerationPanel
              runId={current.id} runVersion={current.version} paused={current.status === "paused"}
              eligibility={current.replanGeneration} planVersion={replanPlanBase} canWrite={canControlCurrent}
              disabled={controlBusy || replanBusy || replanPending || replanLoading}
              onChanged={refreshGeneratedReplan} onStateChange={receiveGenerationState}
            /> : null}
          {current.id === selectedId && current.researchContext && current.status === "paused" ? <section className="research-run-constraint mt-4 rounded-2xl border border-violet-200 bg-violet-50/60 p-4" aria-label="运行中计划约束">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div><h3 className="m-0 text-sm text-slate-800">运行约束</h3><p className="mb-0 mt-1 text-xs leading-5 text-slate-500">保存预览不会自动执行；批准后任务仍保持暂停，需由你显式恢复。拒绝不改原计划。</p></div>
            </div>
            {replanError ? <p className="mb-0 mt-3 rounded-lg bg-amber-50 p-3 text-xs text-amber-800" role="alert">{replanError}</p> : null}
            <fieldset className="m-0 mt-3 grid min-w-0 gap-2 border-0 p-0" disabled={!canControlCurrent || generationBusy || replanBusy || replanPending || (replanLoading && !replans.length)}>
              <legend className="mb-1 text-xs font-semibold text-slate-600">约束操作</legend>
              <div className="constraint-scope" role="radiogroup" aria-label="约束操作">
                <label><input type="radio" name="run-constraint-operation" value="append" checked={replanOperation === "append"} onChange={() => { changeReplanSelection(); setReplanOperation("append"); }} />追加约束</label>
                <label><input type="radio" name="run-constraint-operation" value="replace" checked={replanOperation === "replace"} onChange={() => { changeReplanSelection(); setReplanOperation("replace"); }} />纠正全局约束</label>
              </div>
              {replanOperation === "append" ? <div className="constraint-scope" role="radiogroup" aria-label="约束范围">
                <label><input type="radio" name="run-constraint-scope" value="node" checked={replanScope === "node"} onChange={() => { changeReplanSelection(); setReplanScope("node"); }} />单个节点</label>
                <label><input type="radio" name="run-constraint-scope" value="plan" checked={replanScope === "plan"} onChange={() => { changeReplanSelection(); setReplanScope("plan"); }} />整个计划</label>
              </div> : <>
                <label className="text-xs font-semibold text-slate-600">待纠正的全局约束
                  <select className="mt-1 w-full rounded-lg border border-violet-200 bg-white px-2 text-xs" value={replacementTarget ? replanReplacementTarget : ""} onChange={(event) => { changeReplanSelection(); setReplanReplacementTarget(event.target.value); }}>
                    <option value="">请选择全局约束</option>
                    {replacementCandidates.map((item, index) => <option key={item.id} value={replacementIdentity(item)}>{index + 1}. {item.constraint!.slice(0, 80)}</option>)}
                  </select>
                </label>
                {replacementTarget ? <div className="text-xs leading-5 text-slate-600"><b>原约束</b><p className="mb-0 mt-1 whitespace-pre-wrap" aria-label="所选约束原文">{replacementTarget.constraint}</p></div>
                  : <p className="m-0 text-xs leading-5 text-slate-500" role="status">{replanLoading ? "正在读取全局约束…" : replanReplacementTarget ? "所选约束已更新，请重新选择。" : replacementCandidates.length ? "尚未选择全局约束。" : "暂无可纠正的全局约束。"}</p>}
              </>}
              {effectiveReplanScope === "node" ? <label className="text-xs font-semibold text-slate-600">约束目标节点
                <select className="mt-1 h-9 w-full rounded-lg border border-violet-200 bg-white px-2 text-xs" disabled={replans.some((item) => item.status === "proposed")} value={replanNodeId} onChange={(event) => { changeReplanSelection(); setReplanNodeId(event.target.value); }}>
                  {current.planNodes.filter((node) => node.status !== "superseded").map((node) => <option key={node.id} value={node.id}>{node.ordinal + 1}. {node.title}</option>)}
                </select>
              </label> : <div className="text-xs leading-5 text-slate-600">
                <p className="m-0">所有节点重跑，包括已有结果的节点。预算继承：已用及预留消耗继续累计，限额不重置。</p>
                {replanPlanBase ? <p className="mb-0 mt-2 text-xs text-slate-500" aria-label="当前计划版本">已绑定当前计划版本</p>
                  : <p className="mb-0 mt-2 text-amber-800" role="status">当前任务的精确计划版本尚不可用，请刷新任务后重试。</p>}
              </div>}
              <label className="text-xs font-semibold text-slate-600">{replanOperation === "replace" ? "新约束（最多 500 字）" : "追加约束（最多 500 字）"}
                <textarea className="mt-1 min-h-20 w-full rounded-lg border border-violet-200 bg-white p-2 text-xs leading-5" disabled={replans.some((item) => item.status === "proposed")} maxLength={500} value={replanOperation === "replace" ? replanReplacementConstraint : replanConstraint} onChange={(event) => replanOperation === "replace" ? setReplanReplacementConstraint(event.target.value) : setReplanConstraint(event.target.value)} placeholder={replans.some((item) => item.status === "proposed") ? "请先批准或拒绝当前影响预览" : replanOperation === "replace" ? "填写纠正后的完整约束。" : "例如：草稿必须显式保留相互冲突的证据，不得合并成单一结论。"} />
              </label>
              {canControlCurrent ? <button className="btn primary" type="button" disabled={replanBusy || replanLoading || replanPending || (effectiveReplanScope === "plan" ? !replanPlanBase : !replanNodeId) || (replanOperation === "replace" ? !replacementTarget || !replanReplacementConstraint.trim() : !replanConstraint.trim())} onClick={() => void proposeReplan()}>{replanBusy ? "正在核算…" : replanPending ? "等待当前预览决定" : "生成影响预览"}</button> : null}
            </fieldset>
            {!canControlCurrent ? <p className="mb-0 mt-3 rounded-lg bg-white p-3 text-xs text-slate-500">当前项目角色仅可查看既有影响预览，不能追加、纠正、批准或拒绝约束。</p> : null}
            {replans.length ? <ol className="mt-4 space-y-3 pl-0" aria-label="计划影响预览列表">{replans.map((replan) => <li key={replan.id} id={`replan-${replan.id}`} className="rounded-xl border border-violet-100 bg-white p-3" aria-label={`影响预览 ${replan.id}`}>
              <div className="flex flex-wrap items-center justify-between gap-2"><b className="text-xs text-slate-700">{replan.operation === "replace" ? "全局约束纠正" : "影响预览"}</b><span className="text-[11px] text-violet-700">{replan.status === "proposed" ? "等待决定" : replan.status === "approved" ? "已批准并切换" : "已拒绝"}</span></div>
              <p className="mb-0 mt-2 text-xs font-semibold text-slate-700">范围：{replan.scope === "plan" ? "整个计划" : "单个节点"}{replan.scope !== "plan" && replan.targetNodeKey ? ` · ${replan.nodes.find((node) => node.nodeKey === replan.targetNodeKey)?.title ?? replan.targetNodeKey}` : ""}</p>
              {replan.operation === "replace" && replan.replaces ? <div className="constraint-diff mt-2" role="group" aria-label="约束前后差异">
                <div><b>纠正前</b><del aria-label="纠正前约束">{replan.replaces.constraint}</del></div>
                <div><b>纠正后</b><ins aria-label="纠正后约束">{replan.constraint}</ins></div>
              </div> : typeof replan.constraint === "string" ? <p className="mb-0 mt-2 whitespace-pre-wrap text-xs leading-5 text-slate-700" aria-label="约束原文">{replan.constraint}</p>
                : <p className="mb-0 mt-2 text-xs text-slate-500">当前记录暂未提供约束原文。</p>}
              <p className="mb-0 mt-2 text-xs leading-5 text-slate-600">{replan.scope === "plan" ? "所有节点重跑，包括已有结果的节点。" : "仅重跑受影响节点，复用未受影响的已确认结果。"}预算继承：已用及预留消耗继续累计，限额不重置。</p>
              {replan.operation !== "replace" ? <div className="mt-2 grid gap-1 text-[10px] text-slate-500">
                <code className="break-all" title={replan.basePlanVersion.hash}>base sha256:{replan.basePlanVersion.hash}</code>
                <code className="break-all" title={replan.candidatePlanVersion.hash}>candidate sha256:{replan.candidatePlanVersion.hash}</code>
                <code className="break-all" title={replan.previewHash}>preview sha256:{replan.previewHash}</code>
              </div> : null}
              <p className="mb-0 mt-2 text-[10px] text-slate-500">上下文包：{replan.contextPacketInherited ? "沿用同一冻结版本" : "未绑定"}</p>
              <ul className="mt-2 grid gap-1 pl-0" aria-label="节点影响分类">{replan.nodes.map((node) => <li key={node.nodeKey} className={`constraint-node flex flex-wrap items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[11px] ${node.action === "reuse" ? "bg-emerald-50 text-emerald-800" : "bg-amber-50 text-amber-800"}`}>
                <span>{node.title} <code className="text-[9px] opacity-70">{node.nodeKey}</code></span><b>{node.action === "reuse" ? "复用" : node.direct ? "重跑 · 直接变化" : "重跑 · 下游影响"}</b>
              </li>)}</ul>
              {replan.status === "proposed" && canControlCurrent ? <div className="mt-3">
                <label className="block text-[11px] font-semibold text-slate-600">决定理由（拒绝时必填，最多 500 字）
                  <input className="mt-1 h-9 w-full rounded-lg border border-violet-200 bg-white px-3 text-xs" disabled={replanBusy} maxLength={500} value={replanDecisionReason} onChange={(event) => setReplanDecisionReason(event.target.value)} placeholder="说明批准依据或拒绝原因" />
                </label>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button className="btn primary" type="button" disabled={replanBusy} onClick={() => setPendingReplanDecision({ runId: current.id, runVersion: current.version, replan, decision: "approve" })}>批准影响范围</button>
                  <button className="btn ghost" type="button" disabled={replanBusy || !replanDecisionReason.trim()} onClick={() => setPendingReplanDecision({ runId: current.id, runVersion: current.version, replan, decision: "reject" })}>拒绝本次修订</button>
                </div>
              </div> : null}
              <p className="mb-0 mt-2 text-[10px] text-slate-400">创建于 {timeText(replan.createdAt)}{replan.decidedAt ? ` · 决定于 ${timeText(replan.decidedAt)}` : ""}</p>
            </li>)}</ol> : <p className="mb-0 mt-3 text-[11px] text-slate-400">{replanLoading ? "正在读取影响预览…" : "尚未生成影响预览。"}</p>}
          </section> : null}
          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <div className="rounded-xl bg-slate-50 p-3"><small className="text-slate-400">执行步骤</small><b className="mt-1 block text-lg text-slate-700">{current.currentStep} / {current.maxSteps}</b></div>
            <div className="rounded-xl bg-slate-50 p-3"><small className="text-slate-400">工具调用</small><b className="mt-1 block text-lg text-slate-700">{current.toolCallCount} / {current.maxToolCalls}</b></div>
            <div className="rounded-xl bg-slate-50 p-3"><small className="text-slate-400">终止原因</small><b className="mt-1 block text-sm text-slate-700">{current.terminationReason ?? "尚未结束"}</b></div>
          </div>
          {current.researchContext?.contextPacketBound && current.researchContext.contextPacketHash ? <p className="mt-3 rounded-lg bg-violet-50 px-3 py-2 text-xs text-violet-700" aria-label="已绑定上下文包"><b>已绑定精确上下文包</b> · packet sha256:{current.researchContext.contextPacketHash.slice(0, 16)}…</p> : null}
          <div className="mt-4 h-2 overflow-hidden rounded-full bg-slate-100" aria-label={`任务进度 ${progress}%`}><i className="block h-full rounded-full bg-sky-500 transition-all" style={{ width: `${progress}%` }} /></div>
          {current.planNodes.length ? <section className="mt-5" aria-label="计划节点执行">
            <div className="flex items-center justify-between gap-3"><h3 className="my-0 text-sm text-slate-700">计划节点执行</h3><small className="text-[11px] text-slate-400">按依赖调度 · 可刷新恢复</small></div>
            {current.researchBudget?.mode === "model" ? <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500" aria-label="研究任务模型用量">
              <span>已用及预留：{(current.researchBudget.inputTokens + current.researchBudget.outputTokens).toLocaleString()} / {current.researchBudget.maxTokens.toLocaleString()} token</span>
              <span>费用预算占用：{current.researchBudget.maxCostMicros > 0
                ? Math.min(100, current.researchBudget.costMicros / current.researchBudget.maxCostMicros * 100).toFixed(1) : "0"}%</span>
              {current.researchBudget.unknownCalls > 0 ? <span className="text-amber-700">待确认用量 {current.researchBudget.unknownCalls} 次</span> : null}
            </p> : null}
            <ol className="mt-3 grid gap-2 pl-0 sm:grid-cols-2">
              {current.planNodes.map((node) => <li key={node.id} className="rounded-xl border border-slate-100 bg-slate-50 p-3">
                <div className="flex items-center justify-between gap-2"><b className="text-xs text-slate-700">{node.ordinal + 1}. {node.title}</b><span className="shrink-0 text-[11px] text-sky-700">{nodeStatusText[node.status]}</span></div>
                <p className="mb-0 mt-1 text-[11px] text-slate-400">依赖：{node.dependencyKeys.length ? node.dependencyKeys.join("、") : "无"} · 尝试 {node.attempt}/{node.maxAttempts} · {node.activeWallTimeMs}ms</p>
                {node.outputHash ? <code className="mt-1 block overflow-hidden text-ellipsis whitespace-nowrap text-[10px] text-slate-400" title={node.outputHash}>输出 {node.outputHash.slice(0, 12)}…</code> : null}
                {node.reused ? <span className="mt-1 inline-block rounded bg-emerald-50 px-2 py-1 text-[10px] text-emerald-700" aria-label="复用已确认输出">复用已确认输出</span> : null}
                {canRetryNode(node) ? <button className="btn ghost mt-2" type="button" disabled={controlBusy || generationControlBlocked} onClick={() => openControl("retry_node", node)}>从此节点重试</button> : null}
                {node.status === "waiting_for_user" && node.waitingReason === "node_approval" && node.approvalContext ? <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3" aria-label="节点人工确认">
                  <p className="m-0 text-xs font-semibold text-amber-900">执行前人工确认</p>
                  <p className="mb-0 mt-1 break-words text-xs leading-5 text-amber-800">即将执行「{node.approvalContext.nodeTitle ?? node.title}」。</p>
                  {node.approvalContext.instruction ? <p className="mb-0 mt-2 whitespace-pre-wrap break-words text-xs leading-5 text-slate-700">步骤要求：{node.approvalContext.instruction}</p> : null}
                  <p className="mb-0 mt-2 text-xs leading-5 text-amber-800">固定文稿版本 #{node.approvalContext.frozenInput?.revisionId ?? current.researchContext?.inputRevisionId} · 资料快照 {node.approvalContext.frozenInput?.sourceSnapshotCount ?? current.researchContext?.sourceSnapshotIds.length ?? 0} 份</p>
                  {approvalInputs(node).length ? approvalInputs(node).map((input) => <section key={input.nodeKey} className="research-node-approval-input" aria-label={`上游输入 ${input.title}`}>
                    <b className="text-xs text-slate-700">{input.title}</b>
                    {input.outputHash ? <code title={input.outputHash}>输出 {input.outputHash}</code> : null}
                    <p>{input.preview || "暂无可显示预览。"}</p>
                    {input.truncated ? <small className="text-amber-800">预览已截取，仅展示部分内容。</small> : null}
                  </section>) : <p className="mb-0 mt-2 text-xs leading-5 text-slate-600">此步骤没有上游输出，将使用固定文稿版本及资料。</p>}
                  <code className="mt-2 block overflow-hidden text-ellipsis whitespace-nowrap text-[10px] text-amber-700" title={node.approvalContext.approvalHash}>审批指纹 {node.approvalContext.approvalHash.slice(0, 16)}…</code>
                  <label className="mt-3 block text-[11px] font-semibold text-slate-600">拒绝理由（拒绝时必填）
                    <input className="mt-1 h-9 w-full rounded-lg border border-amber-200 bg-white px-3 text-xs outline-none focus:border-amber-400" maxLength={500} value={rejectReason} onChange={(event) => setRejectReason(event.target.value)} placeholder="例如：来源不足，请先补充文献" />
                  </label>
                  {canControlCurrent ? <div className="mt-3 flex flex-wrap gap-2">
                    <button className="btn primary" type="button" disabled={Boolean(decidingNodeId)} onClick={() => void decideNode(node, "approve")}>{decidingNodeId === node.id ? "处理中…" : (node.approvalContext.nodeKind ?? node.kind) === "review" ? "批准并继续复核" : "批准并执行此步骤"}</button>
                    <button className="btn ghost" type="button" disabled={Boolean(decidingNodeId) || !rejectReason.trim()} onClick={() => setPendingNodeReject(node)}>拒绝并终止任务</button>
                  </div> : <p className="mb-0 mt-3 text-[11px] text-slate-500">当前项目角色仅可查看，不能决定或控制节点。</p>}
                  <p className="mb-0 mt-2 text-[10px] leading-4 text-slate-400">批准仅表示允许执行此步骤，不代表论文内容或事实已经最终确认。</p>
                </div> : null}
                {node.errorSummary ? <p className="mb-0 mt-1 text-[11px] text-rose-600">{node.errorSummary}</p> : null}
              </li>)}
            </ol>
          </section> : null}
          {current.id === selectedId && current.researchContext && current.researchBudget?.mode === "model" ? <ResearchModelCallsPanel
            runId={current.id}
            runVersion={current.version}
            refreshRevision={generationRevision}
            onChanged={refreshReconciledRun}
          /> : null}
          <section className="mt-5" aria-label="任务事件">
            <h3 className="text-sm text-slate-700">可审计执行记录</h3>
            {events.length === 0 ? <p className="rounded-xl bg-slate-50 p-4 text-sm text-slate-400">等待第一条执行事件…</p> : <ol className="space-y-2 pl-0">
              {events.map((item) => <li key={item.id} className="flex gap-3 rounded-xl border border-slate-100 p-3"><span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-sky-50 text-xs text-sky-600">{item.id}</span><div><p className="m-0 text-sm leading-6 text-slate-600">{eventSummary(item)}</p><small className="text-[11px] text-slate-400">{timeText(item.createdAt)}</small></div></li>)}
            </ol>}
          </section>
          {current.answer ? <section className="mt-5 rounded-2xl border border-sky-100 bg-sky-50/50 p-5" aria-label="任务结果"><h3 className="mt-0 text-base text-slate-800">任务结果</h3>{current.researchContext ? <p className="rounded-lg bg-white px-3 py-2 text-xs text-slate-500">固定输入：项目 #{current.researchContext.projectId} / 文稿 #{current.researchContext.manuscriptId} / revision #{current.researchContext.inputRevisionId}</p> : null}<div className="prose prose-sm max-w-none text-slate-700"><Markdown>{current.answer}</Markdown></div>{current.status === "completed" && current.researchContext && !current.researchContext.outputProposalId ? <div className="mt-4 rounded-xl border border-sky-200 bg-white p-4"><label className="grid gap-1 text-xs font-semibold text-slate-600">把结果建议写入章节<select className="h-10 rounded-lg border border-slate-200 bg-white px-3 text-sm" value={targetSectionKey} onChange={(event) => setTargetSectionKey(event.target.value)}>{frozenSections.map((section) => <option key={section.sectionKey} value={section.sectionKey}>{section.heading}</option>)}</select></label><button className="btn primary mt-3" type="button" disabled={!targetSectionKey || savingProposal} onClick={() => void saveAsProposal()}>{savingProposal ? "保存中…" : "保存为待审文稿建议"}</button><p className="mb-0 mt-2 text-[11px] text-slate-400">该操作不会直接修改当前正文，需在论文工作区人工接受。</p></div> : null}{current.researchContext?.outputProposalId ? <p className="mt-4 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700">已绑定待审建议 #{current.researchContext.outputProposalId}。<Link className="ml-2 underline" to={`/research/${current.researchContext.projectId}`}>前往论文工作区审阅</Link></p> : null}{proposalNotice ? <p className="mt-3 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700" role="status">{proposalNotice}<Link className="ml-2 underline" to={`/research/${current.researchContext?.projectId}`}>现在审阅</Link></p> : null}</section> : null}
          {current.errorCategory ? <p className="mt-4 text-xs text-rose-600">错误类别：{current.errorCategory}。任务检查点仍已保存，可在修复后恢复。</p> : null}
        </>}
      </div>
    </section>
    <ConfirmDialog
      open={Boolean(pendingControl)}
      title={pendingControl?.kind === "pause" ? "暂停科研 Agent 任务"
        : pendingControl?.kind === "resume" ? "恢复科研 Agent 任务"
          : pendingControl?.kind === "retry_node" ? "从指定节点重新执行"
            : "取消科研 Agent 任务"}
      description={pendingControl?.kind === "retry_node"
        ? `确认保留所有已成功上游，并从「${pendingControl.nodeTitle ?? "目标节点"}」开始重新执行？目标与全部下游旧输出、审批检查点会失效。${controlReason.trim() ? ` 原因：${controlReason.trim()}` : ""}`
        : pendingControl?.kind === "pause"
          ? `确认在安全检查点暂停任务？正在执行的节点会停止领取后续工作，刷新后仍保持暂停。${controlReason.trim() ? ` 原因：${controlReason.trim()}` : ""}`
          : pendingControl?.kind === "resume"
            ? "确认从已保存检查点恢复任务？系统会重新排队，并继续遵守原计划与预算。"
            : "确认取消任务？尚未完成的节点会终止，已有检查点保留用于审计。"}
      confirmText={controlBusy ? "正在确认…" : pendingControl?.kind === "pause" ? "确认暂停"
        : pendingControl?.kind === "resume" ? "确认恢复"
          : pendingControl?.kind === "retry_node" ? "确认重跑目标与下游"
            : "确认取消"}
      onConfirm={() => { if (!controlBusy) void executeControl(); }}
      onCancel={() => { if (!controlBusy) setPendingControl(null); }}
    />
    <ConfirmDialog
      open={Boolean(pendingNodeReject)}
      title="拒绝节点并终止本轮任务"
      description={pendingNodeReject
        ? `确认拒绝「${pendingNodeReject.title}」？本轮任务将进入取消终态，节点与下游不会继续执行。理由：${rejectReason.trim()}`
        : undefined}
      confirmText={decidingNodeId ? "正在确认…" : "确认拒绝并终止"}
      onConfirm={() => { if (pendingNodeReject && !decidingNodeId) void decideNode(pendingNodeReject, "reject"); }}
      onCancel={() => { if (!decidingNodeId) setPendingNodeReject(null); }}
    />
    <ConfirmDialog
      open={Boolean(pendingReplanDecision && pendingReplanDecision.runId === selectedId && canControlCurrent)}
      title={pendingReplanDecision?.decision === "approve" ? "批准计划影响范围" : "拒绝计划修订"}
      description={(pendingReplanDecision?.decision === "approve"
        ? `${pendingReplanDecision.replan.operation === "replace" ? "确认纠正全局约束并切换计划版本？" : `确认按 preview sha256:${pendingReplanDecision.replan.previewHash.slice(0, 16)}… 切换计划版本？`}${pendingReplanDecision.replan.scope === "plan" ? "整个计划的所有节点重跑，包括已有结果的节点。" : "已确认且不受影响的节点会复用，直接变化和传递下游会重跑。"}预算继承，已用及预留消耗继续累计，限额不重置；任务仍保持暂停，需显式恢复。`
        : `确认拒绝本次计划修订？候选计划不会绑定到任务，当前暂停任务保持原版本。理由：${replanDecisionReason.trim()}`) + (replanError ? ` ${replanError}` : "")}
      confirmText={replanBusy ? "正在确认…" : pendingReplanDecision?.decision === "approve" ? "确认批准并切换" : "确认拒绝"}
      onConfirm={() => { if (!replanBusy) void decideReplan(); }}
      onCancel={() => { if (!replanBusy) setPendingReplanDecision(null); }}
    />
  </>;
}
