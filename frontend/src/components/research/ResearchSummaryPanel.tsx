import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { api } from "@/lib/api";

type SourceOption = {
  id: number;
  status: string;
  originalFilename: string;
};

type SummaryNode = NonNullable<Awaited<ReturnType<typeof api.researchSummaries.byId.query>>["summary"]>["nodes"][number];

const jobStatus: Record<string, string> = {
  queued: "等待处理",
  running: "生成中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消"
};

const phaseLabel: Record<string, string> = {
  chunk: "分片摘要",
  section: "章节归并",
  document: "文档归并",
  finalize: "完成校验"
};

const levelLabel: Record<string, string> = {
  chunk: "分片摘要",
  section: "章节摘要",
  document: "文档级终稿"
};

function requestKey(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (value) => {
    const random = Math.floor(Math.random() * 16);
    return (value === "x" ? random : (random & 0x3) | 0x8).toString(16);
  });
}

function percentage(value: string | number | null): string {
  const number = Number(value);
  return Number.isFinite(number) ? `${Math.round(number * 100)}%` : "—";
}

function SummaryTreeNode(props: { node: SummaryNode; nodesById: Map<string, SummaryNode>; depth: number }) {
  return <li className={`research-summary-node rounded-xl border p-3 ${props.node.level === "document" ? "border-indigo-200 bg-indigo-50/50" : "border-slate-200 bg-white"}`}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <b className="text-xs text-indigo-800">{levelLabel[props.node.level] ?? props.node.level}{props.node.sectionPath.length ? ` · ${props.node.sectionPath.join(" / ")}` : ""}</b>
      <span className="text-[11px] text-slate-500">覆盖 {percentage(props.node.coverage)} · {props.node.modelAlias}</span>
    </div>
    <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-700">{props.node.summaryText}</p>
    {props.node.outputHash ? <code className="block overflow-hidden text-ellipsis whitespace-nowrap rounded bg-slate-50 px-2 py-1 text-[10px] text-slate-400" title={props.node.outputHash}>output sha256:{props.node.outputHash.slice(0, 16)}…</code> : null}
    <details className="mt-2"><summary className="cursor-pointer text-xs text-indigo-700">逐字证据锚点（{props.node.anchors.length}）</summary><div className="mt-2 space-y-2">{props.node.anchors.map((anchor) => <blockquote key={anchor.anchorKey} className="m-0 rounded-lg border-l-2 border-indigo-300 bg-slate-50 p-3 text-xs leading-5 text-slate-600"><p className="m-0">“{anchor.quote}{anchor.truncated ? "…" : ""}”</p><footer className="mt-1 text-[10px] text-slate-400">chunk {anchor.chunkPublicId.slice(0, 8)} · {anchor.locator.sectionPath.join(" / ") || "未标章节"}{anchor.locator.pageStart ? ` · 第 ${anchor.locator.pageStart} 页` : ""}</footer></blockquote>)}</div></details>
    {props.node.childNodePublicIds.length ? <ol className={`research-summary-children mt-3 grid list-none gap-2 pl-0 ${props.depth < 1 ? "md:grid-cols-2" : ""}`}>
      {props.node.childNodePublicIds.map((childId) => {
        const child = props.nodesById.get(childId);
        return child ? <SummaryTreeNode key={childId} node={child} nodesById={props.nodesById} depth={props.depth + 1} /> : null;
      })}
    </ol> : null}
  </li>;
}

