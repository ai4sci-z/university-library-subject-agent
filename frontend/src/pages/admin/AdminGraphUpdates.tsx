import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import { Link, useSearchParams } from "react-router";
import { AlertCircle, CalendarClock, Check, CheckCircle2, ChevronLeft, ChevronRight, Clock3, Download, Eye, LoaderCircle, Network, Pause, Play, Plus, RefreshCw, RotateCcw, X } from "lucide-react";
import { api, canUseApi } from "@/lib/api";
import "./AdminMetadataImports.css";
import "./AdminGraphUpdates.css";

type Contract = Awaited<ReturnType<typeof api.graphUpdates.contract.query>>;
type Detail = Awaited<ReturnType<typeof api.graphUpdates.get.query>>;
type Task = Detail["task"];
type Run = Detail["runs"][number];
type CreateInput = Parameters<typeof api.graphUpdates.create.mutate>[0];
type Operation = { kind: "schedule"; task: Task } | { kind: "cancel" | "retry"; run: Run };
const PAGE_SIZE = 10;
const LIST_KEY = "graph-update-tasks";
const DETAIL_KEY = "graph-update-detail";
const STATUS = { queued: "排队中", running: "运行中", succeeded: "已成功", failed: "已失败", cancelled: "已取消" };
const SOURCE_LABELS: Record<string, string> = { resources: "学科资源", experts: "专家学者", subject_databases: "期刊与数据库", events: "学术活动", frontier_news: "前沿动态" };
const CHECK_LABELS: Record<string, string> = {
  unique_nodes: "节点唯一性", unique_relationships: "关系唯一性", relationship_endpoints: "关系端点",
  node_labels: "节点名称", relationship_labels: "关系标识", finite_node_values: "节点数值", finite_relationship_values: "关系数值"
};
const RUN_ERRORS: Record<string, string> = {
  actor_unavailable: "执行账号已失去管理员权限，请由管理员重试本次执行。",
  graph_busy: "图谱正在更新，本次执行未完成，请稍后重试。",
  validation_failed: "图谱数据校验失败，请检查来源数据后重试。",
  execution_timeout: "本次图谱更新超时，请稍后重试。",
  recovery_exhausted: "本次执行恢复次数已达上限，请重试或创建新任务。",
  lease_lost: "本次执行已中断，请刷新确认状态后重试。"
};

