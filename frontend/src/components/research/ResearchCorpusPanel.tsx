import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { API_ORIGIN } from "@/lib/api";
import { getStoredToken } from "@/lib/auth";
import { api } from "@/lib/api";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ResearchSummaryPanel } from "@/components/research/ResearchSummaryPanel";
import { ResearchSearchMode, ResearchSearchSource } from "./ResearchSearchPresentation";
import { ResearchIndexPanel } from "./ResearchIndexPanel";
import { createCorpusUploadRetryCache, publicationBlocked, type CorpusUploadInput, type PublicationStatus } from "@/lib/research-upload";
import "./ResearchCorpusPanel.css";

const statusLabel: Record<string, string> = {
  queued: "等待处理", running: "处理中", paused: "已暂停", completed: "已完成", failed: "失败", cancelled: "已取消"
};

type UploadResponse = {
  corpusSourceId?: number;
  idempotent?: boolean;
  deduplicated?: boolean;
  reused?: { object?: boolean; source?: boolean; snapshot?: boolean; corpusSource?: boolean; job?: boolean };
  job?: { id: number; publicId: string; status: string; version: number; publicationStatus?: PublicationStatus };
  ingestion?: { id: number; publicId: string; status: string; version: number; publicationStatus?: PublicationStatus };
  message?: string;
};

type IngestionTransition = {
  action: "pause" | "resume" | "cancel" | "retry";
  id: number;
  version: number;
  projectId: number;
  corpusId: number;
  publicationStatus?: PublicationStatus;
  source?: { originalFilename: string; byteSize: number };
};

type ChunkSearchRequest = {
  query?: string;
  queryChunkId?: number;
};

