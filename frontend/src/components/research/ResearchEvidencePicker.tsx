import { FormEvent, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { ResearchSearchMode, ResearchSearchSource } from "./ResearchSearchPresentation";

type ClaimOption = { id: number; claimText: string };
type SupportType = "supports" | "contradicts" | "context";

export function ResearchEvidencePicker({ projectId, canWrite, claims, onAttached }: {
  projectId: number;
  canWrite: boolean;
  claims: ClaimOption[];
  onAttached: () => Promise<void> | void;
}) {
  const [draft, setDraft] = useState("");
  const [term, setTerm] = useState("");
  const [claimId, setClaimId] = useState(claims[0]?.id ?? 0);
  const [supportType, setSupportType] = useState<SupportType>("supports");
  const [chunkId, setChunkId] = useState(0);
  const [notice, setNotice] = useState("");
  const selectedClaimId = claims.some((claim) => claim.id === claimId) ? claimId : claims[0]?.id ?? 0;
  const search = useQuery({
    queryKey: ["research-evidence-search", projectId, term],
    queryFn: () => api.researchCorpora.chunks.search.query({ projectId, query: term, limit: 8 }),
    enabled: term.length > 0
  });
  const attach = useMutation({
    mutationFn: () => api.researchClaims.attachChunkEvidence.mutate({
      projectId,
      claimId: selectedClaimId,
      chunkId,
      supportType
    }),
    onSuccess: async (result) => {
      setNotice(result.created ? "全文分片已作为可追溯证据关联。" : "该全文证据已存在，已复用原记录。");
      await onAttached();
    }
  });

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    setChunkId(0);
    setNotice("");
    setTerm(draft.trim());
  }

  return <section className="mt-5 min-w-0 max-w-full rounded-xl border border-sky-200 bg-sky-50/40 p-4 [overflow-wrap:anywhere]" aria-labelledby="fulltext-evidence-picker-title">
    <h4 id="fulltext-evidence-picker-title" className="font-semibold text-slate-900">关联全文证据区域</h4>
    <p className="mt-1 text-xs leading-5 text-slate-600">检索已完成摄取的文献分片。页码、章节、字符范围和内容 hash 由服务器派生，不能手工伪造。</p>
    <form className="mt-3 flex flex-wrap gap-2" onSubmit={submitSearch}>
      <label className="min-w-0 max-w-full flex-[1_1_16rem] text-sm text-slate-700">全文证据检索
        <input className="mt-1 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2" value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={500} placeholder="输入原文中的术语、句子或事实" />
      </label>
      <button className="outline-btn self-end" type="submit" disabled={!draft.trim() || search.isFetching}>检索全文分片</button>
    </form>
    {search.isFetching ? <p className="mt-3 text-sm text-slate-500">正在检索已授权全文…</p> : null}
    {search.error ? <p className="mt-3 text-sm text-red-700" role="alert">全文检索失败：{search.error.message}</p> : null}
    {term && search.data && !search.isFetching && !search.error ? <div className="mt-3 min-w-0" role="region" aria-label="全文证据检索结果">
      <ResearchSearchMode result={search.data} scope="本项目可访问语料库" />
      {!search.data.items.length ? <p className="mt-3 text-sm text-amber-700">没有找到可关联的已完成全文分片。</p> : null}
      <div className="mt-3 grid min-w-0 grid-cols-1 gap-2">
      {search.data.items.map((item) => <article key={item.chunkId} className={`min-w-0 rounded-lg border bg-white p-3 ${chunkId === item.chunkId ? "border-sky-500 ring-2 ring-sky-100" : "border-slate-200"}`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 max-w-full flex-[1_1_16rem]"><ResearchSearchSource item={item} /></div>
          <button className="outline-btn shrink-0" type="button" disabled={!canWrite} onClick={() => { setChunkId(item.chunkId); setNotice(""); }}>选择该分片</button>
        </div>
        <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-700">{item.excerpt}</p>
        <code className="mt-2 block text-[11px] text-slate-400">sha256:{item.contentHash.slice(0, 16)}…</code>
      </article>)}
      </div>
    </div> : null}
    {chunkId ? <div className="mt-4 grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
      <label className="grid min-w-0 gap-1 text-sm text-slate-700">全文证据主张
        <select className="min-w-0 max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2" value={selectedClaimId} disabled={!canWrite} onChange={(event) => setClaimId(Number(event.target.value))}>
          {claims.map((claim) => <option key={claim.id} value={claim.id}>{claim.claimText.slice(0, 42)}</option>)}
        </select>
      </label>
      <label className="grid min-w-0 gap-1 text-sm text-slate-700">全文证据关系
        <select className="min-w-0 max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2" value={supportType} disabled={!canWrite} onChange={(event) => setSupportType(event.target.value as SupportType)}>
          <option value="supports">支持</option><option value="contradicts">反驳</option><option value="context">背景</option>
        </select>
      </label>
      <button className="btn primary md:col-span-2" type="button" disabled={!canWrite || !selectedClaimId || attach.isPending} onClick={() => attach.mutate()}>{attach.isPending ? "正在关联…" : "作为证据关联"}</button>
    </div> : null}
    {notice ? <p className="mt-3 text-sm text-emerald-700" role="status">{notice}</p> : null}
    {attach.error ? <p className="mt-3 text-sm text-red-700" role="alert">{attach.error.message}</p> : null}
  </section>;
}

export function ResearchEvidenceViewer({ projectId, evidenceId, onClose }: {
  projectId: number;
  evidenceId: number;
  onClose: () => void;
}) {
  const evidence = useQuery({
    queryKey: ["research-evidence-region", projectId, evidenceId],
    queryFn: () => api.researchClaims.evidenceById.query({ projectId, evidenceId })
  });
  return <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/40 p-4" role="dialog" aria-modal="true" aria-labelledby="evidence-region-viewer-title">
    <div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl">
      <div className="flex items-start justify-between gap-4"><div><h3 id="evidence-region-viewer-title" className="text-xl font-semibold text-slate-900">查看证据区域</h3><p className="mt-1 text-sm text-slate-500">回看当前仍获授权的解析原文分片，不代表已实现 PDF 原页高亮。</p></div><button className="outline-btn" type="button" onClick={onClose}>关闭</button></div>
      {evidence.isLoading ? <div className="empty-state">正在校验来源授权与内容 hash…</div> : null}
      {evidence.error ? <p className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">证据读取失败：{evidence.error.message}</p> : null}
      {evidence.data ? <div className="mt-5">
        <div className="rounded-xl bg-slate-50 p-4"><p className="font-medium text-slate-900">{evidence.data.sourceTitle}</p><p className="mt-1 text-sm text-slate-600">{evidence.data.locator}</p><code className="mt-2 block break-all text-[11px] text-slate-400">sha256:{evidence.data.contentHash}</code></div>
        {evidence.data.availability === "available" && evidence.data.content !== null
          ? <pre className="mt-4 whitespace-pre-wrap rounded-xl border border-slate-200 bg-white p-4 font-sans text-sm leading-7 text-slate-800">{evidence.data.content}</pre>
          : <p className="mt-4 rounded-xl bg-amber-50 p-4 text-sm leading-6 text-amber-800">来源已经撤销或派生分片已失效。历史定位与 hash 仍保留，但正文不再提供。</p>}
      </div> : null}
    </div>
  </div>;
}