function errorCode(error: unknown) { return error instanceof TRPCClientError ? error.data?.code : undefined; }
function errorMessage(error: unknown, fallback: string) {
  switch (errorCode(error)) {
    case "UNAUTHORIZED": return "登录已失效，请重新登录后继续。";
    case "FORBIDDEN": return "当前账号没有图谱更新任务管理权限。";
    case "NOT_FOUND": return "任务或执行记录不存在，请刷新列表。";
    case "CONFLICT": return "任务状态已变化或已有重试记录，请刷新后核对。";
    case "BAD_REQUEST": return "操作未完成，请核对执行时间、周期和当前任务状态。";
    case "TOO_MANY_REQUESTS": return "任务队列已满或操作过于频繁，请稍后再试。";
    default: return fallback;
  }
}
function formatTime(value: string | Date | null) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间不可用" : new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).format(date);
}
function beijingInput(time: number) { return new Date(time + 8 * 60 * 60_000).toISOString().slice(0, 19); }
function scheduleLabel(task: Task) { return task.trigger === "manual" ? "手动执行" : task.repeatMinutes ? `每 ${task.repeatMinutes} 分钟` : "单次定时"; }
function scheduleState(task: Task) { return task.trigger === "manual" ? "手动任务" : task.enabled ? "调度中" : task.nextRunAt ? "已暂停" : "调度已结束"; }
function canToggle(task: Task) { return task.trigger === "scheduled" && task.nextRunAt !== null; }
function Failure({ message, onRetry, busy = false }: { message: string; onRetry?: () => void; busy?: boolean }) {
  return <div className="mi-notice mi-notice--error" role="alert"><AlertCircle size={18} aria-hidden="true" /><p>{message}</p>
    {onRetry && <button type="button" className="outline-btn" disabled={busy} onClick={onRetry}><RefreshCw size={16} aria-hidden="true" />重试加载</button>}
  </div>;
}
function Status({ status }: { status: Run["status"] }) {
  const Icon = status === "running" ? LoaderCircle : status === "succeeded" ? CheckCircle2 : status === "failed" ? AlertCircle : status === "cancelled" ? X : Clock3;
  return <span className={`mi-status gu-status--${status}`}><Icon size={15} className={status === "running" ? "mi-spinning" : undefined} aria-hidden="true" />{STATUS[status]}</span>;
}
function Pagination({ page, total, busy, label, onChange }: { page: number; total: number; busy: boolean; label: string; onChange: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return <nav className="mi-pagination" aria-label={label}><span>共 {total} 条 · 第 {page} / {pages} 页</span><div className="mi-actions">
    <button type="button" className="outline-btn" disabled={page <= 1 || busy} onClick={() => onChange(page - 1)}><ChevronLeft size={16} aria-hidden="true" />上一页</button>
    <button type="button" className="outline-btn" disabled={page >= pages || busy} onClick={() => onChange(page + 1)}>下一页<ChevronRight size={16} aria-hidden="true" /></button>
  </div></nav>;
}

function CreateForm({ contract, busy, error, onSubmit }: { contract: Contract; busy: boolean; error: unknown; onSubmit: (input: CreateInput) => void }) {
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"full" | "incremental">("incremental");
  const [schedule, setSchedule] = useState("manual");
  const [runAt, setRunAt] = useState(() => beijingInput(Date.now() + 15 * 60_000));
  const [repeatMinutes, setRepeatMinutes] = useState("15");
  const [validation, setValidation] = useState("");
  const [pending, setPending] = useState<CreateInput | null>(null);
  const request = useRef<{ value: string; key: string } | null>(null);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!name.trim() || name.trim().length > 120 || /[\u0000-\u001f\u007f]/.test(name)) { setValidation("任务名称须为 1 到 120 个字符，不能含控制字符。"); return; }
    // datetime-local has no timezone; always interpret its wall clock as UTC+08:00.
    const date = new Date(`${runAt}+08:00`);
    if (schedule !== "manual" && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(runAt) || !Number.isFinite(date.getTime()) || beijingInput(date.getTime()).slice(0, runAt.length) !== runAt || date.getTime() <= Date.now())) {
      setValidation("请填写晚于当前时间的北京时间。"); return;
    }
    const repeat = Number(repeatMinutes);
    if (schedule === "repeat" && (!Number.isInteger(repeat) || repeat < contract.minRepeatMinutes || repeat > contract.maxRepeatMinutes)) {
      setValidation(`执行周期须为 ${contract.minRepeatMinutes} 到 ${contract.maxRepeatMinutes} 分钟之间的整数。`); return;
    }
    const input = { name: name.trim(), mode, trigger: schedule === "manual" ? "manual" as const : "scheduled" as const,
      ...(schedule !== "manual" ? { runAt: date.toISOString() } : {}), ...(schedule === "repeat" ? { repeatMinutes: repeat } : {}) };
    const value = JSON.stringify(input);
    if (request.current?.value !== value) request.current = { value, key: crypto.randomUUID() };
    setValidation(""); setPending({ ...input, requestKey: request.current.key });
  }
  return <form onSubmit={submit} noValidate aria-label="创建图谱更新任务" aria-busy={busy}>
    <fieldset className="mi-form-fields" disabled={busy || pending !== null}><legend className="mi-sr-only">任务配置</legend>
      <div className="mi-form-grid">
        <label className="mi-field"><span>任务名称</span><input value={name} maxLength={120} autoComplete="off" onChange={(event) => setName(event.target.value)} /></label>
        <fieldset className="gu-modes"><legend>更新方式</legend><div className="gu-segments">
          {([['incremental', '增量更新'], ['full', '全量更新']] as const).map(([value, label]) => <label key={value}><input type="radio" name="update-mode" value={value} checked={mode === value} onChange={() => setMode(value)} /><span>{label}</span></label>)}
        </div></fieldset>
        <label className="mi-field"><span id="gu-schedule-label">执行计划</span><select aria-labelledby="gu-schedule-label" value={schedule} onChange={(event) => setSchedule(event.target.value)}><option value="manual">手动执行</option><option value="once">单次定时</option><option value="repeat">固定分钟周期</option></select></label>
        {schedule !== "manual" && <label className="mi-field"><span id="gu-time-label">{schedule === "repeat" ? "首次执行时间" : "执行时间"}（北京时间）</span><input type="datetime-local" step={1} value={runAt} onChange={(event) => setRunAt(event.target.value)} aria-labelledby="gu-time-label" aria-describedby="gu-timezone" /><small id="gu-timezone">固定 UTC+08:00（Asia/Shanghai）</small></label>}
        {schedule === "repeat" && <><label className="mi-field"><span id="gu-repeat-label">执行周期（分钟）</span><input type="number" inputMode="numeric" min={contract.minRepeatMinutes} max={contract.maxRepeatMinutes} step={1} value={repeatMinutes} onChange={(event) => setRepeatMinutes(event.target.value)} aria-labelledby="gu-repeat-label" aria-describedby="gu-repeat-limit" /><small id="gu-repeat-limit">最短 {contract.minRepeatMinutes} 分钟，最长 {contract.maxRepeatMinutes} 分钟。</small></label>
          <label className="mi-field"><span id="gu-preset-label">常用周期</span><select aria-labelledby="gu-preset-label" value={["15", "60", "1440"].includes(repeatMinutes) ? repeatMinutes : "custom"} onChange={(event) => { if (event.target.value !== "custom") setRepeatMinutes(event.target.value); }}><option value="15">每 15 分钟</option><option value="60">每小时</option><option value="1440">每天</option><option value="custom">自定义分钟</option></select></label></>}
      </div>
    </fieldset>
    <p className="mi-muted gu-form-note">任务配置创建后不可编辑。修改计划请暂停原任务后新建。</p>
    {validation && <Failure message={validation} />}
    {error != null && <Failure message={errorMessage(error, "创建请求未完成，请刷新任务列表核对，或用原配置重新确认。")} />}
    {pending ? <div className="mi-confirm" role="group" aria-label="确认创建任务">
      <p>确认创建“{pending.name}”，{pending.mode === "full" ? "全量更新" : "增量更新"}，{pending.trigger === "manual" ? "立即排队执行" : `${formatTime(pending.runAt!)}（北京时间）${pending.repeatMinutes ? `起每 ${pending.repeatMinutes} 分钟执行` : "执行一次"}`}？</p>
      <div className="mi-actions"><button type="button" className="btn primary" disabled={busy} onClick={() => {
        if (pending.runAt && Date.parse(pending.runAt) <= Date.now()) { setPending(null); setValidation("执行时间已过，请重新设置北京时间。"); return; }
        onSubmit(pending);
      }}>{busy ? <LoaderCircle size={16} className="mi-spinning" aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}{busy ? "正在创建…" : "确认创建"}</button>
        <button type="button" className="outline-btn" disabled={busy} onClick={() => setPending(null)}><X size={16} aria-hidden="true" />返回修改</button></div>
    </div> : <div className="mi-actions mi-submit"><button type="submit" className="btn primary" disabled={busy}><Plus size={17} aria-hidden="true" />创建任务</button></div>}
  </form>;
}

