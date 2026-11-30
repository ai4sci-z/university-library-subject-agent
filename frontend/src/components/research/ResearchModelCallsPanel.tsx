import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ClipboardCheck, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import "./research-model-calls.css";

type Usage = { inputTokens: number; outputTokens: number; reasoningTokens: number; costMicros: number };
type ModelCall = {
  id: number;
  nodeKey: string;
  purpose?: "node" | "replan_generation";
  generationId?: string | null;
  modelAlias: string;
  status: string;
  accounting: "unknown" | "verified" | "reconciled";
  startedAt: Date | string;
  reserved: Omit<Usage, "reasoningTokens">;
  usage: Usage | null;
  reconciliation: { decision: "receipt" | "reservation"; confirmedAt: string } | null;
  canReconcile: boolean;
};
type CallPage = { items: ModelCall[]; nextCursor: number | null; runVersion: number };
type Reconciliation = {
  id: string; callId: number; expectedRunVersion: number; reference: string; confirmReviewed: true;
} & ({ decision: "reservation"; usage?: never } | { decision: "receipt"; usage: Usage });
type ReviewForm = {
  call: ModelCall;
  runVersion: number;
  decision: "receipt" | "reservation";
  reference: string;
  reviewed: boolean;
  inputTokens: string;
  outputTokens: string;
  reasoningTokens: string;
  costMicros: string;
};
type PanelProps = { runId: string; runVersion: number; refreshRevision?: number; onChanged: (runId: string) => Promise<void> };

const accountingText = { unknown: "待核对", verified: "自动已记账", reconciled: "人工已记账" };
const callStatusText: Record<string, string> = {
  pending: "等待调用", reserved: "已预留", running: "调用中", succeeded: "调用已返回",
  completed: "调用已返回", failed: "调用失败", cancelled: "调用已取消", unknown: "结果未知", timeout: "调用超时"
};
const usageFields = [
  ["inputTokens", "输入 token"], ["outputTokens", "输出 token"],
  ["reasoningTokens", "推理 token"], ["costMicros", "费用（微单位，整数）"]
] as const;

function timeText(value: Date | string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间未知" : date.toLocaleString("zh-CN", { hour12: false });
}

