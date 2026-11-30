import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, Sparkles, X } from "lucide-react";
import { TRPCClientError } from "@trpc/client";
import { api } from "@/lib/api";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import "./research-replan-generation.css";

export type ReplanGenerationEligibility = {
  available: boolean;
  active: boolean;
  candidates: Array<{ id: string; version: number; key: string; title: string; outputHash: string }>;
};
export type ReplanGenerationView = {
  id: string; version: number; runVersion: number;
  status: "queued" | "running" | "ready" | "failed" | "cancelled" | "stale";
  targetNode: { id: string; key: string };
  feedback: string | null;
  result: null | {
    proposal: { schemaVersion: 1; actions: string[]; checkpoints: string[]; evidenceKeys: string[] };
    constraint: string;
  };
  replanId: string | null;
  accounting: "not_dispatched" | "unknown" | "verified" | "reconciled";
  errorCategory: string | null; canCancel: boolean;
  createdAt: Date | string; completedAt: Date | string | null;
};
export type ReplanGenerationState = {
  runId: string; busy: boolean; unknown: boolean; replanIds: string[]; refreshingPreviews: boolean;
};
type Props = {
  runId: string; runVersion: number; paused: boolean;
  eligibility: ReplanGenerationEligibility;
  planVersion: { id: string; hash: string } | null;
  canWrite: boolean; disabled: boolean;
  onChanged: (runId: string) => Promise<void>;
  onStateChange: (state: ReplanGenerationState) => void;
};
type GenerationPage = { items: ReplanGenerationView[]; nextCursor: number | null };
type Candidate = ReplanGenerationEligibility["candidates"][number];

const statusText: Record<ReplanGenerationView["status"], string> = {
  queued: "排队中", running: "生成中", ready: "建议已生成", failed: "生成失败", cancelled: "已取消生成", stale: "输入已失效"
};
const accountingText: Record<ReplanGenerationView["accounting"], string> = {
  not_dispatched: "尚未调用模型", unknown: "用量待核对", verified: "用量已记账", reconciled: "已人工记账"
};
const failureText: Record<string, string> = {
  invalid_json: "模型结果格式不完整，本次未生成可审批建议。",
  schema_invalid: "模型建议未符合行动和检查点要求。",
  invalid_evidence: "模型引用了本次资料范围以外的证据。",
  feedback_too_long: "反馈经规范化后超过 200 字，请调整反馈。",
  constraint_too_long: "完整建议超过约束长度上限，本次未保存修订。",
  node_instruction_limit: "目标草稿的要求已达到长度上限。",
  no_change: "生成建议没有形成有效改动。",
  input_changed: "草稿或资料已变化，请核对当前版本。",
  access_revoked: "当前访问权限已变化。",
  cancelled: "生成已取消，主任务保持暂停。",
  budget_exceeded: "当前任务的剩余额度不足。",
  input_too_large: "完整草稿和资料超过本次模型输入上限。",
  lease_expired: "生成未能在本次执行窗口内完成。"
};

function candidateIdentity(candidate: Candidate, plan: Props["planVersion"]) {
  return JSON.stringify([candidate.id, candidate.version, candidate.outputHash, plan?.id, plan?.hash]);
}

function timeText(value: Date | string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间未知" : date.toLocaleString("zh-CN", { hour12: false });
}

export function ResearchReplanGenerationPanel(props: Props) {
  return <GenerationForRun key={props.runId} {...props} />;
}