function ValidationDetails({ report, expanded = false }: { report: Pick<NonNullable<Run["result"]>["updateReport"], "sourceCounts" | "validation">; expanded?: boolean }) {
  return <details className="mi-disclosure" open={expanded}><summary>来源计数与校验结果（{report.validation.valid ? "通过" : "未通过"}）</summary>
    <p className="mi-muted">来源计数为原始记录总量，已处理为本次符合纳入条件的记录数。</p>
    <dl className="mi-facts">{Object.entries(report.sourceCounts).map(([source, count]) => <div key={source}><dt>{SOURCE_LABELS[source] ?? source}</dt><dd>{count}</dd></div>)}</dl>
    <ul className="gu-checks">{report.validation.checks.map((check) => <li key={check.key}>{check.passed ? <CheckCircle2 size={16} aria-hidden="true" /> : <AlertCircle size={16} aria-hidden="true" />}<span>{CHECK_LABELS[check.key] ?? "图谱一致性"}：{check.passed ? "通过" : "未通过"}，异常 {check.count} 项</span></li>)}</ul>
  </details>;
}

function RunReport({ run }: { run: Run }) {
  const result = run.result;
  const report = result?.updateReport;
  const diagnostic = run.status === "failed" ? run.failureReport : null;
  return <>
    <dl className="mi-facts">
      <div><dt>计划时间（北京时间）</dt><dd>{formatTime(run.scheduledFor)}</dd></div><div><dt>图谱版本</dt><dd>{run.graphVersion ?? "—"}</dd></div>
      <div><dt>开始时间（北京时间）</dt><dd>{formatTime(run.startedAt)}</dd></div><div><dt>结束时间（北京时间）</dt><dd>{formatTime(run.finishedAt)}</dd></div>
      <div><dt>执行尝试</dt><dd>{run.attempts} 次</dd></div><div><dt>重试关联</dt><dd>{run.retryOfId ? `重试自 #${run.retryOfId} · 第 ${run.retryNumber} 次重试` : "首次执行"}</dd></div>
    </dl>
    {run.status === "failed" && <Failure message={RUN_ERRORS[run.errorCode ?? ""] ?? "本次图谱更新失败，未发布新的图谱。可重试；若仍失败，请联系管理员检查。"} />}
    {diagnostic && <section aria-label="失败校验报告">
      <dl className="mi-counts gu-diagnostic-counts" aria-label="失败校验计数"><div><dt>已处理</dt><dd>{diagnostic.processedCount ?? "未确定"}</dd></div><div><dt>未通过检查</dt><dd>{diagnostic.violationCount} 项</dd></div></dl>
      <p className="mi-muted">按未通过的检查类别计数，不代表失败源记录数。</p>
      <ValidationDetails report={diagnostic} expanded />
    </section>}
    {run.status === "queued" && <p className="mi-empty" role="status">等待执行，可独立取消本次排队。</p>}
    {run.status === "running" && <p className="mi-notice mi-notice--info" role="status"><LoaderCircle size={18} className="mi-spinning" aria-hidden="true" />正在更新图谱，完成后显示报告。</p>}
    {run.status === "cancelled" && <p className="mi-empty">本次执行已取消。</p>}
    {result && report && <>
      <p className={`mi-notice mi-notice--${report.validation.valid ? "success" : "error"}`} role="status"><CheckCircle2 size={18} aria-hidden="true" />{result.status === "noop" ? "更新完成，未发现变化，图谱版本保持不变。" : report.changes.changed ? "更新完成，已发布图谱变化。" : "更新完成，数据无变化，已完成全量构建。"}</p>
      <dl className="mi-counts" aria-label="执行计数"><div><dt>已处理</dt><dd>{report.processedCount}</dd></div><div><dt>失败</dt><dd>{report.failedCount}</dd></div><div><dt>节点总数</dt><dd>{result.nodeCount}</dd></div><div><dt>关系总数（含双向）</dt><dd>{result.edgeCount}</dd></div></dl>
      <p className="mi-muted">以下关系差异按去重后的关系计数。</p>
      <div className="mi-table-scroll gu-diff" role="region" aria-label="图谱差异" tabIndex={0}><table><thead><tr><th scope="col">变化</th><th scope="col">新增</th><th scope="col">更新</th><th scope="col">删除</th></tr></thead><tbody>
        {([['nodes', '节点'], ['edges', '关系']] as const).map(([key, label]) => <tr key={key}><th scope="row">{label}</th><td>{report.changes[key].added}</td><td>{report.changes[key].updated}</td><td>{report.changes[key].deleted}</td></tr>)}
      </tbody></table></div>
      <ValidationDetails report={report} />
    </>}
  </>;
}