function researchFileMime(file: File): string {
  if (file.type) return file.type;
  const name = file.name.toLowerCase();
  if (name.endsWith(".md") || name.endsWith(".markdown")) return "text/markdown";
  if (name.endsWith(".txt")) return "text/plain";
  if (name.endsWith(".pdf")) return "application/pdf";
  if (name.endsWith(".docx")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  return "application/octet-stream";
}

export function ResearchCorpusPanel(props: {
  projectId: number;
  role: string;
  projectStatus: string;
}) {
  const queryClient = useQueryClient();
  const canWrite = props.projectStatus === "active" && (props.role === "owner" || props.role === "editor");
  const [selectedCorpusId, setSelectedCorpusId] = useState<number | null>(null);
  const [corpusName, setCorpusName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadRetryCache = useRef(createCorpusUploadRetryCache());
  const uploadScope = useRef({ projectId: props.projectId, corpusId: selectedCorpusId, file });
  uploadScope.current = { projectId: props.projectId, corpusId: selectedCorpusId, file };
  const [licenseConfirmed, setLicenseConfirmed] = useState(false);
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<{ corpusSourceId: number; ingestionId: number } | null>(null);
  const [searchDraft, setSearchDraft] = useState("");
  const [searchRequest, setSearchRequest] = useState<ChunkSearchRequest | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<{
    id: number;
    version: number;
    originalFilename: string;
  } | null>(null);

  const corpora = useQuery({
    queryKey: ["research-corpora", props.projectId],
    queryFn: () => api.researchCorpora.list.query({ projectId: props.projectId, status: "active" })
  });
  useEffect(() => {
    const items = corpora.data?.items ?? [];
    if (!items.length) setSelectedCorpusId(null);
    else if (selectedCorpusId === null || !items.some((item) => item.id === selectedCorpusId)) setSelectedCorpusId(items[0]!.id);
  }, [corpora.data?.items, selectedCorpusId]);

  const ingestions = useQuery({
    queryKey: ["research-ingestions", props.projectId, selectedCorpusId],
    queryFn: () => api.researchCorpora.ingestions.list.query({
      projectId: props.projectId, corpusId: selectedCorpusId!, status: "all", limit: 50
    }),
    enabled: selectedCorpusId !== null,
    refetchInterval: (query) => {
      const jobs = query.state.data?.items ?? [];
      if (jobs.some((job) => !publicationBlocked(job) && (job.status === "queued" || job.status === "running"))) return 2_500;
      return jobs.some((job) => job.publicationStatus === "pending" && job.status !== "cancelled") ? 5_000 : false;
    }
  });
  const terminalIngestionSignature = useMemo(() => (ingestions.data?.items ?? [])
    .filter((job) => job.status === "completed" || job.status === "failed" || job.status === "cancelled")
    .map((job) => `${job.id}:${job.version}:${job.status}`)
    .sort()
    .join("|"), [ingestions.data?.items]);
  const sources = useQuery({
    queryKey: ["research-corpus-sources", props.projectId, selectedCorpusId],
    queryFn: () => api.researchCorpora.sources.list.query({
      projectId: props.projectId, corpusId: selectedCorpusId!, status: "all", limit: 100
    }),
    enabled: selectedCorpusId !== null
  });
  useEffect(() => {
    if (selectedCorpusId === null || !terminalIngestionSignature) return;
    // ingestion 完成与 corpus source 进入 ready 在同一事务提交。轮询观察到终态后
    // 主动刷新来源，避免页面仍拿着上传时的 queued 快照，导致摘要入口必须刷新才出现。
    void queryClient.invalidateQueries({ queryKey: ["research-corpus-sources", props.projectId, selectedCorpusId] });
  }, [props.projectId, queryClient, selectedCorpusId, terminalIngestionSignature]);
  const blocks = useQuery({
    queryKey: ["research-block-preview", props.projectId, preview],
    queryFn: () => api.researchCorpora.blocks.sample.query({
      projectId: props.projectId,
      corpusSourceId: preview!.corpusSourceId,
      ingestionId: preview!.ingestionId,
      afterOrdinal: -1,
      limit: 8
    }),
    enabled: preview !== null
  });
  const chunkSearch = useQuery({
    queryKey: ["research-chunk-search", props.projectId, selectedCorpusId, searchRequest],
    queryFn: () => api.researchCorpora.chunks.search.query({
      projectId: props.projectId,
      corpusId: selectedCorpusId ?? undefined,
      query: searchRequest?.query,
      queryChunkId: searchRequest?.queryChunkId,
      limit: 8
    }),
    enabled: searchRequest !== null
  });

  const createCorpus = useMutation({
    mutationFn: () => api.researchCorpora.create.mutate({ projectId: props.projectId, name: corpusName.trim() }),
    onSuccess: async (created) => {
      setCorpusName("");
      setSelectedCorpusId(created.id);
      setNotice("语料库已建立，可以上传研究文献。");
      await queryClient.invalidateQueries({ queryKey: ["research-corpora", props.projectId] });
    }
  });
  const upload = useMutation({
    mutationFn: async (input: CorpusUploadInput) => {
      const key = await uploadRetryCache.current.get(input);
      const token = getStoredToken();
      const endpoint = `${API_ORIGIN}/api/research-ingestions/upload?projectId=${input.projectId}&corpusId=${input.corpusId}`;
      const response = await fetch(endpoint, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": researchFileMime(input.file),
          "x-file-name": encodeURIComponent(input.file.name),
          "x-idempotency-key": key,
          "x-license-confirmed": "true",
          ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {})
        },
        body: input.file
      }).catch(() => { throw new Error("上传中断或未确认完成，请重新上传同一文件。"); });
      const payload = await response.json().catch(() => ({ message: "上传响应无法解析" })) as UploadResponse;
      if (!response.ok) throw new Error(payload.message || `上传失败（${response.status}）`);
      if (!payload.job && !payload.ingestion) throw new Error("上传结果尚未确认，请重新上传同一文件。");
      return { payload, key };
    },
    onSuccess: ({ payload: result, key }, input) => {
      const job = result.job ?? result.ingestion;
      const blocked = job && publicationBlocked(job);
      if (!blocked) uploadRetryCache.current.complete(key);
      const current = uploadScope.current;
      if (current.projectId !== input.projectId || current.corpusId !== input.corpusId || current.file !== input.file) return;
      if (blocked) {
        setNotice("上传尚未完成，请重新上传同一文件；也可取消待上传任务。");
        return;
      }
      setNotice(`${result.idempotent || result.deduplicated ? "已复用相同内容，" : "文件已进入私有对象存储，"}${job ? `摄取任务状态：${statusLabel[job.status] ?? job.status}` : "摄取任务已创建"}。`);
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
      setLicenseConfirmed(false);
    },
    onSettled: async (_result, _error, input) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["research-ingestions", input.projectId, input.corpusId] }),
        queryClient.invalidateQueries({ queryKey: ["research-corpus-sources", input.projectId, input.corpusId] })
      ]);
    }
  });
  useEffect(() => { upload.reset(); }, [props.projectId, selectedCorpusId, upload.reset]);
  useEffect(() => { setNotice(""); }, [props.projectId]);
  const revokeSource = useMutation({
    mutationFn: (source: { id: number; version: number }) => api.researchCorpora.sources.revoke.mutate({
      projectId: props.projectId,
      corpusSourceId: source.id,
      expectedVersion: source.version,
      scope: "corpus",
      reason: "用户在科研工作区主动撤销该语料来源"
    }),
    onSuccess: async () => {
      setPendingRevoke(null);
      setPreview(null);
      setNotice("语料来源已撤销，相关解析块、检索分片与向量已清除。原始对象仅在本项目其他语料库仍引用时保留。");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["research-corpus-sources", props.projectId, selectedCorpusId] }),
        queryClient.invalidateQueries({ queryKey: ["research-ingestions", props.projectId, selectedCorpusId] }),
        queryClient.invalidateQueries({ queryKey: ["research-index-status", props.projectId, selectedCorpusId] }),
        queryClient.invalidateQueries({ queryKey: ["research-chunk-search", props.projectId, selectedCorpusId] }),
        queryClient.invalidateQueries({ queryKey: ["research-evidence-search", props.projectId] }),
        queryClient.invalidateQueries({ queryKey: ["research-claims", props.projectId] }),
        queryClient.invalidateQueries({ queryKey: ["research-summary-jobs", props.projectId] }),
        queryClient.resetQueries({ queryKey: ["research-summary-detail", props.projectId] }),
        queryClient.resetQueries({ queryKey: ["research-evidence-region", props.projectId] })
      ]);
    }
  });
  const transition = useMutation({
    mutationFn: async (input: IngestionTransition) => {
      if (publicationBlocked({ status: "", publicationStatus: input.publicationStatus }) && input.action !== "cancel") throw new Error("请重新上传同一文件，或取消待上传任务。");
      const payload = { projectId: input.projectId, ingestionId: input.id, expectedVersion: input.version };
      if (input.action === "pause") return api.researchCorpora.ingestions.pause.mutate(payload);
      if (input.action === "resume") return api.researchCorpora.ingestions.resume.mutate(payload);
      if (input.action === "cancel") return api.researchCorpora.ingestions.cancel.mutate(payload);
      return api.researchCorpora.ingestions.retry.mutate(payload);
    },
    onSuccess: (_result, input) => {
      if (input.action !== "cancel") return;
      uploadRetryCache.current.cancelSource(input.projectId, input.corpusId, input.source);
      if (uploadScope.current.projectId === input.projectId && uploadScope.current.corpusId === input.corpusId) upload.reset();
    },
    onSettled: async (_result, _error, input) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["research-ingestions", input.projectId, input.corpusId] }),
        queryClient.invalidateQueries({ queryKey: ["research-corpus-sources", input.projectId, input.corpusId] })
      ]);
    }
  });

  const activeCount = useMemo(() => (ingestions.data?.items ?? []).filter((job) => !publicationBlocked(job) && (job.status === "queued" || job.status === "running")).length, [ingestions.data?.items]);
  const pendingUploadCount = (ingestions.data?.items ?? []).filter((job) => publicationBlocked(job) && job.status !== "cancelled").length;

  function transitionJob(action: IngestionTransition["action"], job: { id: number; version: number; corpusSourceId: number; publicationStatus?: PublicationStatus }) {
    if (selectedCorpusId === null) return;
    transition.mutate({ action, id: job.id, version: job.version, projectId: props.projectId, corpusId: selectedCorpusId,
      publicationStatus: job.publicationStatus, source: sources.data?.items.find((source) => source.id === job.corpusSourceId) });
  }

  function submitCorpus(event: FormEvent) {
    event.preventDefault();
    if (canWrite && corpusName.trim()) createCorpus.mutate();
  }
  function submitUpload(event: FormEvent) {
    event.preventDefault();
    setNotice("");
    if (canWrite && file && licenseConfirmed && selectedCorpusId !== null && !upload.isPending && !transition.isPending) upload.mutate({ projectId: props.projectId, corpusId: selectedCorpusId, file });
  }
  function submitSearch(event: FormEvent) {
    event.preventDefault();
    const query = searchDraft.trim();
    if (query) setSearchRequest({ query });
  }

  return (
    <section className="research-corpus-panel rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-labelledby="research-corpus-title">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 id="research-corpus-title" className="text-xl font-semibold text-slate-900">长文献语料库</h2>
          <p className="mt-1 text-sm text-slate-500">原始文件私有、内容寻址且不可变；解析块与检索分片可由版本化解析器重建。</p>
        </div>
        <span className="rounded-full bg-blue-50 px-3 py-1 text-sm text-blue-700">{activeCount ? `${activeCount} 个任务处理中` : pendingUploadCount ? `${pendingUploadCount} 个文件待重新上传` : "队列空闲"}</span>
      </div>

      <div className="research-corpus-layout mt-5 grid gap-5">
        <div className="research-corpus-upload grid content-start gap-4">
          <label className="grid gap-1 text-sm font-medium text-slate-700">当前语料库
            <select className="rounded-lg border border-slate-300 px-3 py-2" disabled={upload.isPending} value={selectedCorpusId ?? ""} onChange={(event) => { setSelectedCorpusId(Number(event.target.value) || null); setSearchRequest((current) => current?.queryChunkId ? null : current); setNotice(""); }}>
              <option value="">请选择</option>
              {(corpora.data?.items ?? []).map((corpus) => <option key={corpus.id} value={corpus.id}>{corpus.name}</option>)}
            </select>
          </label>
          <form className="grid gap-2" onSubmit={submitCorpus}>
            <label className="grid gap-1 text-sm font-medium text-slate-700">新建语料库
              <input className="rounded-lg border border-slate-300 px-3 py-2" maxLength={255} value={corpusName} onChange={(event) => setCorpusName(event.target.value)} placeholder="例如：具身智能核心文献" />
            </label>
            <button className="outline-btn" type="submit" disabled={!canWrite || !corpusName.trim() || createCorpus.isPending || upload.isPending}>{createCorpus.isPending ? "正在建立…" : "建立语料库"}</button>
          </form>
          <form className="grid gap-2 border-t border-slate-200 pt-4" onSubmit={submitUpload}>
            <label className="grid gap-1 text-sm font-medium text-slate-700">上传文献文件
              <input ref={fileInput} disabled={upload.isPending} className="rounded-lg border border-slate-300 px-3 py-2 text-sm" type="file" accept=".txt,.md,.markdown,.pdf,.docx,text/plain,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" onChange={(event) => { setFile(event.target.files?.[0] ?? null); upload.reset(); setNotice(""); }} />
            </label>
            <label className="flex items-start gap-2 text-xs leading-5 text-slate-600">
              <input className="mt-1 h-4 w-4" type="checkbox" checked={licenseConfirmed} onChange={(event) => setLicenseConfirmed(event.target.checked)} />
              我确认有权将该文件用于本项目的科研分析。
            </label>
            <button className="btn primary" type="submit" disabled={!canWrite || selectedCorpusId === null || !file || !licenseConfirmed || upload.isPending || transition.isPending}>{upload.isPending ? "正在校验并上传…" : upload.isError ? "重新上传同一文件" : "上传并进入摄取队列"}</button>
            <p className="text-xs leading-5 text-slate-500">支持 UTF-8 TXT/Markdown、文本型 PDF 与 DOCX；加密、损坏、扫描型空文本、宏或异常压缩文件会安全拒绝并给出明确原因。</p>
          </form>
          {selectedCorpusId !== null ? <div className="border-t border-slate-200 pt-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-800">语料来源</h3>
              <span className="text-xs text-slate-400">{sources.data?.items.length ?? 0} 项</span>
            </div>
            <div className="mt-2 grid gap-2">
              {(sources.data?.items ?? []).map((source) => <div key={source.id} className="research-corpus-source-card rounded-lg border border-slate-200 px-3 py-2 text-xs">
                <div className="flex items-start justify-between gap-3">
                  <span className="min-w-0 break-all font-medium text-slate-700">{source.originalFilename}</span>
                  {source.status === "revoked"
                    ? <span className="shrink-0 text-slate-400">已撤销</span>
                    : canWrite ? <button className="shrink-0 text-red-600 hover:underline" type="button" onClick={() => setPendingRevoke({ id: source.id, version: source.version, originalFilename: source.originalFilename })}>撤销</button> : null}
                </div>
                <p className="mt-1 text-slate-400">{source.detectedFormat} · {source.mediaType} · {Math.max(1, Math.ceil(Number(source.byteSize) / 1024)).toLocaleString()} KB</p>
              </div>)}
              {sources.isLoading ? <p className="text-xs text-slate-400">正在读取来源…</p> : !sources.data?.items.length ? <p className="text-xs text-slate-400">暂无来源。</p> : null}
            </div>
          </div> : null}
          {notice ? <p className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700" role="status" aria-label="语料库操作结果">{notice}</p> : null}
          {createCorpus.error || upload.error || revokeSource.error || transition.error ? <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">{createCorpus.error?.message ?? upload.error?.message ?? revokeSource.error?.message ?? transition.error?.message}</p> : null}
        </div>

        <div className="min-w-0">
          <div className="research-corpus-table overflow-x-auto rounded-xl border border-slate-200" role="region" aria-label="摄取任务列表" tabIndex={0}>
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead className="bg-slate-50 text-xs text-slate-500"><tr><th className="px-3 py-2">任务</th><th className="px-3 py-2">状态</th><th className="px-3 py-2">阶段</th><th className="px-3 py-2">进度</th><th className="px-3 py-2">操作</th></tr></thead>
              <tbody>
                {(ingestions.data?.items ?? []).map((job) => (
                  <tr key={job.id} className="border-t border-slate-100 align-top">
                    <td className="px-3 py-3"><span className="font-medium text-slate-800">{job.publicId.slice(0, 8)}</span><div className="mt-1 text-xs text-slate-400">v{job.version}</div></td>
                    <td className="px-3 py-3"><span className={`rounded-full px-2 py-1 text-xs ${job.status === "completed" ? "bg-emerald-50 text-emerald-700" : job.status === "failed" ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-700"}`}>{job.status !== "cancelled" && publicationBlocked(job) ? "上传待完成" : statusLabel[job.status] ?? job.status}</span>{publicationBlocked(job) && job.status !== "cancelled" ? <p className="mt-2 max-w-xs text-xs text-amber-700">文件尚不可用，请重新上传同一文件；也可取消此任务。</p> : null}{job.errorMessage ? <p className="mt-2 max-w-xs text-xs text-red-600">{job.errorMessage}</p> : null}</td>
                    <td className="px-3 py-3 text-slate-600">{publicationBlocked(job) && job.status !== "cancelled" ? "等待重新上传" : job.phase}</td>
                    <td className="px-3 py-3 text-xs text-slate-500"><div>{job.processedBlocks} blocks</div><div>{job.processedChunks} chunks</div></td>
                    <td className="px-3 py-3"><div className="flex flex-wrap gap-2">
                      {canWrite && !publicationBlocked(job) && (job.status === "queued" || job.status === "running") ? <button disabled={transition.isPending} className="text-xs text-[#1789ee] hover:underline" type="button" onClick={() => transitionJob("pause", job)}>暂停</button> : null}
                      {canWrite && !publicationBlocked(job) && job.status === "paused" ? <button disabled={transition.isPending} className="text-xs text-[#1789ee] hover:underline" type="button" onClick={() => transitionJob("resume", job)}>恢复</button> : null}
                      {canWrite && ["queued", "running", "paused", "failed"].includes(job.status) ? <button disabled={transition.isPending || upload.isPending} className="text-xs text-red-600 hover:underline" type="button" onClick={() => transitionJob("cancel", job)}>取消</button> : null}
                      {canWrite && !publicationBlocked(job) && job.status === "failed" ? <button disabled={transition.isPending} className="text-xs text-[#1789ee] hover:underline" type="button" onClick={() => transitionJob("retry", job)}>重试</button> : null}
                      {!publicationBlocked(job) && job.status === "completed" ? <button className="text-xs text-[#1789ee] hover:underline" type="button" onClick={() => setPreview({ corpusSourceId: job.corpusSourceId, ingestionId: job.id })}>查看解析</button> : null}
                    </div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!selectedCorpusId ? <div className="empty-state">先建立或选择一个语料库。</div> : ingestions.isLoading ? <div className="empty-state">正在读取摄取队列…</div> : !ingestions.data?.items.length ? <div className="empty-state">该语料库尚无摄取任务。</div> : null}

          {selectedCorpusId !== null ? <ResearchIndexPanel key={`${props.projectId}:${selectedCorpusId}`}
            projectId={props.projectId} corpusId={selectedCorpusId} canWrite={canWrite}
            ingestionSignature={terminalIngestionSignature} /> : null}

          <form className="research-corpus-search mt-4 flex gap-2" onSubmit={submitSearch}>
            <input className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm" aria-label="语料库分片检索" maxLength={500} value={searchDraft} onChange={(event) => setSearchDraft(event.target.value)} placeholder="在已完成的文献分片中检索" />
            <button className="outline-btn" type="submit" disabled={!searchDraft.trim() || chunkSearch.isFetching}>检索</button>
          </form>
          {blocks.data?.items.length ? <div className="mt-4 rounded-xl bg-slate-50 p-4"><h3 className="text-sm font-semibold text-slate-800">解析抽样</h3>{blocks.data.items.map((block) => <article key={block.id} className="mt-3 border-t border-slate-200 pt-3"><p className="text-xs text-slate-500">#{block.ordinal} · {block.blockKind}</p><p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-slate-700">{block.content}</p></article>)}</div> : null}
          {chunkSearch.isFetching ? <p className="mt-3 text-sm text-slate-500" role="status" aria-label="语料库检索状态">正在检索已授权全文…</p> : null}
          {chunkSearch.error ? <p className="mt-3 break-words text-sm text-red-700" role="alert">全文检索失败：{chunkSearch.error.message}</p> : null}
          {searchRequest && chunkSearch.data && !chunkSearch.isFetching && !chunkSearch.error ? <div className="mt-4 min-w-0 rounded-xl bg-blue-50/60 p-4 [overflow-wrap:anywhere]" role="region" aria-label="语料库检索结果">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-800">{searchRequest.queryChunkId ? "相似片段" : "分片命中"}</h3>
              <ResearchSearchMode result={chunkSearch.data} scope={selectedCorpusId !== null ? "当前语料库" : "本项目可访问语料库"} />
            </div>
            {!chunkSearch.data.items.length ? <p className="mt-3 text-sm text-slate-600">没有找到匹配的已完成文献分片。</p> : null}
            {chunkSearch.data.items.map((item) => <article key={item.chunkId} className="mt-3 min-w-0 border-t border-blue-100 pt-3">
              <ResearchSearchSource item={item} />
              <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-700">{item.excerpt}</p>
              <button className="mt-2 text-xs font-medium text-[#1789ee] hover:underline" type="button" onClick={() => setSearchRequest({ queryChunkId: item.chunkId })} disabled={chunkSearch.isFetching}>查找相似片段</button>
            </article>)}
          </div> : null}
          <ResearchSummaryPanel projectId={props.projectId} sources={sources.data?.items ?? []} canWrite={canWrite} />
        </div>
      </div>
      <ConfirmDialog
        open={Boolean(pendingRevoke)}
        title="撤销语料来源"
        description={pendingRevoke ? `确定从当前语料库撤销「${pendingRevoke.originalFilename}」吗？相关解析块、检索分片和向量会立即清除，操作会写入审计记录。` : undefined}
        confirmText={revokeSource.isPending ? "正在撤销…" : "确认撤销"}
        onConfirm={() => { if (pendingRevoke && !revokeSource.isPending) revokeSource.mutate(pendingRevoke); }}
        onCancel={() => { if (!revokeSource.isPending) setPendingRevoke(null); }}
      />
    </section>
  );
}
