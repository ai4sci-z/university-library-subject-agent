import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { api } from "@/lib/api";
import {
  type EvalDatasetKind,
  evalDatasetKind,
  evalMaturity,
  evalTraceScopeLabel,
  formatCount,
  hasCompleteEvalProductLineage,
  judgePairOutcomeLabel,
  judgePairStatusLabel,
  maturityLabel,
  normalizeEvalCases,
  normalizeEvalDatasetOptions,
  normalizeEvalJudgeCanarySummary,
  normalizeEvalLedger,
  normalizeEvalRunProgress
} from "./research-eval-view";

type EvalRun = Awaited<ReturnType<typeof api.researchEvals.list.query>>["items"][number];

function requestKey(prefix: string): string {
  const suffix = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}-${suffix}`;
}

function statusLabel(status: string) {
  if (status === "queued") return "排队中";
  if (status === "running") return "运行中";
  if (status === "completed") return "已通过";
  if (status === "failed") return "未通过";
  if (status === "cancelled") return "已取消";
  if (status === "stale") return "输入或权限已失效";
  return status;
}

function statusClass(status: string) {
  if (status === "completed") return "bg-emerald-50 text-emerald-700";
  if (status === "failed" || status === "stale") return "bg-red-50 text-red-700";
  if (status === "queued" || status === "running") return "bg-blue-50 text-blue-700";
  return "bg-slate-100 text-slate-700";
}

function formatTime(value: Date | string | null) {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { hour12: false });
}

export function ResearchEvalPanel(props: { projectId: number; canWrite: boolean }) {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState("");
  const [notice, setNotice] = useState("");
  const [datasetKind, setDatasetKind] = useState<EvalDatasetKind>("canary");
  const [seedRunPublicId, setSeedRunPublicId] = useState("");
  const [batchRunPublicIds, setBatchRunPublicIds] = useState<string[]>([]);

  const processing = useQuery({
    queryKey: ["research-eval-processing", props.projectId],
    queryFn: () => api.researchEvals.processing.query({ projectId: props.projectId })
  });
  const runs = useQuery({
    queryKey: ["research-eval-runs", props.projectId],
    queryFn: () => api.researchEvals.list.query({ projectId: props.projectId, limit: 50 }),
    refetchInterval: (query) => query.state.data?.items.some((item) => item.status === "queued" || item.status === "running") ? 1200 : false
  });
  const datasetOptions = useMemo(() => normalizeEvalDatasetOptions(processing.data as unknown), [processing.data]);
  const selectedDataset = datasetOptions.find((item) => item.kind === datasetKind) ?? datasetOptions[0];
  const eligibleSeedRuns = useQuery({
    queryKey: ["research-eval-eligible-seed-runs", props.projectId],
    queryFn: () => api.researchEvals.eligibleSeedRuns.query({ projectId: props.projectId, limit: 50 }),
    enabled: datasetKind === "seed" && props.canWrite && selectedDataset?.enabled === true
  });
  const eligibleProductBatchRuns = useQuery({
    queryKey: ["research-eval-eligible-product-batch-runs", props.projectId],
    queryFn: () => api.researchEvals.eligibleProductBatchRuns.query({ projectId: props.projectId, limit: 120 }),
    enabled: datasetKind === "product_trace_batch" && props.canWrite && selectedDataset?.enabled === true
  });
  const selected = useMemo(() => runs.data?.items.find((item) => item.publicId === selectedId) ?? null,
    [runs.data?.items, selectedId]);
  const report = useQuery({
    queryKey: ["research-eval-report", props.projectId, selectedId],
    queryFn: () => api.researchEvals.report.query({ projectId: props.projectId, runPublicId: selectedId }),
    enabled: Boolean(selectedId && (selected?.status === "completed" || selected?.status === "failed"))
  });
  const activeMaturity = selectedDataset?.maturity ?? evalMaturity((selected ?? processing.data) as unknown);
  const selectedMaturity = selected ? evalMaturity(selected as unknown) : activeMaturity;
  const reportCases = useMemo(() => normalizeEvalCases(report.data as unknown), [report.data]);
  const hasProductLineage = reportCases.some((item) => item.traceScope === "product_lineage" && item.productLineage !== null);
  const selectedProgress = useMemo(() => normalizeEvalRunProgress(selected as unknown), [selected]);
  const ledger = useMemo(
    () => normalizeEvalLedger(selected as unknown, report.data as unknown, reportCases),
    [selected, report.data, reportCases]
  );
  const judgeCanarySummary = useMemo(
    () => normalizeEvalJudgeCanarySummary(report.data as unknown),
    [report.data]
  );
  const isProductBatch = datasetKind === "product_trace_batch";
  const isSeed = activeMaturity === "seed" && !isProductBatch;
  const isJudgeCanary = datasetKind === "judge_canary";
  const isCanary = activeMaturity === "canary" && !isJudgeCanary;
  const selectedDatasetKind = selected ? evalDatasetKind(selected as unknown, datasetKind) : datasetKind;
  const selectedIsProductBatch = selectedDatasetKind === "product_trace_batch";
  const selectedIsJudgeCanary = selectedDatasetKind === "judge_canary";
  const completeBatchLineage = selectedIsProductBatch && selected
    ? hasCompleteEvalProductLineage(reportCases, selected.caseCount)
    : false;
  const judgeCanaryVerified = judgeCanarySummary?.ledgerEntries.candidate === 1
    && judgeCanarySummary.ledgerEntries.judgeReceipts === 2
    && judgeCanarySummary.judgePair.status === "agreed"
    && judgeCanarySummary.externalModelCalls === 0
    && judgeCanarySummary.realJudgeCalls === 0
    && ledger.inputTokens === 0
    && ledger.outputTokens === 0
    && ledger.costMicros === 0;

  useEffect(() => {
    const items = runs.data?.items ?? [];
    if (items.length && !items.some((item) => item.publicId === selectedId)) setSelectedId(items[0]!.publicId);
    if (!items.length && selectedId) setSelectedId("");
  }, [runs.data?.items, selectedId]);

  useEffect(() => {
    if (!selected) return;
    const runKind = evalDatasetKind(selected as unknown, datasetKind);
    if (datasetOptions.some((item) => item.kind === runKind)) setDatasetKind(runKind);
  // A selected immutable run owns its dataset identity. The dropdown may be
  // changed afterwards to start another kind, but refresh must first restore
  // the persisted run kind instead of labelling a Judge report as base canary.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.publicId, datasetOptions]);

  useEffect(() => {
    if (datasetOptions.length && !datasetOptions.some((item) => item.kind === datasetKind)) {
      setDatasetKind("canary");
      setSeedRunPublicId("");
      setBatchRunPublicIds([]);
    }
  }, [datasetKind, datasetOptions]);

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["research-eval-runs", props.projectId] }),
      queryClient.invalidateQueries({ queryKey: ["research-eval-report", props.projectId] })
    ]);
  }

  const create = useMutation({
    mutationFn: () => {
      if (datasetKind === "seed") return api.researchEvals.create.mutate({
        projectId: props.projectId,
        requestKey: requestKey("eval-create"),
        datasetKind: "seed",
        agentRunPublicId: seedRunPublicId
      });
      if (datasetKind === "product_trace_batch") return api.researchEvals.create.mutate({
        projectId: props.projectId,
        requestKey: requestKey("eval-create"),
        datasetKind: "product_trace_batch",
        agentRunPublicIds: batchRunPublicIds
      });
      if (datasetKind === "judge_canary") return api.researchEvals.create.mutate({
        projectId: props.projectId,
        requestKey: requestKey("eval-create"),
        datasetKind: "judge_canary"
      });
      return api.researchEvals.create.mutate({ projectId: props.projectId, requestKey: requestKey("eval-create") });
    },
    onSuccess: async (result) => {
      setSelectedId(result.run.publicId);
      const createdMaturity = evalMaturity(result.run as unknown);
      const createdDatasetKind = evalDatasetKind(result.run as unknown, datasetKind);
      setNotice(result.replayed
        ? "已恢复同一幂等评测请求。"
        : createdDatasetKind === "product_trace_batch"
          ? "已建立新的不可变真实产品批量回放运行。"
        : createdMaturity === "seed"
          ? "已建立新的不可变种子评测运行。"
          : createdDatasetKind === "judge_canary"
            ? "已建立新的不可变合成账本 canary 运行。"
            : "已建立新的不可变基础设施评测运行。");
      await refresh();
    }
  });
  const cancel = useMutation({
    mutationFn: (run: EvalRun) => api.researchEvals.cancel.mutate({
      projectId: props.projectId, runPublicId: run.publicId, expectedVersion: run.version
    }),
    onSuccess: async () => { setNotice("评测运行已取消，已完成的事实不会被改写。"); await refresh(); }
  });
  const retry = useMutation({
    mutationFn: (run: EvalRun) => api.researchEvals.retry.mutate({
      projectId: props.projectId,
      runPublicId: run.publicId,
      expectedVersion: run.version,
      requestKey: requestKey("eval-retry")
    }),
    onSuccess: async (result) => {
      setSelectedId(result.run.publicId);
      setNotice("已基于当前项目权限建立新的不可变重试运行；旧运行保持不变。");
      await refresh();
    }
  });

  const actionError = create.error ?? cancel.error ?? retry.error;
  const canStart = props.canWrite
    && processing.data?.enabled === true
    && selectedDataset?.enabled !== false
    && (datasetKind !== "seed" || Boolean(seedRunPublicId))
    && (datasetKind !== "product_trace_batch"
      || (batchRunPublicIds.length >= 2 && batchRunPublicIds.length <= 120));

  return <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-labelledby="research-eval-title">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <p className="text-xs font-semibold tracking-[0.16em] text-sky-600">{isJudgeCanary ? "CANARY · 合成账本 canary" : maturityLabel(activeMaturity, datasetKind)}</p>
        <h2 id="research-eval-title" className="mt-1 text-xl font-semibold text-slate-900">科研评测运行与报告</h2>
        <p className="mt-1 max-w-3xl text-sm leading-6 text-slate-500">{isJudgeCanary
          ? "用确定性合成候选验证 A/B 与 B/A 双顺序 Judge 账本闭环；外部模型 0、真实 Judge 0、Token / 费用 0。"
          : isProductBatch
            ? "批量回放 2–120 条同项目真实科研 Agent 运行，逐案复用既有 S1 范围保持规则与完整产品血缘核验；固定零外发、真实 Judge 0，不冒充原 32 题或专家金标。"
          : isSeed
          ? "回放同项目真实科研 Agent 的冻结产品运行输出，核验范围约束是否保持；本独立 S1 不核销原 32 题多轮澄清评测，也不等同于专家金标结论。"
          : activeMaturity === "gold"
            ? "专家金标运行按冻结版本逐案评测，报告仅展示经过服务端核验的安全摘要。"
            : "固定确定性用例验证运行账本、权限、幂等、租约和服务端聚合；不向外部模型发送内容。"}</p>
      </div>
      <div className="grid min-w-[220px] gap-2">
        {datasetOptions.length > 1 ? <label className="grid gap-1 text-xs font-semibold text-slate-600">评测数据集
          <select className="min-h-11 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-800" value={datasetKind} onChange={(event) => {
            const nextKind: EvalDatasetKind = event.target.value === "seed"
              ? "seed"
              : event.target.value === "judge_canary"
                ? "judge_canary"
                : event.target.value === "product_trace_batch" ? "product_trace_batch" : "canary";
            setDatasetKind(nextKind);
            setSeedRunPublicId("");
            setBatchRunPublicIds([]);
            setNotice("");
          }}>
            {datasetOptions.map((option) => <option key={option.kind} value={option.kind} disabled={!option.enabled}>{option.label}</option>)}
          </select>
        </label> : null}
        <button className="btn primary min-h-11" type="button" disabled={!canStart || create.isPending} onClick={() => { setNotice(""); create.mutate(); }}>
          {create.isPending ? "正在建立运行…" : props.canWrite ? isProductBatch ? "运行真实产品批量回放" : isSeed ? "运行范围约束保持·产品运行回放（独立S1）" : isJudgeCanary ? "运行合成账本 canary" : isCanary ? "运行基础设施评测" : "运行金标评测" : "只读角色"}
        </button>
      </div>
    </div>

    <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm font-semibold leading-6 text-amber-900" role="note">
      {isJudgeCanary
        ? "合成账本 canary 仅核验零外发账本控制；外部模型 0、真实 Judge 0、Token / 费用 0；不核销金标或质量。"
        : <>{selectedDataset?.disclaimer || processing.data?.disclaimer || "仅验证评测基础设施，不评价模型或科研答案质量。"} 不得用本报告核销模型质量、专家金标、Judge 或正式科研答案验收。</>}
    </p>
    {processing.isLoading ? <p className="mt-3 text-sm text-slate-500">正在核对运行版本身份…</p> : null}
    {processing.data && !processing.data.enabled ? <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">评测运行身份尚未由服务器固定，当前禁止创建运行。请管理员完成源码提交、迁移头与运行镜像摘要配置。</p> : null}
    {processing.data?.enabled ? <dl className="mt-3 grid gap-2 rounded-xl bg-slate-50 p-3 text-xs text-slate-600 sm:grid-cols-2 xl:grid-cols-4">
      <div><dt className="font-semibold text-slate-700">数据集</dt><dd className="mt-1 break-all font-mono">{isProductBatch ? "创建时按所选运行冻结版本" : selectedDataset?.datasetVersion || processing.data.datasetVersion}</dd></div>
      <div><dt className="font-semibold text-slate-700">用例 / 处理边界</dt><dd className="mt-1">{isProductBatch && selectedDataset?.caseCountRange
        ? `${selectedDataset.caseCountRange.min}–${selectedDataset.caseCountRange.max}`
        : selectedDataset?.caseCount ?? processing.data.caseCount} / {(selectedDataset?.externalProcessing ?? processing.data.externalProcessing) ? "受控模型处理" : "零外发"}</dd></div>
      <div><dt className="font-semibold text-slate-700">源码提交</dt><dd className="mt-1 break-all font-mono">{processing.data.sourceCommit?.slice(0, 12)}…</dd></div>
      <div><dt className="font-semibold text-slate-700">运行镜像</dt><dd className="mt-1 break-all font-mono">{processing.data.runtimeImageDigest?.slice(0, 19)}…</dd></div>
    </dl> : null}

    {datasetKind === "seed" ? <section className="mt-3 rounded-xl border border-sky-200 bg-sky-50 p-3" aria-label="种子评测来源">
      <label className="grid gap-1 text-sm font-semibold text-slate-700">可评测科研 Agent 运行
        <select className="rounded-lg border border-slate-300 bg-white px-3 py-2 font-normal text-slate-800" value={seedRunPublicId} disabled={eligibleSeedRuns.isLoading || eligibleSeedRuns.isError} onChange={(event) => setSeedRunPublicId(event.target.value)}>
          <option value="">请选择同项目真实运行</option>
          {eligibleSeedRuns.data?.items.map((item) => <option key={item.publicId} value={item.publicId}>真实运行 {item.publicId.slice(0, 8)}… · {item.status === "completed" ? "已完成" : "部分完成"} · {formatTime(item.createdAt)}</option>)}
        </select>
      </label>
      {eligibleSeedRuns.isLoading ? <p className="mt-2 text-xs text-slate-600">正在核对同项目可评测运行…</p> : null}
      {eligibleSeedRuns.isError ? <p className="mt-2 text-xs text-red-700" role="alert">可评测运行读取失败，请刷新后重试。</p> : null}
      {!eligibleSeedRuns.isLoading && !eligibleSeedRuns.isError && eligibleSeedRuns.data?.items.length === 0 ? <p className="mt-2 text-xs leading-5 text-slate-600">
        尚无符合范围约束保持 S1 的真实产品运行。请先在 <Link className="font-semibold text-sky-700 hover:underline" to="/agent">科研 Agent 任务</Link> 按服务端固定目标完成一条真实运行。
      </p> : null}
      {!seedRunPublicId && eligibleSeedRuns.data?.items.length ? <p className="mt-2 text-xs text-slate-600">请选择一条真实产品运行后再启动 seed 单题回放评测。</p> : null}
    </section> : null}

    {isProductBatch ? <section className="mt-3 min-w-0 rounded-xl border border-sky-200 bg-sky-50 p-3" aria-label="真实产品批量评测来源">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-800">选择真实产品运行</h3>
          <p className="mt-1 text-xs leading-5 text-slate-600">只列出本人、同项目、已终态且服务端确认完整产品血缘就绪的运行。</p>
        </div>
        <span className="text-xs font-semibold text-sky-800" aria-live="polite">已选 {batchRunPublicIds.length} / {eligibleProductBatchRuns.data?.items.length ?? 0} 条</span>
      </div>
      {eligibleProductBatchRuns.isLoading ? <p className="mt-3 text-xs text-slate-600">正在核对可批量回放的真实运行…</p> : null}
      {eligibleProductBatchRuns.isError ? <p className="mt-3 text-xs text-red-700" role="alert">可批量回放运行读取失败，请刷新后重试。</p> : null}
      {eligibleProductBatchRuns.data?.items.length ? <>
        <div className="mt-3 flex flex-wrap gap-2">
          <button className="outline-btn min-h-11" type="button" onClick={() => setBatchRunPublicIds(eligibleProductBatchRuns.data.items.map((item) => item.publicId))}>
            全选 {eligibleProductBatchRuns.data.items.length} 条可用运行
          </button>
          <button className="outline-btn min-h-11" type="button" disabled={!batchRunPublicIds.length} onClick={() => setBatchRunPublicIds([])}>清空选择</button>
        </div>
        <fieldset className="mt-3 max-h-72 min-w-0 overflow-y-auto overscroll-contain rounded-lg border border-sky-200 bg-white p-2" aria-label="可评测真实产品运行">
          <legend className="sr-only">可评测真实产品运行</legend>
          <div className="grid min-w-0 gap-1">
            {eligibleProductBatchRuns.data.items.map((item) => {
              const checked = batchRunPublicIds.includes(item.publicId);
              return <label key={item.publicId} className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 rounded-lg px-1 text-xs text-slate-700 hover:bg-sky-50">
                <input
                  className="h-11 w-11 shrink-0 cursor-pointer accent-sky-600"
                  type="checkbox"
                  checked={checked}
                  onChange={() => setBatchRunPublicIds((current) => checked
                    ? current.filter((publicId) => publicId !== item.publicId)
                    : current.length < 120 ? [...current, item.publicId] : current)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono">真实运行 {item.publicId.slice(0, 8)}…</span>
                  <span className="block text-slate-500">{item.status === "completed" ? "已完成" : "部分完成"} · 完整产品血缘已就绪 · {formatTime(item.createdAt)}</span>
                </span>
              </label>;
            })}
          </div>
        </fieldset>
        {batchRunPublicIds.length < 2 ? <p className="mt-2 text-xs font-semibold text-slate-600">至少选择 2 条运行；单条真实运行请使用独立 S1。</p> : null}
      </> : null}
      {!eligibleProductBatchRuns.isLoading && !eligibleProductBatchRuns.isError && eligibleProductBatchRuns.data?.items.length === 0 ? <p className="mt-3 text-xs leading-5 text-slate-600">
        尚无可批量回放的真实产品运行。请先在 <Link className="font-semibold text-sky-700 hover:underline" to="/agent">科研 Agent 任务</Link> 完成至少 2 条具完整产品血缘的同项目运行。
      </p> : null}
    </section> : null}

    {notice ? <p className="mt-3 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700" role="status">{notice}</p> : null}
    {actionError ? <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">{actionError.message}</p> : null}

    <div className="mt-5 grid gap-5 xl:grid-cols-[minmax(240px,0.8fr)_minmax(0,1.7fr)]">
      <aside aria-label="科研评测运行列表">
        <div className="flex items-baseline justify-between gap-3"><h3 className="font-semibold text-slate-900">不可变运行</h3><span className="text-xs text-slate-500">{runs.data?.items.length ?? 0} 次</span></div>
        {runs.isLoading ? <div className="empty-state">正在读取评测账本…</div> : null}
        {runs.error ? <p className="mt-3 text-sm text-red-600" role="alert">{runs.error.message}</p> : null}
        <div className="mt-3 grid gap-2">{runs.data?.items.map((run) => <button key={run.publicId} type="button" onClick={() => setSelectedId(run.publicId)}
          className={`rounded-xl border p-3 text-left ${selectedId === run.publicId ? "border-sky-400 bg-sky-50" : "border-slate-200 bg-white hover:border-slate-300"}`}>
          <span className="flex items-center justify-between gap-2"><span className="font-mono text-xs text-slate-600">{run.publicId.slice(0, 8)}…</span><span className={`rounded-full px-2 py-1 text-[11px] ${statusClass(run.status)}`}>{statusLabel(run.status)}</span></span>
          <span className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500"><b className="font-semibold text-sky-700">{evalDatasetKind(run as unknown) === "judge_canary" ? "JUDGE CANARY" : evalDatasetKind(run as unknown) === "product_trace_batch" ? "PRODUCT BATCH" : evalMaturity(run as unknown).toUpperCase()}</b><span>v{run.version} · {formatTime(run.createdAt)}</span></span>
        </button>)}</div>
        {!runs.isLoading && !runs.error && !runs.data?.items.length ? <div className="empty-state">尚无评测运行。</div> : null}
      </aside>

      <section className="min-w-0 rounded-xl border border-slate-200 p-4" aria-label="科研评测运行详情">
        {!selected ? <div className="empty-state">选择一条运行查看服务端报告。</div> : <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div><h3 className="font-semibold text-slate-900">运行 {selected.publicId.slice(0, 8)}…</h3><p className="mt-1 text-xs text-slate-500">phase={selected.phase} · version={selected.version}</p></div>
            <span className={`rounded-full px-3 py-1 text-xs font-semibold ${statusClass(selected.status)}`}>{statusLabel(selected.status)}</span>
          </div>
          <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-lg bg-slate-50 p-3"><dt className="text-xs text-slate-500">用例数</dt><dd className="mt-1 font-semibold">{selected.caseCount}</dd></div>
            <div className="rounded-lg bg-slate-50 p-3"><dt className="text-xs text-slate-500">{selectedIsJudgeCanary ? "合成账本条目" : selectedMaturity === "seed" ? "评测处理" : "模型调用"}</dt><dd className="mt-1 font-semibold">{selectedIsJudgeCanary
              ? judgeCanarySummary ? `candidate ${formatCount(judgeCanarySummary.ledgerEntries.candidate)} · judgeReceipts ${formatCount(judgeCanarySummary.ledgerEntries.judgeReceipts)}` : "等待服务端安全摘要"
              : selectedMaturity === "seed" ? `候选回放 ${ledger.candidateCalls} · 外部模型 0` : ledger.candidateCalls + ledger.judgeCalls}</dd></div>
            <div className="rounded-lg bg-slate-50 p-3"><dt className="text-xs text-slate-500">Token / 费用</dt><dd className="mt-1 font-semibold">{formatCount(ledger.inputTokens + ledger.outputTokens)} / {formatCount(ledger.costMicros)} μ</dd></div>
            <div className="rounded-lg bg-slate-50 p-3"><dt className="text-xs text-slate-500">活动时长</dt><dd className="mt-1 font-semibold">{selected.activeWallTimeMs} ms</dd></div>
          </dl>
          {selectedProgress ? <section className="mt-4 rounded-xl border border-sky-200 bg-sky-50 p-3" aria-label="服务端评测进度">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-700">
              <span className="font-semibold">服务端逐案进度</span>
              <strong>已终态 {formatCount(selectedProgress.terminal)} / {formatCount(selectedProgress.total)}</strong>
            </div>
            <progress
              className="mt-2 h-3 w-full overflow-hidden rounded-full accent-sky-600"
              aria-label={selectedIsProductBatch ? "真实产品批量回放服务端进度" : "科研评测服务端进度"}
              aria-valuemin={0}
              aria-valuemax={selectedProgress.total}
              aria-valuenow={selectedProgress.terminal}
              max={selectedProgress.total}
              value={selectedProgress.terminal}
            />
            <p className="mt-2 break-words text-xs leading-5 text-slate-600">通过 {formatCount(selectedProgress.passed)} · 失败 {formatCount(selectedProgress.failed)} · 错误 {formatCount(selectedProgress.error)} · 运行中 {formatCount(selectedProgress.running)} · 待处理 {formatCount(selectedProgress.pending)}</p>
          </section> : selectedIsProductBatch && (selected.status === "queued" || selected.status === "running")
            ? <p className="mt-4 rounded-lg bg-red-50 p-3 text-xs font-semibold text-red-700" role="alert">服务端尚未返回自洽逐案进度，当前不展示推测值。</p>
            : null}
          <div className="mt-4 flex flex-wrap gap-2">
            {(selected.status === "queued" || selected.status === "running") && props.canWrite ? <button className="outline-btn" type="button" disabled={cancel.isPending} onClick={() => cancel.mutate(selected)}>取消运行</button> : null}
            {(selected.status === "failed" || selected.status === "cancelled" || selected.status === "stale") && canStart ? <button className="outline-btn" type="button" disabled={retry.isPending} onClick={() => retry.mutate(selected)}>建立不可变重试</button> : null}
            <button className="outline-btn" type="button" onClick={() => refresh()}>刷新状态</button>
          </div>

          {selected.status === "completed" || selected.status === "failed" ? <section className="mt-5 border-t border-slate-200 pt-4" aria-label="科研评测服务端报告">
            {selected.status === "failed" ? <p className="mb-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">本次规则核验未通过；以下失败指标来自服务端事实，可据此修正真实产品运行后再建立新评测。</p> : null}
            {report.isLoading ? <p className="text-sm text-slate-500">正在校验服务端报告…</p> : null}
            {report.error ? <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">报告读取失败：{report.error.message}</p> : null}
            {report.data ? <>
              <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="font-semibold text-slate-900">{selectedIsJudgeCanary ? "合成账本 canary 事实" : selectedIsProductBatch ? "真实产品范围保持批量回放事实" : selectedMaturity === "canary" ? "基础设施事实" : selectedMaturity === "seed" ? "范围约束保持·产品运行回放（独立S1）事实" : "逐案评测事实"}</h4>{selectedIsJudgeCanary || selectedIsProductBatch ? <span className="text-[10px] font-semibold text-slate-400">服务端安全摘要</span> : <code className="break-all text-[10px] text-slate-400">sha256:{report.data.reportHash}</code>}</div>
              {selectedIsJudgeCanary ? judgeCanarySummary ? <>
                <dl className="mt-3 grid gap-2 rounded-xl bg-slate-50 p-3 text-xs text-slate-600 sm:grid-cols-2 xl:grid-cols-4" aria-label="评测安全账本摘要">
                  <div><dt className="font-semibold text-slate-700">合成账本</dt><dd className="mt-1">candidate {formatCount(judgeCanarySummary.ledgerEntries.candidate)} · judgeReceipts {formatCount(judgeCanarySummary.ledgerEntries.judgeReceipts)}</dd></div>
                  <div><dt className="font-semibold text-slate-700">执行边界</dt><dd className="mt-1">外部模型 {formatCount(judgeCanarySummary.externalModelCalls)} · 真实 Judge {formatCount(judgeCanarySummary.realJudgeCalls)}</dd></div>
                  <div><dt className="font-semibold text-slate-700">Token / 费用</dt><dd className="mt-1">{formatCount(ledger.inputTokens + ledger.outputTokens)} / {formatCount(ledger.costMicros)} μ</dd></div>
                  <div><dt className="font-semibold text-slate-700">Judge pair</dt><dd className="mt-1">{judgePairStatusLabel(judgeCanarySummary.judgePair.status)} · {judgePairOutcomeLabel(judgeCanarySummary.judgePair.outcome)}</dd></div>
                </dl>
                {judgeCanaryVerified
                  ? <p className="mt-2 text-xs font-semibold leading-5 text-sky-700">合成账本 canary 已保持外部模型 0、真实 Judge 0、Token / 费用 0；不核销金标或质量。</p>
                  : <p className="mt-2 rounded-lg bg-red-50 p-3 text-xs font-semibold leading-5 text-red-700" role="alert">双顺序账本或零外发边界不一致，本报告不得作为 canary 通过证据。</p>}
              </> : <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">服务端未返回可核验的合成账本安全摘要。</p> : <dl className="mt-3 grid gap-2 rounded-xl bg-slate-50 p-3 text-xs text-slate-600 sm:grid-cols-2 xl:grid-cols-4" aria-label="评测安全账本摘要">
                <div><dt className="font-semibold text-slate-700">{selectedMaturity === "seed" ? "回放 / Judge" : "模型调用"}</dt><dd className="mt-1">{selectedMaturity === "seed" ? `回放 ${formatCount(ledger.candidateCalls)} · Judge ${formatCount(ledger.judgeCalls)}` : `候选 ${formatCount(ledger.candidateCalls)} · 评审 ${formatCount(ledger.judgeCalls)}`}</dd></div>
                <div><dt className="font-semibold text-slate-700">Token 用量</dt><dd className="mt-1">输入 {formatCount(ledger.inputTokens)} · 输出 {formatCount(ledger.outputTokens)}</dd></div>
                <div><dt className="font-semibold text-slate-700">费用</dt><dd className="mt-1">{formatCount(ledger.costMicros)} μ{ledger.maxCostMicros !== null ? ` / 上限 ${formatCount(ledger.maxCostMicros)} μ` : ""}</dd></div>
                <div><dt className="font-semibold text-slate-700">Trace 范围</dt><dd className="mt-1">{formatCount(ledger.traceVerifiedCases)} / {formatCount(ledger.traceTotalCases)} 案按声明范围核验</dd></div>
              </dl>}
              {selectedIsProductBatch ? completeBatchLineage
                ? <p className="mt-2 text-xs font-semibold leading-5 text-sky-700">{formatCount(reportCases.length)} / {formatCount(selected.caseCount)} 案完整产品血缘已核验；逐案复用既有 S1 规则，固定零外发、真实 Judge 0，不代表原 32 题或专家金标。</p>
                : <p className="mt-2 rounded-lg bg-red-50 p-3 text-xs font-semibold leading-5 text-red-700" role="alert">逐案报告未覆盖全部运行或存在非完整产品血缘范围，本报告不得作为批量回放通过证据。</p>
                : null}
              {!selectedIsProductBatch && selectedMaturity === "seed" && ledger.inputTokens === 0 && ledger.outputTokens === 0 && ledger.costMicros === 0
                ? <p className="mt-2 text-xs font-semibold leading-5 text-sky-700">{hasProductLineage
                  ? "本次已在创建事务冻结完整产品血缘，并在执行前与完成前复核；未发生模型外呼，因此新增 Token 与费用均为 0。"
                  : "本次只回放已持久化 Agent 绑定；尚不代表 claim / evidence / source / artifact 完整产品血缘。未发生模型外呼，因此新增 Token 与费用均为 0。"}</p>
                : null}
              {ledger.maxCandidateCalls !== null || ledger.maxJudgeCalls !== null || ledger.maxInputTokens !== null || ledger.maxOutputTokens !== null || ledger.maxWallTimeMs !== null
                ? <p className="mt-2 text-xs leading-5 text-slate-500">预算上限：{selectedMaturity === "seed" ? "回放处理" : "候选调用"} {ledger.maxCandidateCalls ?? "—"}，{selectedMaturity === "seed" ? "Judge" : "评审调用"} {ledger.maxJudgeCalls ?? "—"}，输入 / 输出 Token {ledger.maxInputTokens === null ? "—" : formatCount(ledger.maxInputTokens)} / {ledger.maxOutputTokens === null ? "—" : formatCount(ledger.maxOutputTokens)}，墙钟时间 {ledger.maxWallTimeMs === null ? "—" : `${formatCount(ledger.maxWallTimeMs)} ms`}。</p>
                : null}
              <ol className="mt-3 grid gap-2">{reportCases.map((item) => <li key={item.stableKey} className="rounded-lg border border-slate-200 p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span><b>{item.ordinal + 1}. {selectedIsProductBatch ? item.caseKey : selectedMaturity === "seed" ? "范围约束保持·产品运行回放（独立S1）" : item.caseKey}</b><span className="ml-2 text-xs text-slate-500">{item.latencyMs} ms{item.traceVerified ? ` · ${evalTraceScopeLabel(item.traceScope)}${item.traceBindingVersion === null ? "" : ` · binding v${item.traceBindingVersion}`}` : ""}</span></span>
                  <span className={`rounded-full px-2 py-1 text-xs ${item.passed ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-700"}`}>{item.passed ? "服务端验证通过" : statusLabel(item.status)}</span>
                </div>
                {item.productLineage ? <dl className="mt-2 grid gap-1 rounded-lg bg-sky-50 p-2 text-xs text-sky-900 sm:grid-cols-2" aria-label="完整产品血缘安全摘要">
                  <div><dt className="font-semibold">血缘对象</dt><dd>来源 {formatCount(item.productLineage.sourceCount)} · 主张 {formatCount(item.productLineage.claimCount)} · 证据 {formatCount(item.productLineage.evidenceCount)} · 产物 {formatCount(item.productLineage.artifactCount)}</dd></div>
                  <div><dt className="font-semibold">冻结摘要</dt><dd className="break-all font-mono">sha256:{item.productLineage.manifestHash.slice(0, 16)}… · {item.productLineage.contractVersion}</dd></div>
                </dl> : null}
                <div className="mt-2 flex flex-wrap gap-2" aria-label={`${selectedIsProductBatch ? item.caseKey : selectedMaturity === "seed" ? "独立S1" : item.caseKey} 指标`}>
                  {item.metrics.map((metric) => <span key={metric.stableKey} className={`rounded-md px-2 py-1 text-xs ${metric.passed ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-700"}`}>
                    <b>{metric.name}</b> · {metric.value} {metric.direction} {metric.threshold}
                  </span>)}
                  {!item.metrics.length ? <span className="text-xs text-red-600">服务端未返回可核验指标</span> : null}
                </div>
              </li>)}</ol>
            </> : null}
          </section> : selected.status === "stale" ? <p className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">运行未形成可通过报告。失败分类：{selected.failureCategory ?? "输入或权限状态已变化"}。</p> : <p className="mt-4 text-sm text-slate-500">运行结束后才会展示由数据库事实聚合的报告。</p>}
        </>}
      </section>
    </div>
  </section>;
}
