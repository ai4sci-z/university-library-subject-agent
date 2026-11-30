import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";

const activeStatuses = new Set(["queued", "running"]);
const terminalStatuses = new Set(["completed", "failed", "cancelled"]);
const statusLabels: Record<string, string> = {
  queued: "等待构建", running: "构建中", completed: "已完成", failed: "构建失败", cancelled: "已取消"
};

function timeLabel(value: string | null) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : date.toLocaleString("zh-CN", { hour12: false });
}

export function ResearchIndexPanel({ projectId, corpusId, canWrite, ingestionSignature }: {
  projectId: number;
  corpusId: number;
  canWrite: boolean;
  ingestionSignature: string;
}) {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  const [page, setPage] = useState(1);
  const queryKey = ["research-index-status", projectId, corpusId] as const;
  const indexes = useQuery({
    queryKey: [...queryKey, page],
    queryFn: () => api.researchCorpora.indexes.status.query({ projectId, corpusId, page, pageSize: 20 }),
    refetchInterval: (query) => (query.state.data?.activeCount ?? 0) > 0 ? 2_500 : false
  });
  const terminalSignature = useMemo(() => (indexes.data?.items ?? [])
    .filter((job) => terminalStatuses.has(job.status))
    .map((job) => `${job.id}:${job.version}:${job.status}`).sort().join("|"), [indexes.data?.items]);
  const summarySignature = indexes.data ? `${indexes.data.summary.ready}:${indexes.data.summary.failed}:${indexes.data.summary.pending}:${indexes.data.activeCount}` : "";
  const totalPages = Math.max(1, Math.ceil((indexes.data?.total ?? 0) / 20));

  useEffect(() => {
    if (indexes.data && page > totalPages) setPage(totalPages);
  }, [indexes.data, page, totalPages]);

  useEffect(() => {
    if (!ingestionSignature) return;
    void queryClient.invalidateQueries({ queryKey: ["research-index-status", projectId, corpusId] });
  }, [queryClient, projectId, corpusId, ingestionSignature]);
  useEffect(() => {
    if (!terminalSignature && !summarySignature) return;
    void queryClient.invalidateQueries({ queryKey: ["research-chunk-search", projectId] });
    void queryClient.invalidateQueries({ queryKey: ["research-evidence-search", projectId] });
  }, [queryClient, projectId, terminalSignature, summarySignature]);

  const enqueue = useMutation({
    mutationFn: (corpusSourceId?: number) => api.researchCorpora.indexes.enqueue.mutate({
      projectId, corpusId, ...(corpusSourceId === undefined ? {} : { corpusSourceId }), requestKey: crypto.randomUUID()
    }),
    onSuccess: () => { setPage(1); setNotice("索引构建已提交，已有成功向量会被复用。"); },
    onSettled: () => queryClient.invalidateQueries({ queryKey })
  });
  const cancel = useMutation({
    mutationFn: (job: { id: number; version: number }) => api.researchCorpora.indexes.cancel.mutate({
      projectId, jobId: job.id, expectedVersion: job.version
    }),
    onSuccess: () => setNotice("索引构建已取消，已完成的向量仍然保留。"),
    onSettled: () => queryClient.invalidateQueries({ queryKey })
  });
  const pendingMutation = enqueue.isPending || cancel.isPending;
  const canEnqueue = canWrite && indexes.data?.configured === true && !indexes.isError && !pendingMutation;
  const activeSources = new Set((indexes.data?.items ?? []).filter((job) => activeStatuses.has(job.status))
    .map((job) => job.corpusSourceId));

  function startEnqueue(corpusSourceId?: number) {
    if (!canEnqueue) return;
    setNotice("");
    cancel.reset();
    enqueue.mutate(corpusSourceId);
  }

  return <section className="mt-4 min-w-0 max-w-full border-t border-slate-200 pt-4 [overflow-wrap:anywhere]" aria-labelledby="research-index-title">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h3 id="research-index-title" className="text-sm font-semibold text-slate-800">向量索引</h3>
      {canWrite ? <button className="outline-btn max-w-full" type="button"
        disabled={!canEnqueue || !indexes.data?.summary.total}
        onClick={() => startEnqueue()}>{enqueue.isPending && enqueue.variables === undefined ? "正在提交…" : "构建/补建索引"}</button> : null}
    </div>
    {indexes.isLoading ? <p className="mt-3 text-sm text-slate-500" role="status" aria-label="索引加载状态">正在读取索引状态…</p> : null}
    {indexes.error ? <div className="mt-3 text-sm text-red-700" role="alert">
      <p>索引状态读取失败：{indexes.error.message}</p>
      <button className="outline-btn mt-2 inline-flex items-center gap-2" type="button" disabled={indexes.isFetching} onClick={() => void indexes.refetch()}>
        <RefreshCw className="h-4 w-4" aria-hidden="true" />重新读取
      </button>
    </div> : null}
    {indexes.data ? <>
      {!indexes.data.configured ? <p className="mt-3 text-sm leading-6 text-slate-600">向量服务尚未配置，当前可使用关键词检索。配置完成后可构建索引。</p> : null}
      <dl className="mt-3 grid min-w-0 grid-cols-2 gap-3 text-sm sm:grid-cols-4" aria-label="索引分片统计">
        {[["全部分片", indexes.data.summary.total], ["已建立", indexes.data.summary.ready],
          ["待建立", indexes.data.summary.pending], ["失败", indexes.data.summary.failed]].map(([label, count]) =>
          <div key={label} className="min-w-0"><dt className="text-xs text-slate-500">{label}</dt><dd className="mt-1 font-semibold text-slate-800">{count.toLocaleString()}</dd></div>)}
      </dl>
      {indexes.data.summary.total === 0 ? <p className="mt-3 text-sm text-slate-500">当前语料库暂无可建立索引的已完成文献分片。</p> : null}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
        <h4 className="font-medium text-slate-700">构建任务</h4><span>进行中 {indexes.data.activeCount} 条 · 共 {indexes.data.total} 条</span>
      </div>
      {indexes.data.items.length ? <ul className="mt-2 grid min-w-0 list-none grid-cols-1 gap-2 p-0" aria-label="索引构建任务">
        {indexes.data.items.map((job) => <li key={job.id} className="min-w-0 rounded-lg border border-slate-200 bg-white p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <p className="min-w-0 flex-[1_1_12rem] text-sm font-medium text-slate-800">{job.filename || "未命名文献"}</p>
            <span className={`rounded-full px-2 py-1 text-xs ${job.status === "failed" ? "bg-red-50 text-red-700" : job.status === "completed" ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-600"}`}>{statusLabels[job.status] ?? "状态待刷新"}</span>
          </div>
          <p className="mt-2 text-xs leading-5 text-slate-600">已处理 {job.processedChunks} / {job.totalChunks} · 新建 {job.embeddedChunks} · 复用 {job.reusedChunks} · 失败 {job.failedChunks}</p>
          <p className="mt-1 text-xs leading-5 text-slate-400">任务 {job.publicId.slice(0, 8)} · 创建 {timeLabel(job.createdAt) ?? "时间未知"}{job.completedAt ? ` · 结束 ${timeLabel(job.completedAt) ?? "时间未知"}` : ""}</p>
          {job.errorMessage ? <p className={`mt-2 text-xs leading-5 ${job.status === "failed" ? "text-red-700" : "text-slate-600"}`}>{job.errorMessage}</p> : null}
          {canWrite ? <div className="mt-2 flex flex-wrap gap-2">
            {activeStatuses.has(job.status) ? <button className="outline-btn max-w-full" type="button" disabled={pendingMutation} onClick={() => {
              setNotice(""); enqueue.reset(); cancel.mutate({ id: job.id, version: job.version });
            }}>{cancel.isPending && cancel.variables?.id === job.id ? "正在取消…" : "取消构建"}</button> : null}
            {terminalStatuses.has(job.status) ? <button className="outline-btn max-w-full" type="button" disabled={!canEnqueue || activeSources.has(job.corpusSourceId)}
              onClick={() => startEnqueue(job.corpusSourceId)}>{enqueue.isPending && enqueue.variables === job.corpusSourceId ? "正在提交…" : "重新提交"}</button> : null}
          </div> : null}
        </li>)}
      </ul> : <p className="mt-2 text-sm text-slate-500">暂无索引构建任务。</p>}
      {indexes.data.total > 20 ? <nav className="mt-3 flex flex-wrap items-center justify-end gap-3 text-xs text-slate-500" aria-label="索引任务分页">
        <span>第 {page} / {totalPages} 页</span>
        <button className="outline-btn inline-flex h-11 w-11 items-center justify-center !p-0" type="button" title="上一页" aria-label="索引任务上一页"
          disabled={page <= 1 || indexes.isFetching} onClick={() => setPage((value) => Math.max(1, value - 1))}><ChevronLeft className="h-4 w-4" aria-hidden="true" /></button>
        <button className="outline-btn inline-flex h-11 w-11 items-center justify-center !p-0" type="button" title="下一页" aria-label="索引任务下一页"
          disabled={page >= totalPages || indexes.isFetching} onClick={() => setPage((value) => value + 1)}><ChevronRight className="h-4 w-4" aria-hidden="true" /></button>
      </nav> : null}
    </> : null}
    {notice ? <p className="mt-3 text-sm text-emerald-700" role="status" aria-label="索引操作结果">{notice}</p> : null}
    {enqueue.error || cancel.error ? <p className="mt-3 text-sm text-red-700" role="alert">{enqueue.error?.message ?? cancel.error?.message}</p> : null}
  </section>;
}
