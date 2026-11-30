import { useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";

export type ReadyResearchContextPacket = {
  id: string;
  packetHash: string;
};

type PacketDetail = Awaited<ReturnType<typeof api.researchContextPackets.byId.query>>;

const reasonLabel: Record<string, string> = {
  selected_direct: "选中：直接检索证据",
  selected_ancestor: "选中：分层摘要祖先",
  rejected_duplicate: "淘汰：内容重复",
  rejected_source_cap: "淘汰：单来源上限",
  rejected_budget: "淘汰：超出 token 预算",
  rejected_low_score: "淘汰：相关性不足"
};

function requestKey(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (value) => {
    const random = Math.floor(Math.random() * 16);
    return (value === "x" ? random : (random & 0x3) | 0x8).toString(16);
  });
}

export function ResearchContextPacketPanel(props: {
  projectId: number;
  planId: string;
  planVersionId: string;
  planContentHash: string;
  objective: string;
  canWrite: boolean;
  onReady: (packet: ReadyResearchContextPacket | null) => void;
}) {
  const [corpora, setCorpora] = useState<Array<{ id: number; name: string }>>([]);
  const [selectedCorpusIds, setSelectedCorpusIds] = useState<number[]>([]);
  const [query, setQuery] = useState(props.objective);
  const [maxTokens, setMaxTokens] = useState(16_000);
  const [maxItemsPerSource, setMaxItemsPerSource] = useState(4);
  const [detail, setDetail] = useState<PacketDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setDetail(null);
    props.onReady(null);
    setQuery(props.objective);
    void Promise.all([
      api.researchCorpora.list.query({ projectId: props.projectId, status: "active" }),
      api.researchContextPackets.list.query({ projectId: props.projectId, planId: props.planId, limit: 20 })
    ]).then(async ([corpusResult, packetResult]) => {
      if (!active) return;
      const nextCorpora = corpusResult.items.map((item) => ({ id: item.id, name: item.name }));
      setCorpora(nextCorpora);
      setSelectedCorpusIds(nextCorpora.map((item) => item.id));
      const current = packetResult.items.find((item) => item.planVersionId === props.planVersionId
        && item.planContentHash === props.planContentHash && item.status === "ready");
      if (!current) return;
      const loaded = await api.researchContextPackets.byId.query({ projectId: props.projectId, packetId: current.id });
      if (!active) return;
      setDetail(loaded);
      props.onReady(loaded.packet.effectiveStatus === "ready" && loaded.packet.contentAvailable && typeof loaded.packet.packetHash === "string"
        ? { id: loaded.packet.id, packetHash: loaded.packet.packetHash }
        : null);
    }).catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : "上下文包配置读取失败"); });
    return () => { active = false; };
  }, [props.projectId, props.planId, props.planVersionId, props.planContentHash, props.objective, props.onReady]);

  const selectedItems = useMemo(() => detail?.items.filter((item) => item.decision === "selected") ?? [], [detail]);
  const rejectedItems = useMemo(() => detail?.items.filter((item) => item.decision === "rejected") ?? [], [detail]);

  function toggleCorpus(id: number) {
    setSelectedCorpusIds((items) => items.includes(id) ? items.filter((item) => item !== id) : [...items, id].sort((left, right) => left - right));
    setDetail(null);
    props.onReady(null);
  }

  async function build() {
    if (busy || !props.canWrite || !query.trim() || !selectedCorpusIds.length) return;
    setBusy(true);
    setError("");
    props.onReady(null);
    try {
      const created = await api.researchContextPackets.create.mutate({
        projectId: props.projectId,
        planId: props.planId,
        planVersionId: props.planVersionId,
        planContentHash: props.planContentHash,
        corpusIds: selectedCorpusIds,
        query: query.trim(),
        maxTokens,
        maxItemsPerSource,
        requestKey: requestKey()
      });
      const loaded = await api.researchContextPackets.byId.query({ projectId: props.projectId, packetId: created.packet.id });
      setDetail(loaded);
      props.onReady(loaded.packet.effectiveStatus === "ready" && loaded.packet.contentAvailable && typeof loaded.packet.packetHash === "string"
        ? { id: loaded.packet.id, packetHash: loaded.packet.packetHash }
        : null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "上下文包构建失败");
    } finally {
      setBusy(false);
    }
  }

  const packet = detail?.packet;
  const ready = packet?.effectiveStatus === "ready" && packet.contentAvailable && typeof packet.packetHash === "string";

  return <section className="mt-3 rounded-xl border border-violet-200 bg-white p-3" aria-label="研究上下文包">
    <div className="flex items-center justify-between gap-2"><b className="text-xs text-slate-700">精确计划版本的上下文包</b>{packet ? <span className={`rounded-full px-2 py-1 text-[10px] ${ready ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-700"}`}>{ready ? "可绑定" : "已失效"}</span> : null}</div>
    <p className="mb-0 mt-1 text-[10px] leading-4 text-slate-400">只从选中语料库的当前解析代检索；保存 token 预算、来源覆盖、选中与淘汰理由，并以哈希绑定本计划版本。</p>

    <fieldset className="mt-3 rounded-lg border border-slate-100 p-2">
      <legend className="px-1 text-[11px] font-semibold text-slate-600">来源范围</legend>
      <div className="grid gap-1">{corpora.map((corpus) => <label key={corpus.id} className="flex items-center gap-2 text-[11px] text-slate-600"><input className="h-3.5 w-3.5" type="checkbox" checked={selectedCorpusIds.includes(corpus.id)} onChange={() => toggleCorpus(corpus.id)} />{corpus.name}</label>)}</div>
      {!corpora.length ? <p className="m-0 text-[11px] text-amber-700">当前项目没有可用语料库，需先在科研工作区摄取文献。</p> : null}
    </fieldset>

    <label className="mt-2 block text-[11px] font-semibold text-slate-600">本轮检索问题
      <textarea className="mt-1 min-h-16 w-full rounded-lg border border-slate-200 p-2 text-xs leading-5" maxLength={4000} value={query} onChange={(event) => { setQuery(event.target.value); setDetail(null); props.onReady(null); }} />
    </label>
    <div className="mt-2 grid grid-cols-2 gap-2">
      <label className="text-[11px] text-slate-600">Token 预算<input className="mt-1 h-8 w-full rounded-lg border border-slate-200 px-2 text-xs" type="number" min={512} max={100000} value={maxTokens} onChange={(event) => { setMaxTokens(Number(event.target.value)); setDetail(null); props.onReady(null); }} /></label>
      <label className="text-[11px] text-slate-600">每来源上限<input className="mt-1 h-8 w-full rounded-lg border border-slate-200 px-2 text-xs" type="number" min={1} max={10} value={maxItemsPerSource} onChange={(event) => { setMaxItemsPerSource(Number(event.target.value)); setDetail(null); props.onReady(null); }} /></label>
    </div>
    <button className="btn primary mt-3 w-full" type="button" disabled={!props.canWrite || busy || !selectedCorpusIds.length || !query.trim() || maxTokens < 512 || maxTokens > 100000 || maxItemsPerSource < 1 || maxItemsPerSource > 10} onClick={() => void build()}>{busy ? "正在检索并计算预算…" : detail ? "按当前设置重新构建" : "构建并冻结上下文包"}</button>
    {error ? <p className="mt-2 rounded-lg bg-red-50 p-2 text-[11px] text-red-700" role="alert">{error}</p> : null}

    {packet ? <div className="mt-3 rounded-lg bg-violet-50 p-3">
      <div className="grid grid-cols-2 gap-2 text-[11px] text-slate-600"><span>Token：<b>{packet.usedTokens.toLocaleString()}</b> / {packet.maxTokens.toLocaleString()}</span><span>证据：<b>{packet.selectedCount}</b> / {packet.candidateCount}</span><span>来源覆盖：<b>{packet.selectedSourceCount}</b> / {packet.eligibleSourceCount}</span><span>状态：<b>{packet.effectiveStatus}</b></span></div>
      {packet.packetHash ? <code className="mt-2 block overflow-hidden text-ellipsis whitespace-nowrap rounded bg-white px-2 py-1 text-[10px] text-violet-700" title={packet.packetHash}>packet sha256:{packet.packetHash.slice(0, 16)}…</code> : null}
      <details className="mt-2" open><summary className="cursor-pointer text-[11px] font-semibold text-violet-800">选中证据（{selectedItems.length}）</summary><ol className="mt-2 space-y-1 pl-0">{selectedItems.map((item) => <li key={`${item.ordinal}:${item.itemHash}`} className="rounded bg-white p-2 text-[10px] text-slate-600"><span className="font-semibold text-emerald-700">{reasonLabel[item.reason] ?? item.reason}</span> · {item.sourceTitle} · {item.estimatedTokens} tokens{item.level ? ` · ${item.level}` : ""}{item.excerpt ? <p className="mb-0 mt-1 line-clamp-3 leading-4 text-slate-500">{item.excerpt}</p> : null}</li>)}</ol></details>
      <details className="mt-2"><summary className="cursor-pointer text-[11px] font-semibold text-violet-800">淘汰候选（{rejectedItems.length}）</summary><ol className="mt-2 space-y-1 pl-0">{rejectedItems.map((item) => <li key={`${item.ordinal}:${item.itemHash}`} className="rounded bg-white p-2 text-[10px] text-slate-500"><span className="font-semibold text-amber-700">{reasonLabel[item.reason] ?? item.reason}</span> · {item.sourceTitle} · {item.estimatedTokens} tokens</li>)}</ol></details>
    </div> : null}
  </section>;
}