function integerValue(value: string, label: string) {
  const normalized = value.trim();
  const parsed = Number(normalized);
  if (!/^\d+$/.test(normalized) || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${label}须填写 0 至 ${Number.MAX_SAFE_INTEGER} 的整数。`);
  }
  return parsed;
}

function exceedsReservation(usage: Usage, reserved: ModelCall["reserved"]) {
  return usage.inputTokens > reserved.inputTokens || usage.outputTokens > reserved.outputTokens || usage.costMicros > reserved.costMicros;
}

function ReceiptComparison({ form }: { form: ReviewForm }) {
  return <div className="research-model-calls__comparison" aria-label="回执与预留对比">
    <div><b>项目</b><b>原预留</b><b>回执实际</b></div>
    {usageFields.filter(([field]) => field !== "reasoningTokens").map(([field, label]) => {
      if (field === "reasoningTokens") return null;
      const raw = form[field].trim();
      const value = /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
      const over = value !== null && value > form.call.reserved[field];
      return <div key={field} className={over ? "research-model-calls__warning" : undefined}>
        <span>{label}</span><span>{form.call.reserved[field].toLocaleString("zh-CN")}</span>
        <span>{value === null ? "待填写" : value.toLocaleString("zh-CN")}{over ? "（超预留）" : ""}</span>
      </div>;
    })}
    <p className="research-model-calls__warning">实际用量或费用超过任一原预留值时，仍可保存人工记账，但该任务之后不能恢复或重试发送模型请求。</p>
  </div>;
}

function UsageLine({ usage }: { usage: Omit<Usage, "reasoningTokens"> & { reasoningTokens?: number } }) {
  return <span className="research-model-calls__usage">
    <span>输入 {usage.inputTokens.toLocaleString("zh-CN")}</span>
    <span>输出 {usage.outputTokens.toLocaleString("zh-CN")}</span>
    {usage.reasoningTokens !== undefined ? <span>推理 {usage.reasoningTokens.toLocaleString("zh-CN")}</span> : null}
    <span>费用 {usage.costMicros.toLocaleString("zh-CN")} 微单位</span>
  </span>;
}

// A new run owns a new form, request-key history and response lifetime.
export function ResearchModelCallsPanel(props: PanelProps) {
  return <ModelCallsForRun key={props.runId} {...props} />;
}

function ModelCallsForRun({ runId, runVersion, refreshRevision, onChanged }: PanelProps) {
  const [page, setPage] = useState<CallPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState("");
  const [notice, setNotice] = useState("");
  const [form, setForm] = useState<ReviewForm | null>(null);
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const alive = useRef(false);
  const listRequest = useRef(0);
  const loadedPageVersion = useRef<number | undefined>(undefined);
  loadedPageVersion.current = page?.runVersion;
  const submissionBusy = useRef(false);
  const formErrorRef = useRef<HTMLParagraphElement>(null);
  const lastAttempt = useRef<{ payload: string; requestKey: string } | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; listRequest.current += 1; };
  }, []);

  useEffect(() => { if (formError) formErrorRef.current?.scrollIntoView({ block: "nearest" }); }, [formError]);

  const load = useCallback(async (afterId?: number, minimumItems = 10) => {
    const request = ++listRequest.current;
    setLoading(true);
    setListError("");
    try {
      const firstQuery = { id: runId, limit: Math.min(minimumItems, 50), ...(afterId === undefined ? {} : { afterId }) };
      let result: CallPage = await api.agentRuns.modelCalls.query(firstQuery);
      if (!alive.current || request !== listRequest.current) return;
      let append = afterId !== undefined;
      if (append && result.runVersion !== loadedPageVersion.current) {
        // Rows from an older version must never acquire the new page's CAS version.
        result = await api.agentRuns.modelCalls.query({ id: runId, limit: 10 });
        append = false;
      }
      while (afterId === undefined && result.items.length < minimumItems && result.nextCursor !== null) {
        if (!alive.current || request !== listRequest.current) return;
        const next: CallPage = await api.agentRuns.modelCalls.query({ id: runId, afterId: result.nextCursor, limit: Math.min(minimumItems - result.items.length, 50) });
        if (next.runVersion !== result.runVersion) {
          result = await api.agentRuns.modelCalls.query(firstQuery);
          break;
        }
        result = { ...next, items: [...result.items, ...next.items] };
      }
      if (!alive.current || request !== listRequest.current) return;
      setPage((previous) => append && previous?.runVersion === result.runVersion ? {
        ...result,
        items: [...previous.items, ...result.items.filter((item) => !previous.items.some((row) => row.id === item.id))]
      } : result);
    } catch {
      if (alive.current && request === listRequest.current) setListError("模型调用记录暂时无法读取，请刷新调用记录后重试。");
    } finally {
      if (alive.current && request === listRequest.current) setLoading(false);
    }
  }, [runId]);

  useEffect(() => { void load(); }, [load, runVersion, refreshRevision]);

  useEffect(() => {
    if (loading || !page?.items.some((call) => call.accounting === "unknown")) return;
    let timer = 0;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(() => void load(undefined, Math.max(10, page.items.length)), 5_000);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", schedule); };
  }, [load, loading, page]);

  function openReview(call: ModelCall) {
    if (!page || loading || listError || !call.canReconcile || page.runVersion < runVersion) return;
    setForm({ call, runVersion: page.runVersion, decision: "reservation", reference: "", reviewed: false,
      inputTokens: "", outputTokens: "", reasoningTokens: "", costMicros: "" });
    setFormError("");
    setNotice("");
  }

  function updateForm(update: Partial<ReviewForm>) {
    setForm((value) => value ? { ...value, ...update } : value);
    setFormError("");
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form || submissionBusy.current) return;
    let payload: Reconciliation;
    try {
      const reference = form.reference.trim();
      if (reference.length < 3 || reference.length > 160) throw new Error("请填写 3 至 160 字的账单或工单定位说明。");
      if (/[\u0000-\u001f\u007f]/.test(reference)) throw new Error("定位说明不能包含控制字符。");
      if (!form.reviewed) throw new Error("请先勾选确认已核对本次调用与记账依据。");
      const base = { id: runId, callId: form.call.id, expectedRunVersion: form.runVersion, reference, confirmReviewed: true as const };
      payload = form.decision === "reservation" ? { ...base, decision: "reservation" } : {
        ...base, decision: "receipt", usage: {
          inputTokens: integerValue(form.inputTokens, "输入 token"),
          outputTokens: integerValue(form.outputTokens, "输出 token"),
          reasoningTokens: integerValue(form.reasoningTokens, "推理 token"),
          costMicros: integerValue(form.costMicros, "费用（微单位）")
        }
      };
      if (payload.decision === "receipt" && payload.usage.reasoningTokens > payload.usage.outputTokens) throw new Error("推理 token 不能超过输出 token。");
      if (payload.decision === "receipt" && !Number.isSafeInteger(payload.usage.inputTokens + payload.usage.outputTokens)) throw new Error("输入与输出 token 合计超出可精确记账范围。");
    } catch (cause) {
      setFormError(cause instanceof Error ? cause.message : "请核对表单后重试。");
      return;
    }
    const identity = JSON.stringify(payload);
    if (lastAttempt.current?.payload !== identity) lastAttempt.current = { payload: identity, requestKey: crypto.randomUUID() };
    submissionBusy.current = true;
    setSubmitting(true);
    setFormError("");
    try {
      await api.agentRuns.reconcileModelCall.mutate({ ...payload, requestKey: lastAttempt.current.requestKey });
    } catch (cause) {
      if (alive.current) setFormError(cause instanceof Error ? cause.message : "记账结果未能确认，可保留本次内容重试。");
      return;
    } finally {
      submissionBusy.current = false;
      if (alive.current) setSubmitting(false);
    }
    if (!alive.current) return;
    setForm(null);
    lastAttempt.current = null;
    setNotice(payload.decision === "receipt" && exceedsReservation(payload.usage, form.call.reserved)
      ? "人工记账已保存，实际用量或费用超出原预留。该任务之后不能恢复或重试发送模型请求；本次未重发模型，也未恢复正文。"
      : form.call.purpose === "replan_generation"
        ? "重做方案生成人工记账已保存，不代表建议生成成功，正文未恢复。核对任务状态后，可提交新的生成请求或显式恢复主任务。"
        : "人工记账已保存，不代表任务成功，正文未恢复。核对完待确认调用后，可通过“从此节点重试”显式继续。");
    void load();
    try {
      await onChanged(runId);
    } catch {
      if (alive.current) setListError("人工记账已保存，但任务状态刷新失败，请刷新最近任务后核对。");
    }
  }

  return <section className="research-model-calls" aria-label="模型调用与人工对账">
    <header className="research-model-calls__header">
      <h3>模型调用与记账</h3>
      <button type="button" className="research-model-calls__icon" aria-label="刷新调用记录" title="刷新调用记录" disabled={loading} onClick={() => void load()}>
        <RefreshCw size={16} aria-hidden="true" />
      </button>
    </header>
    {page?.items.some((call) => call.accounting === "unknown") ? <p className="research-model-calls__warning">有调用用量待核对，继续执行前须先完成人工对账。</p> : null}
    {notice ? <p className="research-model-calls__notice" role="status">{notice}</p> : null}
    {listError ? <p className="research-model-calls__error" role="alert">{listError}</p> : null}
    {loading ? <p role="status">正在读取调用记录…</p> : null}
    {page?.items.length ? <ol className="research-model-calls__list" aria-label="模型调用列表" aria-busy={loading}>
      {page.items.map((call) => <li key={call.id} aria-label={`模型调用 ${call.id}`}>
        <div className="research-model-calls__row">
          <b>{call.modelAlias}</b>
          <span className={`research-model-calls__accounting research-model-calls__accounting--${call.accounting}`}>{accountingText[call.accounting]}</span>
        </div>
        <div className="research-model-calls__meta">调用 #{call.id} · {call.purpose === "replan_generation" ? "重做方案生成 · 目标草稿" : "节点"} {call.nodeKey} · {callStatusText[call.status] ?? call.status}</div>
        <time className="research-model-calls__meta">{timeText(call.startedAt)}</time>
        <div className="research-model-calls__amount"><b>预留</b><UsageLine usage={call.reserved} /></div>
        {call.usage ? <div className="research-model-calls__amount"><b>已记账</b><UsageLine usage={call.usage} /></div>
          : <p className="research-model-calls__meta">实际用量尚未确认，当前保留预留额度。</p>}
        {call.reconciliation ? <p className="research-model-calls__meta">人工确认：{call.reconciliation.decision === "receipt" ? "按已核对回执记账" : "保留预留全额"} · {timeText(call.reconciliation.confirmedAt)}</p> : null}
        {call.usage && exceedsReservation(call.usage, call.reserved) ? <p className="research-model-calls__warning">已记账用量或费用超出原预留；该任务不能恢复或重试发送模型请求。</p> : null}
        {call.accounting === "unknown" ? call.canReconcile ? <button type="button" className="btn ghost research-model-calls__action" disabled={loading || Boolean(listError) || !page || page.runVersion < runVersion || submitting} onClick={() => openReview(call)}>
          <ClipboardCheck size={16} aria-hidden="true" />人工对账
        </button> : <p className="research-model-calls__meta">当前仅可查看。人工对账须具备项目写权限，任务已暂停、失败或取消，且调用已停止并超过原超时窗口。</p> : null}
      </li>)}
    </ol> : !loading && !listError ? <p>暂无模型调用记录。</p> : null}
    {page?.nextCursor !== null && page?.nextCursor !== undefined ? <button type="button" className="btn ghost research-model-calls__action" disabled={loading} onClick={() => void load(page.nextCursor ?? undefined)}>
      <ChevronDown size={16} aria-hidden="true" />加载更多调用
    </button> : null}
    <ResponsiveFormDialog
      open={Boolean(form)}
      title="人工核对模型调用"
      description="本次只调整用量记账，不代表任务成功，不重发模型请求或恢复正文。"
      onClose={() => { if (!submissionBusy.current) setForm(null); }}
      dismissible={!submitting}
      onSubmit={(event) => void submit(event)}
      formClassName="research-model-calls__form"
      bodyClassName="research-model-calls__form-body"
      actions={<>
        <button className="btn ghost" type="button" disabled={submitting} onClick={() => setForm(null)}>取消</button>
        <button className="btn primary" type="submit" disabled={submitting || !form?.reviewed}><Check size={16} aria-hidden="true" />{submitting ? "正在记账…" : "确认人工记账"}</button>
      </>}
    >
      {form ? <>
        <p className="research-model-calls__identity">调用 #{form.call.id} · {form.call.modelAlias}<br />{form.call.purpose === "replan_generation" ? "重做方案生成 · 目标草稿" : "节点"} {form.call.nodeKey} · {timeText(form.call.startedAt)}</p>
        <div className="research-model-calls__amount"><b>预留全额</b><UsageLine usage={form.call.reserved} /></div>
        {Math.max(runVersion, page?.runVersion ?? 0) !== form.runVersion ? <p className="research-model-calls__warning">任务版本已变化，本次仍按打开时版本提交。若发生版本冲突，请保留核对依据，关闭后重新核对。</p> : null}
        <fieldset disabled={submitting} className="research-model-calls__decisions">
          <legend>记账依据</legend>
          <label><input type="radio" name="reconciliation-decision" checked={form.decision === "reservation"} onChange={() => updateForm({ decision: "reservation", reviewed: false })} />保留预留全额</label>
          <label><input type="radio" name="reconciliation-decision" checked={form.decision === "receipt"} onChange={() => updateForm({ decision: "receipt", reviewed: false })} />按已核对回执记账</label>
        </fieldset>
        {form.decision === "receipt" ? <div className="research-model-calls__fields">
          {usageFields.map(([field, label]) => <label key={field}>{label}
            <input type="text" inputMode="numeric" autoComplete="off" value={form[field]} disabled={submitting} onChange={(event) => updateForm({ [field]: event.target.value, reviewed: false })} />
          </label>)}
          <p>费用沿用任务账本币种；1 微单位 = 百万分之一货币单位。推理 token 单独填写，不重复加到输出 token。</p>
          <ReceiptComparison form={form} />
        </div> : <p>按本次调用预留的输入、输出 token 与费用全额记账。</p>}
        <label className="research-model-calls__reference">账单或工单定位说明（3–160 字）
          <input type="text" autoComplete="off" maxLength={160} value={form.reference} disabled={submitting} onChange={(event) => updateForm({ reference: event.target.value, reviewed: false })} />
        </label>
        <p>定位说明仅保存校验指纹，不回显原文。请在原账单或工单中保留核对依据。</p>
        <label className="research-model-calls__reviewed"><input type="checkbox" checked={form.reviewed} disabled={submitting} onChange={(event) => updateForm({ reviewed: event.target.checked })} />我已核对本次调用与记账依据，理解人工记账不代表任务成功。</label>
        {formError ? <p ref={formErrorRef} className="research-model-calls__error" role="alert">{formError}</p> : null}
      </> : null}
    </ResponsiveFormDialog>
  </section>;
}
