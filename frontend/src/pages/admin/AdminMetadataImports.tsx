import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import { useSearchParams } from "react-router";
import { AlertCircle, Check, CheckCircle2, ChevronLeft, ChevronRight, Database, Download, Eye, FileCheck2, FilePlus2, FileUp, LoaderCircle, Plus, RefreshCw, RotateCcw, X } from "lucide-react";
import { api, canUseApi } from "@/lib/api";
import { subjects } from "@/lib/constants";
import "./AdminMetadataImports.css";

type ImportContract = Awaited<ReturnType<typeof api.metadataImports.contract.query>>;
type ImportDetail = Awaited<ReturnType<typeof api.metadataImports.get.query>>;
type ImportRules = ImportContract["defaultRules"];
type ImportErrors = ImportDetail["plan"]["errors"];
type SourceValue = NonNullable<ImportDetail["plan"]["trace"]>["rows"][number]["values"][string];
type CreateInput = { sourceName: string; csv: string; rules: ImportRules; parentBatchId?: number };

const PAGE_SIZE = 10;
const DETAIL_KEY = "metadata-import-detail";
const HISTORY_KEY = "metadata-import-history";
const EXTRA_REQUIRED = ["issn", "publisher", "url", "metadataSourceName", "metadataSourceUrl"] as const;
const FIELD_LABELS: Record<string, string> = {
  name: "期刊名称", subject: "学科", issn: "ISSN", publisher: "出版机构", url: "官方入口",
  metadataSourceName: "元数据来源名称", metadataSourceUrl: "元数据来源入口"
};
const STATUS_LABELS = { validated: "校验通过", invalid: "存在异常", applied: "已入库" };

function lockedRules(rules: ImportRules): ImportRules {
  return { ...rules, requiredFields: [...new Set<ImportRules["requiredFields"][number]>(["name", "subject", ...rules.requiredFields])], requireHttps: true };
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof TRPCClientError) {
    const code = error.data?.code;
    if (code === "UNAUTHORIZED") return "登录已失效，请重新登录后继续。";
    if (code === "FORBIDDEN") return "当前账号没有批次管理权限。";
    if (code === "NOT_FOUND") return "未找到该批次，请刷新历史批次。";
    if (code === "BAD_REQUEST" || code === "CONFLICT" || code === "PAYLOAD_TOO_LARGE") return error.message;
  }
  return fallback;
}

function formatTime(value: string | Date | null) {
  if (!value) return "尚未入库";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间不可用" : new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  }).format(date);
}