export function ResearchSummaryPanel(props: {
  projectId: number;
  sources: SourceOption[];
  canWrite: boolean;
}) {
  const queryClient = useQueryClient();
  const [selectedJobId, setSelectedJobId] = useState("");
  const [pendingSource, setPendingSource] = useState<SourceOption | null>(null);
  const [pendingRetry, setPendingRetry] = useState<{ publicId: string; version: number } | null>(null);
  const [notice, setNotice] = useState("");
  const createKeyRef = useRef("");
  const sourceNames = useMemo(() => new Map(props.sources.map((source) => [source.id, source.originalFilename])), [props.sources]);

  const jobs = useQuery({
    queryKey: ["research-summary-jobs", props.projectId],
    queryFn: () => api.researchSummaries.list.query({ projectId: props.projectId, limit: 100 }),
    refetchInterval: (query) => (query.state.data?.items ?? []).some((job) => job.status === "queued" || job.status === "running") ? 2_000 : false
  });

  useEffect(() => {
    const items = jobs.data?.items ?? [];
    if (!items.length) setSelectedJobId("");
    else if (!items.some((item) => item.publicId === selectedJobId)) setSelectedJobId(items[0]!.publicId);
  }, [jobs.data?.items, selectedJobId]);

  const detail = useQuery({
    queryKey: ["research-summary-detail", props.projectId, selectedJobId],
    queryFn: () => api.researchSummaries.byId.query({ projectId: props.projectId, summaryJobId: selectedJobId }),
    enabled: Boolean(selectedJobId),
    refetchInterval: (query) => {
      const status = query.state.data?.item.status;
      return status === "queued" || status === "running" ? 2_000 : false;
    }
  });

  const create = useMutation({
    mutationFn: (source: SourceOption) => {
      createKeyRef.current ||= requestKey();
      return api.researchSummaries.create.mutate({
        projectId: props.projectId,
        corpusSourceId: source.id,
        requestKey: createKeyRef.current,
        confirmExternalProcessing: true
      });
    },
    onSuccess: async (result) => {
      createKeyRef.current = "";
      setPendingSource(null);
      setSelectedJobId(result.item.publicId);
      setNotice(result.reused || result.idempotent ? "已复用当前解析代的摘要任务。" : "摘要任务已进入持久队列，可离开页面后继续执行。");
      await queryClient.invalidateQueries({ queryKey: ["research-summary-jobs", props.projectId] });
    }
  });

  const transition = useMutation({
    mutationFn: async (input: { action: "cancel" | "retry"; publicId: string; version: number }) => {
      const payload = { projectId: props.projectId, summaryJobId: input.publicId, expectedVersion: input.version };
      return input.action === "cancel"
        ? api.researchSummaries.cancel.mutate(payload)
        : api.researchSummaries.retry.mutate({ ...payload, confirmExternalProcessing: true });
    },
    onSuccess: async (result) => {
      setPendingRetry(null);
      setNotice(result.item.status === "queued" ? "摘要任务已重新排队。" : "摘要任务已取消，未完成的摘要树不会对外可见。");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["research-summary-jobs", props.projectId] }),
        queryClient.invalidateQueries({ queryKey: ["research-summary-detail", props.projectId, result.item.publicId] })
      ]);
    }
  });

  const readySources = props.sources.filter((source) => source.status === "ready");
  const selected = detail.data;
  const processing = jobs.data?.processing;
  const summaryNodesById = useMemo(() => new Map((selected?.summary?.nodes ?? []).map((node) => [node.publicId, node])), [selected?.summary?.nodes]);

  return <section className="research-summary-panel mt-5 rounded-xl border border-indigo-100 bg-indigo-50/40 p-4" aria-labelledby="research-summary-title">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 id="research-summary-title" className="m-0 text-sm font-semibold text-slate-800">分层文献摘要</h3>
        <p className="mb-0 mt-1 text-xs leading-5 text-slate-500">摘要由服务端当前模型生成；分片、章节与文档层逐级落盘，整棵树校验完成后才可读取。</p>
        <p className="mb-0 mt-1 text-[11px] text-indigo-700">当前模型：{processing?.modelAlias ?? "配置未就绪"}{processing?.confirmationRequired ? " · 每次发送均需确认" : ""}</p>
      </div>
      <span className="rounded-full bg-white px-2 py-1 text-xs text-indigo-700">{(jobs.data?.items ?? []).filter((job) => job.status === "queued" || job.status === "running").length} 个处理中</span>
    </div>

    <div className="mt-3 flex flex-wrap gap-2">
      {readySources.map((source) => <button key={source.id} className="outline-btn min-w-0 max-w-full !whitespace-normal [overflow-wrap:anywhere]" type="button" disabled={!props.canWrite || !processing?.enabled || create.isPending} onClick={() => {
        createKeyRef.current = requestKey();
        setPendingSource(source);
        setNotice("");
      }}>摘要：{source.originalFilename}</button>)}
      {!readySources.length ? <p className="m-0 text-xs text-slate-400">完成文献摄取后，可以为当前解析代建立摘要。</p> : processing && !processing.enabled ? <p className="m-0 text-xs text-amber-700">当前部署未启用摘要模型处理。</p> : null}
    </div>

    {notice ? <p className="mt-3 rounded-lg bg-emerald-50 p-2 text-xs text-emerald-700" role="status">{notice}</p> : null}
    {jobs.error || detail.error || create.error || transition.error ? <p className="mt-3 rounded-lg bg-red-50 p-2 text-xs text-red-700" role="alert">{jobs.error?.message ?? detail.error?.message ?? create.error?.message ?? transition.error?.message}</p> : null}

    {(jobs.data?.items ?? []).length ? <div className="mt-4 grid gap-4 xl:grid-cols-[250px_minmax(0,1fr)]">
      <div className="max-h-80 space-y-2 overflow-y-auto" aria-label="摘要任务列表">
        {(jobs.data?.items ?? []).map((job) => <button key={job.publicId} type="button" onClick={() => setSelectedJobId(job.publicId)} className={`block w-full rounded-lg border p-3 text-left ${selectedJobId === job.publicId ? "border-indigo-300 bg-white" : "border-slate-200 bg-white/70"}`}>
          <span className="flex items-center justify-between gap-2"><b className="truncate text-xs text-slate-700">{sourceNames.get(job.corpusSourceId) ?? `来源 #${job.corpusSourceId}`}</b><em className="shrink-0 text-[11px] not-italic text-indigo-700">{jobStatus[job.status] ?? job.status}</em></span>
          <small className="mt-1 block text-[11px] text-slate-400">{phaseLabel[job.phase] ?? job.phase} · v{job.version} · {job.publicId.slice(0, 8)}</small>
        </button>)}
      </div>

      <div className="min-w-0 rounded-xl border border-slate-200 bg-white p-4" aria-live="polite">
        {!selected ? <p className="m-0 text-sm text-slate-400">正在读取摘要任务…</p> : <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div><b className="text-sm text-slate-800">{jobStatus[selected.item.status] ?? selected.item.status}</b><p className="mb-0 mt-1 text-[11px] text-slate-400">当前阶段：{phaseLabel[selected.item.phase] ?? selected.item.phase}</p></div>
            <div className="flex gap-2">
              {props.canWrite && (selected.item.status === "queued" || selected.item.status === "running") ? <button className="text-xs text-red-600" type="button" disabled={transition.isPending} onClick={() => transition.mutate({ action: "cancel", publicId: selected.item.publicId, version: selected.item.version })}>取消</button> : null}
              {props.canWrite && selected.item.status === "failed" ? <button className="text-xs text-indigo-700" type="button" disabled={transition.isPending || !processing?.enabled} onClick={() => setPendingRetry({ publicId: selected.item.publicId, version: selected.item.version })}>重试</button> : null}
            </div>
          </div>
          {selected.summary?.documents.length ? <ol className="research-summary-tree mt-4 list-none space-y-3 pl-0" aria-label="摘要树">
            {selected.summary.documents.map((document) => <SummaryTreeNode key={document.publicId} node={document} nodesById={summaryNodesById} depth={0} />)}
          </ol> : selected.item.status === "completed" ? <p className="mt-4 rounded-lg bg-amber-50 p-3 text-xs text-amber-700">摘要树当前不可读取：来源解析代可能已变化，或证据锚点未通过逐字校验。</p> : <p className="mt-4 text-xs text-slate-400">Worker 正在持久化 building 节点；完成前不会展示半棵摘要树。</p>}
        </>}
      </div>
    </div> : null}

    <ConfirmDialog
      open={Boolean(pendingSource)}
      title="允许外部模型处理文献正文"
      description={pendingSource ? `本次将把「${pendingSource.originalFilename}」当前解析代的正文分片发送给当前摘要模型「${processing?.modelAlias ?? "配置未就绪"}」。每次新建摘要任务都需要你明确确认；确认不授权其他文献或后续新解析代。` : undefined}
      confirmText={create.isPending ? "正在建立…" : "允许本次发送并建立摘要"}
      onConfirm={() => { if (pendingSource && !create.isPending) create.mutate(pendingSource); }}
      onCancel={() => { if (!create.isPending) { setPendingSource(null); createKeyRef.current = ""; } }}
    />
    <ConfirmDialog
      open={Boolean(pendingRetry)}
      title="重新允许外部模型处理文献正文"
      description={`重试会再次把该任务当前解析代的正文分片发送给摘要模型「${processing?.modelAlias ?? "配置未就绪"}」。上次确认不会自动延续到本次外发。`}
      confirmText={transition.isPending ? "正在重新排队…" : "允许本次重试与发送"}
      onConfirm={() => { if (pendingRetry && !transition.isPending) transition.mutate({ action: "retry", ...pendingRetry }); }}
      onCancel={() => { if (!transition.isPending) setPendingRetry(null); }}
    />
  </section>;
}