function GenerationForRun({ runId, runVersion, paused, eligibility, planVersion, canWrite, disabled, onChanged, onStateChange }: Props) {
  const [page, setPage] = useState<GenerationPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [selection, setSelection] = useState("");
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [cancelTarget, setCancelTarget] = useState<ReplanGenerationView | null>(null);
  const [cancelError, setCancelError] = useState("");
  const [refreshingPreviews, setRefreshingPreviews] = useState(false);
  const alive = useRef(false);
  const request = useRef(0);
  const mutationBusy = useRef(false);
  const keys = useRef(new Map<string, string>());
  const notified = useRef("");
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; request.current += 1; };
  }, []);

  const refreshParent = useCallback(async () => {
    try { await onChangedRef.current(runId); return true; }
    catch {
      if (alive.current) setListError("生成记录已保存，但任务与影响预览刷新失败，请刷新生成记录后核对。");
      return false;
    }
  }, [runId]);

  const load = useCallback(async (forceParent = false) => {
    if (mutationBusy.current) return;
    const sequence = ++request.current;
    setLoading(true);
    try {
      const result: GenerationPage = await api.agentRuns.replanGenerations.query({ id: runId, limit: 20 });
      if (!alive.current || sequence !== request.current) return;
      setPage(result);
      setListError("");
      // Job progress does not increment run.version. Refresh linked previews on its own clock.
      const signature = JSON.stringify(result.items.map((job) => [job.id, job.version, job.status, job.replanId, job.accounting]));
      if (signature !== notified.current || forceParent) {
        setRefreshingPreviews(result.items.some((job) => job.replanId !== null));
        if (result.items.length && !await refreshParent()) return;
        if (!alive.current || sequence !== request.current) return;
        notified.current = signature;
        setRefreshingPreviews(false);
      }
    } catch (cause) {
      if (alive.current && sequence === request.current) {
        if (cause instanceof TRPCClientError && ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"].includes(cause.data?.code)) {
          setPage(null);
          setCancelTarget(null);
          notified.current = "";
        }
        setListError("重做建议记录暂时无法读取，请刷新后重试。");
      }
    } finally {
      if (alive.current && sequence === request.current) setLoading(false);
    }
  }, [runId, refreshParent]);

  useEffect(() => { void load(); }, [load, runVersion]);

  const unsettled = Boolean(page?.items.some((job) => job.status === "queued" || job.status === "running" || job.accounting === "unknown"));
  useEffect(() => {
    if (loading || busy || (!paused && !unsettled && !eligibility.active)) return;
    let timer = 0;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(() => void load(), 2_500);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", schedule); };
  }, [load, loading, busy, paused, unsettled, eligibility.active, page]);

  const blocked = busy || unsettled || eligibility.active || page === null || Boolean(listError);
  const activeJob = Boolean(page?.items.some((job) => job.status === "queued" || job.status === "running"));
  const unknown = Boolean(page?.items.some((job) => job.accounting === "unknown"));
  const replanIds = JSON.stringify(page?.items.flatMap((job) => job.replanId ? [job.replanId] : []) ?? []);
  useEffect(() => {
    onStateChange({ runId, busy: busy || activeJob, unknown, replanIds: JSON.parse(replanIds) as string[], refreshingPreviews });
  }, [onStateChange, runId, busy, activeJob, unknown, replanIds, refreshingPreviews]);

  const target = eligibility.candidates.find((candidate) => candidateIdentity(candidate, planVersion) === selection);
  const normalizedFeedback = feedback.normalize("NFKC").trim().replace(/\s+/g, " ");
  const feedbackValid = feedback.length >= 1 && feedback.length <= 200 && normalizedFeedback.length >= 1 && normalizedFeedback.length <= 200;
  const canGenerate = paused && canWrite && eligibility.available && !blocked && !disabled && !loading && Boolean(planVersion && target);

  function keyFor(payload: unknown) {
    const identity = JSON.stringify(payload);
    if (!keys.current.has(identity)) keys.current.set(identity, crypto.randomUUID());
    return keys.current.get(identity)!;
  }

  async function generate(event: FormEvent) {
    event.preventDefault();
    if (!canGenerate || !target || !planVersion || mutationBusy.current) return;
    if (!feedbackValid) { setFormError("请填写 1 至 200 字反馈，规范化后的内容也须在此范围内。"); return; }
    const input = {
      id: runId, nodeId: target.id, expectedRunVersion: runVersion, expectedNodeVersion: target.version,
      expectedPlanVersionId: planVersion.id, expectedPlanContentHash: planVersion.hash,
      expectedDraftOutputHash: target.outputHash, feedback
    };
    const requestKey = keyFor(input);
    mutationBusy.current = true;
    ++request.current;
    setBusy(true); setLoading(false); setFormError(""); setNotice("");
    try {
      const result = await api.agentRuns.generateReplan.mutate({ ...input, requestKey });
      if (!alive.current) return;
      setPage((previous) => ({ items: [result.job, ...(previous?.items ?? []).filter((job) => job.id !== result.job.id)], nextCursor: null }));
      setNotice("已提交重做建议生成，主任务保持暂停。");
      await refreshParent();
    } catch {
      if (alive.current) setFormError("生成请求未能确认，反馈已保留。可刷新记录核对，或以同一内容重试。");
    } finally {
      mutationBusy.current = false;
      if (alive.current) { setBusy(false); void load(); }
    }
  }

  async function cancel() {
    if (!cancelTarget || mutationBusy.current || !canWrite) return;
    const current = page?.items.find((job) => job.id === cancelTarget.id);
    if (!current?.canCancel || current.version !== cancelTarget.version || current.runVersion !== cancelTarget.runVersion || runVersion > current.runVersion) {
      setCancelError("生成状态已变化，请关闭后刷新记录，再核对是否仍可取消。"); return;
    }
    const input = { id: runId, generationId: cancelTarget.id, expectedRunVersion: cancelTarget.runVersion, expectedGenerationVersion: cancelTarget.version };
    const requestKey = keyFor(input);
    mutationBusy.current = true;
    ++request.current;
    setBusy(true); setLoading(false); setCancelError("");
    try {
      const result = await api.agentRuns.cancelReplanGeneration.mutate({ ...input, requestKey });
      if (!alive.current) return;
      setPage((previous) => ({ items: [result.job, ...(previous?.items ?? []).filter((job) => job.id !== result.job.id)], nextCursor: null }));
      setCancelTarget(null);
      setNotice("已取消生成，主任务保持暂停，已发生的模型用量继续记账。");
      await refreshParent();
    } catch {
      if (alive.current) setCancelError("取消请求未能确认，可保留本次请求重试，或关闭后刷新记录核对。");
    } finally {
      mutationBusy.current = false;
      if (alive.current) { setBusy(false); void load(); }
    }
  }

  return <section className="research-replan-generation" aria-label="草稿重做建议">
    <header className="research-replan-generation__header">
      <h3>草稿重做建议</h3>
      <button className="research-replan-generation__icon" type="button" aria-label="刷新生成记录" title="刷新生成记录" disabled={loading || busy} onClick={() => { void load(true); }}>
        <RefreshCw size={16} aria-hidden="true" />
      </button>
    </header>
    <p>模型参考旧稿和反馈形成改进要求。批准后重新起草整篇草稿，不保证保留未指定的段落；主任务须由你恢复。</p>
    {paused && canWrite ? <form noValidate onSubmit={(event) => void generate(event)} className="research-replan-generation__form">
      <label>重做目标草稿
        <select value={target ? selection : ""} disabled={busy || disabled || eligibility.active || unsettled || !eligibility.available} onChange={(event) => { setSelection(event.target.value); setFormError(""); }}>
          <option value="">请选择已完成草稿</option>
          {eligibility.candidates.map((candidate) => <option key={candidate.id} value={candidateIdentity(candidate, planVersion)}>{candidate.title} · {candidate.key}</option>)}
        </select>
      </label>
      {eligibility.available && selection && !target ? <p role="status">所选草稿或计划已变化，请重新选择；反馈已保留。</p> : null}
      <label>重做反馈（1–200 字）
        <textarea maxLength={200} value={feedback} disabled={busy} onChange={(event) => { setFeedback(event.target.value); setFormError(""); }} aria-describedby={`rework-feedback-count-${runId}`} />
      </label>
      <span id={`rework-feedback-count-${runId}`} className="research-replan-generation__meta">{feedback.length}/200 字</span>
      {feedback.length > 0 && normalizedFeedback.length > 200 ? <p className="research-replan-generation__error" role="alert">反馈规范化后超过 200 字，请缩短后提交。</p> : null}
      {!eligibility.available ? <p className="research-replan-generation__meta">当前任务暂不可生成新建议。须在最终复核门暂停，并先处理活动生成、待决定预览及待核对调用。</p> : null}
      <button type="submit" className="btn primary research-replan-generation__action" disabled={!canGenerate || !feedbackValid}>
        <Sparkles size={16} aria-hidden="true" />{busy ? "正在提交…" : "生成重做建议"}
      </button>
    </form> : null}
    {notice ? <p className="research-replan-generation__notice" role="status">{notice}</p> : null}
    {formError ? <p className="research-replan-generation__error" role="alert">{formError}</p> : null}
    {listError ? <p className="research-replan-generation__error" role="alert">{listError}</p> : null}
    {loading && !page ? <p role="status">正在读取生成记录…</p> : null}
    {page?.items.length ? <ol className="research-replan-generation__list" aria-label="重做建议生成记录">
      {page.items.map((job) => <li key={job.id} aria-label={`生成记录 ${job.id}`}>
        <div className="research-replan-generation__row"><b>{statusText[job.status]}</b><span>{accountingText[job.accounting]}</span></div>
        <p className="research-replan-generation__meta">草稿 {job.targetNode.key} · {timeText(job.createdAt)}</p>
        {job.feedback !== null ? <div><b>原始反馈</b><p className="research-replan-generation__text" aria-label="生成原始反馈">{job.feedback}</p></div>
          : <p>当前资料或权限已变化，反馈和派生建议不可显示。</p>}
        {job.feedback !== null && job.result ? <div className="research-replan-generation__result">
          <div><b>改进行动</b><ol aria-label="改进行动">{job.result.proposal.actions.map((action, index) => <li key={index}>{action}</li>)}</ol></div>
          <div><b>检查点</b><ol aria-label="重做检查点">{job.result.proposal.checkpoints.map((checkpoint, index) => <li key={index}>{checkpoint}</li>)}</ol></div>
          <div><b>证据引用</b>{job.result.proposal.evidenceKeys.length ? <ul aria-label="重做证据引用">{job.result.proposal.evidenceKeys.map((key) => <li key={key}>{key}</li>)}</ul> : <p>未指定证据引用。</p>}</div>
          <div><b>完整重做要求</b><p className="research-replan-generation__text" aria-label="完整重做要求">{job.result.constraint}</p></div>
        </div> : null}
        {job.errorCategory ? <p className="research-replan-generation__error">{failureText[job.errorCategory] ?? "本次未能形成有效建议，请核对任务状态及模型调用记录。"}</p> : null}
        {job.accounting === "unknown" ? <p className="research-replan-generation__warning">本次模型用量待核对。调用停止后，可在模型调用与记账中处理；未核对前不能继续生成或恢复任务。</p> : null}
        {job.status === "ready" && job.replanId ? <a className="research-replan-generation__link" href={`#replan-${job.replanId}`}>查看影响预览与审批</a> : null}
        {canWrite && job.canCancel ? <button type="button" className="btn ghost research-replan-generation__action" disabled={busy || loading || Boolean(listError) || job.runVersion < runVersion} onClick={() => { setCancelTarget(job); setCancelError(""); }}>
          <X size={16} aria-hidden="true" />取消本次生成
        </button> : null}
      </li>)}
    </ol> : !loading && !listError ? <p className="research-replan-generation__meta">暂无重做建议生成记录。</p> : null}
    <ConfirmDialog open={Boolean(cancelTarget)} title="取消重做建议生成"
      description={`取消后主任务保持暂停，已发生的模型用量继续记账。${cancelError ? ` ${cancelError}` : ""}`}
      confirmText={busy ? "正在取消…" : "确认取消生成"}
      onConfirm={() => { void cancel(); }} onCancel={() => { if (!mutationBusy.current) { setCancelTarget(null); setCancelError(""); } }} />
  </section>;
}