function saveDownload(filename: string, content: string, mimeType: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = filename;
  document.body.append(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

function Status({ status }: { status: ImportDetail["status"] }) {
  return <span className={`mi-status mi-status--${status}`}>
    {status === "invalid" ? <AlertCircle size={15} aria-hidden="true" /> : <CheckCircle2 size={15} aria-hidden="true" />}
    {STATUS_LABELS[status]}
  </span>;
}

function Failure({ message, onRetry, busy = false }: { message: string; onRetry?: () => void; busy?: boolean }) {
  return <div className="mi-notice mi-notice--error" role="alert">
    <AlertCircle size={18} aria-hidden="true" /><p>{message}</p>
    {onRetry && <button type="button" className="outline-btn" disabled={busy} onClick={onRetry}><RefreshCw size={16} aria-hidden="true" />重试</button>}
  </div>;
}

function ErrorsTable({ errors, name }: { errors: ImportErrors; name: string }) {
  return <div className="mi-table-scroll" role="region" aria-label={name} tabIndex={0}>
    <table className="mi-errors-table"><thead><tr><th scope="col">记录序号（含表头）</th><th scope="col">异常字段</th><th scope="col">异常原因</th></tr></thead>
      <tbody>{errors.map((error, index) => <tr key={`${error.line}-${index}`}>
        <td>{error.line}</td><td>{error.fields.length ? error.fields.join("、") : "整行"}</td><td>{error.message}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

function OriginalValue({ cell }: { cell: SourceValue | null }) {
  if (cell === null) return <span className="mi-muted">未提供该列</span>;
  if (cell.redacted) return <span className="mi-muted">已脱敏，原值不可用</span>;
  return <>{cell.value === "" ? <span className="mi-muted">空值</span> : cell.value}
    {cell.truncated && <small>已截断，原值不完整</small>}</>;
}

function ImportTrace({ batch }: { batch: ImportDetail }) {
  const trace = batch.plan.trace;
  const correction = batch.plan.correction;
  const states = {
    matched: "唯一业务键匹配", unmatched: "无法自动匹配",
    ambiguous: "业务键重复，无法自动匹配", parent_snapshot_unavailable: "原批次无快照，无法自动匹配"
  };
  return <details className="mi-disclosure" key={batch.id}><summary>原值快照与修正记录</summary>
    {!trace ? <p className="mi-muted">此历史批次未保存原值快照。</p> : <>
      <p className="mi-muted">已忽略物理空行：{trace.blankRecordsSkipped}</p>
      <div className="mi-table-scroll" role="region" aria-label="原始业务字段快照" tabIndex={0}>
        <table><thead><tr><th scope="col">记录序号（含表头）</th><th scope="col">文件物理行</th><th scope="col">原始业务字段</th></tr></thead>
          <tbody>{trace.rows.map((row) => <tr key={row.line}><td>{row.line}</td><td>{row.startLine === row.endLine ? row.startLine : `${row.startLine}–${row.endLine}`}</td>
            <td><details><summary>查看原值</summary><dl className="mi-record-fields">{Object.entries(row.values).map(([field, cell]) => <div key={field}>
              <dt>{field}</dt><dd><OriginalValue cell={cell} /></dd>
            </div>)}</dl></details></td></tr>)}</tbody>
        </table>
      </div>
    </>}
    {batch.parentBatchId && (correction ? <>
      {!correction.parentSnapshotAvailable && <p className="mi-muted">原批次未保存原值快照，无法核对修正前值。</p>}
      {Boolean(correction.unmatchedParentLines?.length) && <p className="mi-muted">原批次未自动匹配的记录：{correction.unmatchedParentLines!.join("、")}</p>}
      <div className="mi-table-scroll" role="region" aria-label="修正对照" tabIndex={0}><table>
        <thead><tr><th scope="col">本批记录 / 原批记录</th><th scope="col">匹配结果</th><th scope="col">字段对照</th></tr></thead>
        <tbody>{correction.rows.map((row) => <tr key={row.line}>
          <td>{row.line} / {row.parentLine ?? "未匹配"}</td><td>{states[row.status]}</td>
          <td>{row.status !== "matched" ? "未生成差异" : !row.changes.length ? "未发现字段差异" : <details><summary>查看字段差异</summary>
            <dl className="mi-record-fields">{row.changes.map((change) => <div key={change.field}><dt>{change.field}{change.comparison === "unavailable" ? "（原值不完整，无法判断差异）" : ""}</dt>
              <dd><strong>原值：</strong><OriginalValue cell={change.before} /></dd><dd><strong>本批：</strong><OriginalValue cell={change.after} /></dd>
            </div>)}</dl></details>}</td>
        </tr>)}</tbody>
      </table></div>
    </> : <p className="mi-muted">此历史批次未保存字段修正对照。</p>)}
  </details>;
}

function ImportForm({ contract, parent, busy, error, onSubmit, onCancelParent }: {
  contract: ImportContract; parent: ImportDetail | null; busy: boolean; error: unknown;
  onSubmit: (input: CreateInput) => void; onCancelParent: () => void;
}) {
  const [sourceName, setSourceName] = useState(parent?.sourceName ?? "");
  const [rules, setRules] = useState<ImportRules>(() => lockedRules(parent?.rules ?? contract.defaultRules));
  const [maxNameLength, setMaxNameLength] = useState(String(rules.maxNameLength));
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState("");
  const [validation, setValidation] = useState<string[]>([]);
  const [templateError, setTemplateError] = useState("");
  const [customSubject, setCustomSubject] = useState("");
  const [customSubjects, setCustomSubjects] = useState<string[]>([]);
  const [subjectError, setSubjectError] = useState("");
  const fileRead = useRef(0);
  useEffect(() => () => { fileRead.current += 1; }, []);
  const disabled = busy || reading;
  const fieldLabel = (key: string) => FIELD_LABELS[key] ?? contract.fields.find((field) => field.key === key)?.label ?? key;
  const availableSubjects = [...new Set([...subjects, ...contract.defaultRules.allowedSubjects, ...(parent?.rules.allowedSubjects ?? []), ...customSubjects])];

  function addSubject() {
    const subject = customSubject.trim();
    if (!subject || subject.length > 40) { setSubjectError("自定义学科须为 1 到 40 个字符。"); return; }
    if (!rules.allowedSubjects.includes(subject) && rules.allowedSubjects.length >= 50) { setSubjectError("允许的学科最多 50 项。"); return; }
    setCustomSubjects((value) => [...new Set([...value, subject])]);
    setRules((value) => ({ ...value, allowedSubjects: [...new Set([...value.allowedSubjects, subject])] }));
    setCustomSubject(""); setSubjectError("");
  }

  async function selectFile(file?: File) {
    const current = ++fileRead.current;
    setCsv(""); setFileName(file?.name ?? ""); setFileError(""); setValidation([]); setReading(false);
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".csv")) { setFileError("请选择扩展名为 .csv 的文件。"); return; }
    if (!file.size) { setFileError("文件为空，请选择包含表头和数据行的 CSV。"); return; }
    if (file.size > contract.maxCsvBytes) { setFileError(`文件超过 ${contract.maxCsvBytes.toLocaleString("zh-CN")} 字节限制，请拆分后再校验。`); return; }
    setReading(true);
    try {
      const bytes = await file.arrayBuffer();
      const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (current !== fileRead.current) return;
      if (!content.trim()) setFileError("文件没有有效内容，请选择包含表头和数据行的 CSV。");
      else setCsv(content);
    } catch {
      if (current === fileRead.current) setFileError("无法读取文件或文件不是有效 UTF-8，请另存为 UTF-8 CSV 后重新选择。");
    } finally {
      if (current === fileRead.current) setReading(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const failures: string[] = [];
    const length = Number(maxNameLength);
    if (!csv) failures.push("请选择有效的 UTF-8 CSV 文件。");
    if (!sourceName.trim()) failures.push("请填写批次来源名称。");
    if (sourceName.trim().length > 160) failures.push("批次来源名称不能超过 160 个字符。");
    if (!Number.isInteger(length) || length < 1 || length > 160) failures.push("名称最大长度必须是 1 到 160 之间的整数。");
    setValidation(failures);
    if (failures.length) return;
    onSubmit({ sourceName: sourceName.trim(), csv, rules: { ...lockedRules(rules), maxNameLength: length }, ...(parent ? { parentBatchId: parent.id } : {}) });
  }

  return <form onSubmit={submit} noValidate aria-label="CSV 校验表单" aria-busy={disabled}>
    {parent && <div className="mi-notice mi-notice--info">
      <RotateCcw size={18} aria-hidden="true" /><p>修正原批次 #{parent.id}：{parent.sourceName}。提交后生成新批次，原记录保留。</p>
      <button className="outline-btn" type="button" disabled={disabled} onClick={onCancelParent}><X size={16} aria-hidden="true" />取消关联</button>
    </div>}
    <fieldset className="mi-form-fields" disabled={disabled}>
      <legend className="mi-sr-only">文件、来源与校验规则</legend>
      <div className="mi-form-grid">
        <label className="mi-field"><span>UTF-8 CSV 文件 <b>必填</b></span>
          <input type="file" accept=".csv,text/csv" aria-describedby="mi-file-limit mi-file-state" onChange={(event) => void selectFile(event.target.files?.[0])} />
          <small id="mi-file-limit">最多 {contract.maxRows} 行数据，{contract.maxCsvBytes.toLocaleString("zh-CN")} 字节（{contract.maxCsvBytes / 1024} KiB）；仅接受 UTF-8 编码，支持 BOM。表头须使用下方列名或别名，每行列数须一致。</small>
        </label>
        <label className="mi-field"><span>批次来源名称 <b>必填</b></span>
          <input value={sourceName} maxLength={160} autoComplete="off" placeholder="例如：图书馆期刊目录 2026-09" onChange={(event) => setSourceName(event.target.value)} />
        </label>
      </div>
      <p className="mi-file-state" id="mi-file-state" role="status">{reading ? "正在读取文件…" : csv ? `已读取：${fileName}` : "尚未读取有效文件"}</p>
      <details className="mi-disclosure">
        <summary>规则配置</summary>
        <div className="mi-rule-fields">
          <fieldset className="mi-check-group"><legend>必填字段</legend><div className="mi-checks">
            {["name", "subject"].map((key) => <label key={key}><input type="checkbox" checked disabled /><span>{fieldLabel(key)}（固定）</span></label>)}
            {EXTRA_REQUIRED.map((key) => <label key={key}><input type="checkbox" checked={rules.requiredFields.includes(key)} onChange={(event) => setRules((value) => ({ ...value, requiredFields: event.target.checked ? [...value.requiredFields, key] : value.requiredFields.filter((field) => field !== key) }))} /><span>{fieldLabel(key)}</span></label>)}
          </div></fieldset>
          <div className="mi-form-grid">
            <label className="mi-field"><span>名称最大长度</span><input type="number" min={1} max={160} step={1} inputMode="numeric" value={maxNameLength} onChange={(event) => setMaxNameLength(event.target.value)} /></label>
            <div className="mi-checks mi-safety-checks">
              <label><input type="checkbox" checked disabled /><span>强制安全 HTTPS 链接（固定）</span></label>
              <label><input type="checkbox" checked={rules.validateIssn} onChange={(event) => setRules((value) => ({ ...value, validateIssn: event.target.checked }))} /><span>校验 ISSN 格式与校验位</span></label>
            </div>
          </div>
          <fieldset className="mi-check-group"><legend>允许的学科（未选择表示不限）</legend><div className="mi-checks">
            {availableSubjects.map((subject) => <label key={subject}><input type="checkbox" checked={rules.allowedSubjects.includes(subject)} onChange={(event) => setRules((value) => ({ ...value, allowedSubjects: event.target.checked ? [...value.allowedSubjects, subject] : value.allowedSubjects.filter((item) => item !== subject) }))} /><span>{subject}</span></label>)}
          </div><div className="mi-custom-subject"><label className="mi-field"><span>自定义学科</span><input value={customSubject} maxLength={40} placeholder="例如：信息资源管理" onChange={(event) => setCustomSubject(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addSubject(); } }} /></label>
            <button type="button" className="outline-btn" onClick={addSubject}><Plus size={16} aria-hidden="true" />添加学科</button></div>
            {subjectError && <Failure message={subjectError} />}
          </fieldset>
        </div>
      </details>
    </fieldset>
    <div className="mi-actions mi-template-action"><button className="outline-btn" type="button" onClick={() => {
      setTemplateError("");
      try {
        const seen = new Set<string>();
        const headers = Object.entries(contract.fieldMapping).filter(([, field]) => {
          if (seen.has(field)) return false;
          seen.add(field); return true;
        }).map(([column]) => column);
        saveDownload("journal-import-template.csv", `\uFEFF${headers.join(",")}\r\n`, "text/csv;charset=utf-8");
      } catch { setTemplateError("模板下载失败，请重试。"); }
    }}><Download size={16} aria-hidden="true" />下载 CSV 模板</button></div>
    <details className="mi-disclosure">
      <summary>CSV 字段对照</summary>
      <div className="mi-table-scroll" role="region" aria-label="CSV 字段对照" tabIndex={0}>
        <table><thead><tr><th scope="col">CSV 列名</th><th scope="col">字段</th><th scope="col">当前要求</th></tr></thead><tbody>
          {Object.entries(contract.fieldMapping).map(([column, field]) => <tr key={column}><td><code>{column}</code></td><td>{fieldLabel(field)}</td><td>{rules.requiredFields.some((key) => key === field) ? "必填" : "可选"}</td></tr>)}
        </tbody></table>
      </div>
    </details>
    {fileError && <Failure message={fileError} />}
    {templateError && <Failure message={templateError} />}
    {validation.length > 0 && <Failure message={validation.join(" ")} />}
    {Boolean(error) && <Failure message={errorMessage(error, "提交校验失败，请检查连接后重试；结果不确定时先刷新历史批次核对。")} />}
    <div className="mi-actions mi-submit"><button className="btn primary" type="submit" disabled={disabled}>
      {busy || reading ? <LoaderCircle className="mi-spinning" size={17} aria-hidden="true" /> : <FileCheck2 size={17} aria-hidden="true" />}
      {busy ? "正在校验…" : parent ? "提交修正并重新校验" : "提交校验"}
    </button><span>校验不写入期刊目录。</span></div>
  </form>;
}

export function AdminMetadataImports() {
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const selectedParam = params.get("batch");
  const selectedId = selectedParam && /^[1-9]\d*$/.test(selectedParam) && Number.isSafeInteger(Number(selectedParam)) ? Number(selectedParam) : null;
  const [page, setPage] = useState(1);
  const [parent, setParent] = useState<ImportDetail | null>(null);
  const [formVersion, setFormVersion] = useState(0);
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const formHeading = useRef<HTMLHeadingElement>(null);
  const online = canUseApi();
  const contract = useQuery({ queryKey: ["metadata-import-contract"], queryFn: () => api.metadataImports.contract.query(), enabled: online, retry: false });
  const history = useQuery({ queryKey: [HISTORY_KEY, page], queryFn: () => api.metadataImports.list.query({ page, pageSize: PAGE_SIZE }), enabled: online, retry: false });
  const detail = useQuery({ queryKey: [DETAIL_KEY, selectedId], queryFn: () => api.metadataImports.get.query({ id: selectedId! }), enabled: online && selectedId !== null, retry: false, staleTime: 10_000 });
  const selected = detail.data;

  function selectBatch(id: number) {
    setConfirmId(null);
    setParams((current) => { const next = new URLSearchParams(current); next.set("batch", String(id)); return next; });
  }

  const create = useMutation({
    mutationFn: (input: CreateInput) => api.metadataImports.create.mutate(input),
    retry: false,
    onSuccess: (batch) => {
      queryClient.setQueryData([DETAIL_KEY, batch.id], batch);
      selectBatch(batch.id);
      setParent(null); setFormVersion((value) => value + 1); setPage(1);
      void queryClient.invalidateQueries({ queryKey: [HISTORY_KEY] });
    }
  });
  const apply = useMutation({
    mutationFn: (id: number) => api.metadataImports.commit.mutate({ id }),
    retry: false,
    onSuccess: (batch) => {
      queryClient.setQueryData([DETAIL_KEY, batch.id], batch);
      setConfirmId(null);
      for (const key of [HISTORY_KEY, "admin-journals", "journals", "journal-detail", "resources-unified", "resources", "admin-overview", "admin-summary", "admin-trends"]) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
    },
    onError: (_error, id) => {
      setConfirmId(null);
      void queryClient.invalidateQueries({ queryKey: [DETAIL_KEY, id] });
      void queryClient.invalidateQueries({ queryKey: [HISTORY_KEY] });
    }
  });
  const download = useMutation({
    mutationFn: async ({ id, format }: { id: number; format: "csv" | "json" }) => {
      const output = await api.metadataImports.export.query({ id, format });
      saveDownload(output.filename, output.content, output.mimeType);
    },
    retry: false
  });
  const busy = create.isPending || apply.isPending;
  const totalPages = Math.max(1, Math.ceil((history.data?.total ?? 0) / PAGE_SIZE));
  const summary = selected?.plan.summary;
  const canApply = selected?.status === "validated" && selected.result === null && summary !== undefined
    && summary.inputRows > 0 && summary.invalidRows === 0 && summary.duplicateRows === 0
    && selected.plan.errors.length === 0 && summary.validRows === summary.inputRows && selected.plan.records.length === summary.validRows;
  const applyBlockedReason = selected?.status === "applied" ? "此批次已入库，不能重复入库。"
    : selected?.result ? "此批次已有入库结果，请核对结果后通过修正文件建立新批次。"
      : !canApply ? "本批次存在异常或没有可入库记录；更正 CSV 并重新校验通过后才能入库。" : "";

  useEffect(() => {
    if (selected?.id === selectedId) detailHeading.current?.focus();
  }, [selected?.id, selectedId]);

  function resetForm(batch: ImportDetail | null) {
    setParent(batch); setFormVersion((value) => value + 1); create.reset();
    formHeading.current?.focus();
  }

  return <section className="metadata-imports" aria-label="CSV 质量批次管理">
    <header className="admin-top mi-top"><div><span>期刊目录</span><h1>CSV 质量批次管理</h1></div>
      <button type="button" className="outline-btn" disabled={busy || !contract.data} onClick={() => resetForm(null)}><FilePlus2 size={17} aria-hidden="true" />新建批次</button>
    </header>
    {!online && <Failure message="当前预览不支持批次管理，请通过本地服务访问。" />}
    <section className="mi-section" aria-labelledby="mi-form-title">
      <div className="mi-section-head"><h2 id="mi-form-title" ref={formHeading} tabIndex={-1}><FileUp size={19} aria-hidden="true" />{parent ? "修正批次" : "新建校验"}</h2></div>
      {contract.isLoading && <p className="mi-empty" role="status">正在加载校验规则…</p>}
      {contract.isError && <Failure message={errorMessage(contract.error, "校验规则加载失败，暂时无法提交。")} onRetry={() => void contract.refetch()} busy={contract.isFetching} />}
      {contract.data && !contract.isError && <ImportForm key={formVersion} contract={contract.data} parent={parent} busy={busy} error={create.error} onSubmit={(input) => create.mutate(input)} onCancelParent={() => resetForm(null)} />}
    </section>

    <section className="mi-section" aria-labelledby="mi-detail-title" aria-busy={detail.isFetching || apply.isPending}>
      <div className="mi-section-head"><h2 id="mi-detail-title" ref={detailHeading} tabIndex={-1}><FileCheck2 size={19} aria-hidden="true" />批次详情{selectedId ? ` #${selectedId}` : ""}</h2>
        {selectedId && <button type="button" className="outline-btn" disabled={busy || detail.isFetching} onClick={() => { apply.reset(); void detail.refetch(); }}><RefreshCw size={16} aria-hidden="true" />刷新详情</button>}
      </div>
      {!selectedId && <p className="mi-empty">{selectedParam ? "批次编号无效，请从历史批次重新选择。" : "暂无选中批次。提交校验或选择历史批次后查看结果。"}</p>}
      {selectedId && detail.isLoading && <p className="mi-empty" role="status">正在加载批次详情…</p>}
      {selectedId && detail.isError && <Failure message={errorMessage(detail.error, "批次详情加载失败。")} onRetry={() => void detail.refetch()} busy={detail.isFetching} />}
      {selectedId && selected && !detail.isError && <>
        <div className="mi-batch-heading"><h3>{selected.sourceName}</h3><Status status={selected.status} /></div>
        <dl className="mi-facts">
          <div><dt>来源名称</dt><dd>{selected.sourceName}</dd></div>
          <div><dt>创建时间（北京时间）</dt><dd>{formatTime(selected.createdAt)}</dd></div>
          <div><dt>入库时间（北京时间）</dt><dd>{formatTime(selected.appliedAt)}</dd></div>
          <div><dt>原批次</dt><dd>{selected.parentBatchId ? <button type="button" className="mi-link" disabled={busy} onClick={() => selectBatch(selected.parentBatchId!)}><Eye size={15} aria-hidden="true" />查看原批次 #{selected.parentBatchId}</button> : "独立批次"}</dd></div>
          <div className="mi-hash"><dt>文件指纹（SHA-256）</dt><dd><code>{selected.inputHash}</code></dd></div>
        </dl>
        <dl className="mi-counts" aria-label="校验计数">
          <div><dt>输入行</dt><dd>{summary!.inputRows}</dd></div><div><dt>有效行</dt><dd>{summary!.validRows}</dd></div>
          <div><dt>异常行</dt><dd>{summary!.invalidRows}</dd></div><div><dt>重复行</dt><dd>{summary!.duplicateRows}</dd></div>
        </dl>
        <ImportTrace batch={selected} />
        <details className="mi-disclosure"><summary>本批次校验规则</summary><dl className="mi-facts">
          <div><dt>必填字段</dt><dd>{selected.rules.requiredFields.map((field) => FIELD_LABELS[field] ?? field).join("、")}</dd></div>
          <div><dt>名称最大长度</dt><dd>{selected.rules.maxNameLength} 字符</dd></div>
          <div><dt>安全 HTTPS 链接</dt><dd>强制启用</dd></div><div><dt>ISSN 校验</dt><dd>{selected.rules.validateIssn ? "启用" : "关闭"}</dd></div>
          <div className="mi-wide"><dt>允许的学科</dt><dd>{selected.rules.allowedSubjects.length ? selected.rules.allowedSubjects.join("、") : "不限制"}</dd></div>
        </dl></details>
        <div className="mi-actions mi-batch-actions">
          {(["csv", "json"] as const).map((format) => <button type="button" className="outline-btn" key={format} disabled={download.isPending} onClick={() => download.mutate({ id: selected.id, format })}>
            {download.isPending && download.variables?.format === format ? <LoaderCircle size={16} className="mi-spinning" aria-hidden="true" /> : <Download size={16} aria-hidden="true" />}
            下载 {format.toUpperCase()}
          </button>)}
          <button type="button" className="outline-btn" disabled={busy || !contract.data} onClick={() => resetForm(selected)}><RotateCcw size={16} aria-hidden="true" />更正文件并重新校验</button>
        </div>
        {download.isError && download.variables?.id === selected.id && <Failure message={errorMessage(download.error, "下载失败，请重新下载。")} />}
        {selected.plan.errors.length > 0 ? <div className="mi-result-section"><h3>行级异常</h3><p className="mi-muted">重复行已计入异常行。</p><ErrorsTable errors={selected.plan.errors} name="校验异常明细" /></div>
          : <p className="mi-notice mi-notice--success" role="status"><CheckCircle2 size={18} aria-hidden="true" />{summary!.inputRows > 0 ? "校验完成，未发现行级异常。" : "没有可校验的数据行。"}</p>}
        <details className="mi-disclosure"><summary>有效记录（{selected.plan.records.length} 行）</summary>
          {selected.plan.records.length ? <div className="mi-table-scroll" role="region" aria-label="有效记录明细" tabIndex={0}><table className="mi-records-table">
            <thead><tr><th scope="col">记录序号（含表头）</th><th scope="col">期刊名称</th><th scope="col">学科</th><th scope="col">元数据</th></tr></thead>
            <tbody>{selected.plan.records.map((record) => <tr key={record.line}><td>{record.line}</td><td>{record.key.name}</td><td>{record.key.subject}</td><td>
              <details><summary>字段详情</summary><dl className="mi-record-fields">{Object.entries(record.values).map(([key, value]) => <div key={key}><dt>{contract.data?.fields.find((field) => field.key === key)?.label ?? FIELD_LABELS[key] ?? key}</dt><dd>{typeof value === "boolean" ? value ? "是" : "否" : String(value ?? "")}</dd></div>)}</dl></details>
            </td></tr>)}</tbody>
          </table></div> : <p className="mi-empty">没有通过校验的记录。</p>}
        </details>
        <div className="mi-apply-area">
          <h3><Database size={18} aria-hidden="true" />入库</h3>
          <p>新增期刊沿用现有导入规则，默认设为已发布（published），会出现在公开期刊目录中；已存在期刊的发布状态保持不变。以期刊名称和学科匹配更新。</p>
          {selected.result && <section className="mi-result-section" aria-label="入库结果">
            <p className="mi-success-text" role="status">入库完成</p>
            <dl className="mi-counts mi-counts--result"><div><dt>新增</dt><dd>{selected.result.created}</dd></div><div><dt>更新</dt><dd>{selected.result.updated}</dd></div><div><dt>入库行数</dt><dd>{selected.result.appliedRows}</dd></div></dl>
          </section>}
          {applyBlockedReason && <p id="mi-apply-reason" className="mi-muted">{applyBlockedReason}</p>}
          {apply.isError && apply.variables === selected.id && <Failure message={errorMessage(apply.error, "入库请求失败，已重新读取批次状态；重试前请核对是否已入库。")} />}
          {confirmId === selected.id && canApply ? <div className="mi-confirm" role="group" aria-label="确认批次入库">
            <p>确认将批次 #{selected.id} 的 {summary!.validRows} 行记录写入期刊目录？新增期刊将立即公开。</p>
            <div className="mi-actions"><button type="button" className="btn primary" disabled={busy || detail.isFetching} onClick={() => apply.mutate(selected.id)}>{apply.isPending ? <LoaderCircle size={17} className="mi-spinning" aria-hidden="true" /> : <Check size={17} aria-hidden="true" />}{apply.isPending ? "正在入库…" : "确认入库"}</button>
              <button type="button" className="outline-btn" disabled={apply.isPending} onClick={() => setConfirmId(null)}><X size={16} aria-hidden="true" />取消</button></div>
          </div> : <button type="button" className="btn primary" disabled={!canApply || busy || detail.isFetching} aria-describedby={applyBlockedReason ? "mi-apply-reason" : undefined} onClick={() => setConfirmId(selected.id)}><Database size={17} aria-hidden="true" />入库</button>}
        </div>
      </>}
    </section>

    <section className="mi-section" aria-labelledby="mi-history-title" aria-busy={history.isFetching}>
      <div className="mi-section-head"><h2 id="mi-history-title">历史批次</h2><button type="button" className="outline-btn" disabled={!online || busy || history.isFetching} onClick={() => void history.refetch()}><RefreshCw size={16} aria-hidden="true" />{history.isFetching ? "刷新中…" : "刷新历史"}</button></div>
      {history.isLoading && <p className="mi-empty" role="status">正在加载历史批次…</p>}
      {history.isError && <Failure message={errorMessage(history.error, "历史批次加载失败。")} onRetry={() => void history.refetch()} busy={history.isFetching} />}
      {history.data && !history.isError && <>
        {history.data.items.length > 0 ? <div className="mi-table-scroll" role="region" aria-label="历史批次列表" tabIndex={0}><table className="mi-history-table">
          <thead><tr><th scope="col">批次 / 来源</th><th scope="col">状态</th><th scope="col">校验计数</th><th scope="col">创建时间（北京时间）</th><th scope="col">操作</th></tr></thead>
          <tbody>{history.data.items.map((batch) => <tr key={batch.id} aria-selected={batch.id === selectedId}>
            <td><strong>#{batch.id} {batch.sourceName}</strong>{batch.parentBatchId && <small>原批次 #{batch.parentBatchId}</small>}</td><td><Status status={batch.status} /></td>
            <td>输入 {batch.summary.inputRows} / 有效 {batch.summary.validRows}<br />异常 {batch.summary.invalidRows} / 重复 {batch.summary.duplicateRows}</td><td>{formatTime(batch.createdAt)}</td>
            <td><button type="button" className="outline-btn" aria-label={`查看批次 ${batch.id}`} disabled={busy} onClick={() => selectBatch(batch.id)}><Eye size={16} aria-hidden="true" />查看</button></td>
          </tr>)}</tbody>
        </table></div> : <p className="mi-empty">{history.data.total === 0 ? "暂无历史批次。提交首个 CSV 后可在这里查看。" : "本页暂无批次，请返回上一页。"}</p>}
        <nav className="mi-pagination" aria-label="历史批次分页"><span>共 {history.data.total} 个批次 · 第 {page} / {totalPages} 页</span><div className="mi-actions">
          <button type="button" className="outline-btn" disabled={page <= 1 || busy || history.isFetching} onClick={() => setPage((value) => value - 1)}><ChevronLeft size={16} aria-hidden="true" />上一页</button>
          <button type="button" className="outline-btn" disabled={page >= totalPages || busy || history.isFetching} onClick={() => setPage((value) => value + 1)}>下一页<ChevronRight size={16} aria-hidden="true" /></button>
        </div></nav>
      </>}
    </section>
  </section>;
}