export function AdminGraphUpdates() {
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const value = params.get("task");
  const selectedId = value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
  const [page, setPage] = useState(1);
  const [runPage, setRunPage] = useState(1);
  const [reportId, setReportId] = useState<number | null>(null);
  const [formVersion, setFormVersion] = useState(0);
  const [formOpen, setFormOpen] = useState(selectedId === null);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [accessError, setAccessError] = useState<unknown>(null);
  const retryKeys = useRef(new Map<number, string>());
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const online = canUseApi();
  const enabled = online && !accessError;
  const contract = useQuery({ queryKey: ["graph-update-contract"], queryFn: () => api.graphUpdates.contract.query(), enabled, retry: false });
  const tasks = useQuery({ queryKey: [LIST_KEY, page], queryFn: () => api.graphUpdates.list.query({ page, pageSize: PAGE_SIZE }), enabled, retry: false, refetchInterval: 5000 });
  const detail = useQuery({ queryKey: [DETAIL_KEY, selectedId, runPage], queryFn: () => api.graphUpdates.get.query({ id: selectedId!, page: runPage, pageSize: PAGE_SIZE }), enabled: enabled && selectedId !== null, retry: false, refetchInterval: 5000 });
  function refresh() {
    void client.invalidateQueries({ queryKey: [LIST_KEY] });
    void client.invalidateQueries({ queryKey: [DETAIL_KEY] });
  }
  function selectTask(id: number) {
    setRunPage(1); setReportId(null); setOperation(null);
    setParams((current) => { const next = new URLSearchParams(current); next.set("task", String(id)); return next; });
  }
  const create = useMutation({ mutationFn: (input: CreateInput) => api.graphUpdates.create.mutate(input), retry: false,
    onSuccess: (task) => { selectTask(task.id); setPage(1); setFormVersion((current) => current + 1); setFormOpen(false); refresh(); }
  });
  const change = useMutation({ mutationFn: async (action: Operation) => {
    if (action.kind === "schedule") return api.graphUpdates.setEnabled.mutate({ id: action.task.id, enabled: !action.task.enabled });
    if (action.kind === "cancel") return api.graphUpdates.cancel.mutate({ runId: action.run.id });
    let requestKey = retryKeys.current.get(action.run.id);
    if (!requestKey) { requestKey = crypto.randomUUID(); retryKeys.current.set(action.run.id, requestKey); }
    return api.graphUpdates.retry.mutate({ runId: action.run.id, requestKey });
  }, retry: false, onSuccess: (_result, action) => { setOperation(null); if (action.kind === "retry") { setRunPage(1); setReportId(null); } refresh(); }, onError: () => refresh() });
  const download = useMutation({ mutationFn: async ({ runId, format }: { runId: number; format: "csv" | "json" }) => {
    const output = await api.graphUpdates.exportRun.query({ runId, format });
    const url = URL.createObjectURL(new Blob([output.content], { type: output.mimeType }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = output.filename; document.body.append(anchor);
    try { anchor.click(); } finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
  }, retry: false });
  const denied = [contract.error, tasks.error, detail.error, create.error, change.error, download.error].find((error) => ["UNAUTHORIZED", "FORBIDDEN"].includes(errorCode(error)));
  useEffect(() => { if (denied) setAccessError(denied); }, [denied]);
  useEffect(() => { setRunPage(1); setReportId(null); setOperation(null); }, [selectedId]);
  useEffect(() => { if (detail.data?.task.id === selectedId) { detailHeading.current?.focus({ preventScroll: true }); detailHeading.current?.scrollIntoView({ block: "start" }); } }, [selectedId, detail.data?.task.id]);
  const busy = create.isPending || change.isPending;
  const selected = detail.data;
  const report = selected?.runs.find((run) => run.id === reportId) ?? (reportId === null ? selected?.runs[0] : undefined);
  const task = selected?.task;
  const relatedChange = change.variables?.kind === "schedule" ? change.variables.task.id === selectedId : change.variables?.run.taskId === selectedId;
  if (accessError || denied) return <section className="metadata-imports graph-updates"><h1>图谱更新任务</h1><Failure message={errorMessage(accessError || denied, "权限已失效。")} /><Link className="outline-btn" to="/login?role=admin&returnTo=%2Fadmin%2Fgraph-updates">重新登录</Link></section>;
  return <section className="metadata-imports graph-updates">
    <header className="admin-top mi-top"><div><span>图谱管理</span><h1>图谱更新任务</h1><p className="mi-muted">从学科资源、专家、期刊、学术活动和前沿动态生成图谱。所有时间均为北京时间。</p></div>
      <button type="button" className="outline-btn" disabled={!enabled || busy} aria-expanded={formOpen} aria-controls="gu-create" onClick={() => setFormOpen((open) => !open)}>{formOpen ? <X size={16} aria-hidden="true" /> : <Plus size={16} aria-hidden="true" />}{formOpen ? "收起创建" : "新建任务"}</button>
    </header>
    {!online && <Failure message="图谱更新任务需要连接本地服务。" />}
    {formOpen && <section id="gu-create" className="mi-section" aria-labelledby="gu-create-title"><div className="mi-section-head"><h2 id="gu-create-title"><CalendarClock size={19} aria-hidden="true" />新建任务</h2></div>
      {contract.isLoading && <p className="mi-empty" role="status">正在加载任务配置…</p>}
      {contract.isError && <Failure message={errorMessage(contract.error, "任务配置加载失败。")} busy={contract.isFetching} onRetry={() => void contract.refetch()} />}
      {contract.data && !contract.isError && <CreateForm key={formVersion} contract={contract.data} busy={busy} error={create.error} onSubmit={(input) => create.mutate(input)} />}
    </section>}
    <section className="mi-section" aria-labelledby="gu-tasks-title" aria-busy={tasks.isFetching}>
      <div className="mi-section-head"><h2 id="gu-tasks-title">任务列表</h2><button type="button" className="outline-btn" disabled={!enabled || busy || tasks.isFetching} onClick={() => void tasks.refetch()}><RefreshCw size={16} aria-hidden="true" />刷新任务</button></div>
      {tasks.isLoading && <p className="mi-empty" role="status">正在加载任务…</p>}
      {tasks.isError && <Failure message={errorMessage(tasks.error, "任务列表加载失败。")} busy={tasks.isFetching} onRetry={() => void tasks.refetch()} />}
      {tasks.data && !tasks.isError && <>{tasks.data.items.length ? <div className="mi-table-scroll" role="region" aria-label="图谱任务列表" tabIndex={0}><table className="gu-task-table"><thead><tr><th scope="col">任务 / 方式</th><th scope="col">执行计划</th><th scope="col">调度状态</th><th scope="col">下次执行（北京时间）</th><th scope="col">操作</th></tr></thead><tbody>
        {tasks.data.items.map((item) => <tr key={item.id} aria-selected={item.id === selectedId}><td><strong>#{item.id} {item.name}</strong><small>{item.mode === "full" ? "全量更新" : "增量更新"}</small></td><td>{scheduleLabel(item)}</td><td>{scheduleState(item)}</td><td>{formatTime(item.nextRunAt)}</td><td><button type="button" className="outline-btn" disabled={busy} aria-label={`查看任务 ${item.id}`} onClick={() => selectTask(item.id)}><Eye size={16} aria-hidden="true" />查看</button></td></tr>)}
      </tbody></table></div> : <p className="mi-empty">{tasks.data.total ? "本页暂无任务，请返回上一页。" : "暂无图谱更新任务。"}</p>}
        <Pagination page={page} total={tasks.data.total} busy={busy || tasks.isFetching} label="任务列表分页" onChange={setPage} /></>}
    </section>
    <section className="mi-section" aria-labelledby="gu-detail-title" aria-busy={detail.isFetching}>
      <div className="mi-section-head"><h2 id="gu-detail-title" ref={detailHeading} tabIndex={-1}><Network size={19} aria-hidden="true" />任务详情{selectedId ? ` #${selectedId}` : ""}</h2>
        {selectedId && <button type="button" className="outline-btn" disabled={busy || detail.isFetching || !enabled} onClick={() => void detail.refetch()}><RefreshCw size={16} aria-hidden="true" />刷新历史</button>}
      </div>
      {!selectedId && <p className="mi-empty">选择任务查看执行历史与报告。</p>}
      {selectedId && detail.isLoading && <p className="mi-empty" role="status">正在加载执行历史…</p>}
      {selectedId && detail.isError && <Failure message={errorMessage(detail.error, "执行历史加载失败。")} busy={detail.isFetching} onRetry={() => void detail.refetch()} />}
      {task && selected && !detail.isError && <>
        <div className="mi-batch-heading"><h3>{task.name}</h3><span className="mi-muted">{scheduleState(task)}</span></div>
        <dl className="mi-facts"><div><dt>更新方式</dt><dd>{task.mode === "full" ? "全量更新" : "增量更新"}</dd></div><div><dt>执行计划</dt><dd>{scheduleLabel(task)}</dd></div><div><dt>首次计划（北京时间）</dt><dd>{formatTime(task.runAt)}</dd></div><div><dt>下次执行（北京时间）</dt><dd>{formatTime(task.nextRunAt)}</dd></div><div><dt>创建时间（北京时间）</dt><dd>{formatTime(task.createdAt)}</dd></div></dl>
        {canToggle(task) ? <div className="mi-actions"><button type="button" className="outline-btn" disabled={busy} onClick={() => { change.reset(); setOperation({ kind: "schedule", task }); }}>{task.enabled ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}{task.enabled ? "暂停调度" : "恢复调度"}</button><span className="mi-muted">暂停只停止后续调度，已排队执行需单独取消。</span></div> : <p className="mi-muted">手动任务或已结束的单次定时不能恢复；再次执行请新建任务。</p>}
        <div className="gu-history-head"><h3>执行历史</h3><span className="mi-muted">每 5 秒刷新</span></div>
        {selected.runs.length ? <div className="mi-table-scroll" role="region" aria-label="执行历史列表" tabIndex={0}><table className="gu-run-table"><thead><tr><th scope="col">执行记录</th><th scope="col">状态</th><th scope="col">计划时间（北京时间）</th><th scope="col">操作</th></tr></thead><tbody>
          {selected.runs.map((run) => <tr key={run.id} aria-selected={run.id === report?.id}><td><strong>#{run.id}</strong><small>{run.trigger === "retry" ? `重试自 #${run.retryOfId} · 第 ${run.retryNumber} 次` : run.trigger === "manual" ? "手动" : "定时"}</small></td><td><Status status={run.status} /></td><td>{formatTime(run.scheduledFor)}</td><td><div className="mi-actions">
            <button type="button" className="outline-btn" disabled={busy} aria-label={`查看执行 ${run.id}`} onClick={() => { setReportId(run.id); download.reset(); }}><Eye size={16} aria-hidden="true" />查看</button>
            {["queued", "running"].includes(run.status) && <button type="button" className="outline-btn" disabled={busy} aria-label={`取消执行 ${run.id}`} onClick={() => { change.reset(); setOperation({ kind: "cancel", run }); }}><X size={16} aria-hidden="true" />取消执行</button>}
            {run.status === "failed" && run.retryNumber < (contract.data?.retryLimit ?? 3) && !selected.runs.some((item) => item.retryOfId === run.id) && <button type="button" className="outline-btn" disabled={busy} aria-label={`重试执行 ${run.id}`} onClick={() => { change.reset(); setOperation({ kind: "retry", run }); }}><RotateCcw size={16} aria-hidden="true" />重试</button>}
          </div>{run.status === "failed" && run.retryNumber >= (contract.data?.retryLimit ?? 3) && <small>已达重试上限，请新建任务。</small>}</td></tr>)}
        </tbody></table></div> : <p className="mi-empty">{selected.total ? "本页暂无执行记录，请返回上一页。" : "暂无执行记录，等待计划时间到达。"}</p>}
        <Pagination page={runPage} total={selected.total} busy={busy || detail.isFetching} label="执行历史分页" onChange={(next) => { setRunPage(next); setReportId(null); setOperation(null); }} />
        {change.isError && relatedChange && <Failure message={errorMessage(change.error, "操作未完成，已刷新任务状态；请核对后重试。")} />}
        {operation && <div className="mi-confirm gu-operation" role="group" aria-label="确认任务操作"><p>{operation.kind === "schedule" ? `${operation.task.enabled ? "暂停" : "恢复"}任务 #${operation.task.id} 的后续调度？已排队和运行中的执行不受影响。` : operation.kind === "cancel" ? `确认取消执行 #${operation.run.id}？此操作不会暂停后续调度。` : `确认重试失败的执行 #${operation.run.id}？将创建关联的新执行，原记录保留。`}</p>
          <div className="mi-actions"><button type="button" className="btn primary" disabled={busy} onClick={() => change.mutate(operation)}>{change.isPending ? <LoaderCircle size={16} className="mi-spinning" aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}{change.isPending ? "正在提交…" : "确认操作"}</button><button type="button" className="outline-btn" disabled={busy} onClick={() => setOperation(null)}><X size={16} aria-hidden="true" />返回</button></div>
        </div>}
        {report && <section className="gu-report" aria-label={`执行报告 #${report.id}`}><div className="mi-section-head"><h3>执行报告 #{report.id}</h3><Status status={report.status} /></div><RunReport run={report} />
          {!["queued", "running"].includes(report.status) && <div className="mi-actions gu-exports">{(["csv", "json"] as const).map((format) => <button type="button" key={format} className="outline-btn" disabled={download.isPending} onClick={() => download.mutate({ runId: report.id, format })}>{download.isPending && download.variables?.format === format ? <LoaderCircle size={16} className="mi-spinning" aria-hidden="true" /> : <Download size={16} aria-hidden="true" />}导出 {format.toUpperCase()}</button>)}</div>}
          {download.isError && download.variables?.runId === report.id && <Failure message={errorMessage(download.error, "报告下载失败，请重新下载。")} />}
        </section>}
      </>}
    </section>
  </section>;
}
