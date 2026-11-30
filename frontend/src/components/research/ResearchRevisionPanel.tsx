import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

type SectionOption = { id: number; heading: string };
type EvidenceOption = {
  id: number;
  sectionId: number;
  claimText: string;
  sourceTitle: string;
  locator: string;
  available: boolean;
};

function newKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `research-revision-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function jobStatusLabel(status: string) {
  if (status === "queued") return "排队中";
  if (status === "running") return "生成/评审中";
  if (status === "waiting_for_decision") return "等待逐项决定";
  if (status === "completed") return "已生成待审建议";
  if (status === "failed") return "失败";
  if (status === "cancelled") return "已取消";
  if (status === "stale") return "输入或授权已失效";
  return status;
}

function reviewLabel(value: string | null | undefined) {
  if (value === "approve") return "建议接受";
  if (value === "revise") return "建议修改后采用";
  if (value === "reject") return "建议拒绝";
  return "尚未完成";
}

function terminalWithoutPatchSet(status: string) {
  if (status === "failed") {
    return <p className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800" role="alert" data-testid="research-revision-terminal-error">生成或独立评审任务失败，未生成补丁，也没有修改正文。请重新确认当前模型后重试。</p>;
  }
  if (status === "stale") {
    return <p className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" role="alert" data-testid="research-revision-terminal-error">任务输入、授权或模型确认已经失效，补丁正文不可用，也没有修改当前正文。</p>;
  }
  if (status === "cancelled") {
    return <p className="mt-4 rounded-lg bg-slate-50 p-3 text-sm text-slate-600" role="status">任务已取消，未生成补丁，也没有修改当前正文。</p>;
  }
  if (status === "queued" || status === "running") {
    return <p className="mt-4 rounded-lg bg-slate-50 p-3 text-sm text-slate-600" role="status">生成器与独立评审器仍在处理冻结输入。刷新页面后可继续查看，当前正文不会被后台覆盖。</p>;
  }
  return <p className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800" role="alert" data-testid="research-revision-terminal-error">任务状态与补丁结果不一致，已停止后续操作且没有修改当前正文。请刷新后重试。</p>;
}

export function ResearchRevisionPanel(props: {
  projectId: number;
  manuscriptId: number;
  manuscriptTitle: string;
  revisionId: number;
  revisionNo: number;
  sections: SectionOption[];
  evidence: EvidenceOption[];
  canWrite: boolean;
  onOpenProposal: (proposalId: number) => void;
}) {
  const queryClient = useQueryClient();
  const [targetSectionId, setTargetSectionId] = useState(props.sections[0]?.id ?? 0);
  const [selectedEvidenceIds, setSelectedEvidenceIds] = useState<number[]>([]);
  const [objective, setObjective] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [retryConfirmed, setRetryConfirmed] = useState(false);
  const [rejectReasons, setRejectReasons] = useState<Record<string, string>>({});
  const [proposalTitle, setProposalTitle] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!props.sections.some((section) => section.id === targetSectionId)) {
      setTargetSectionId(props.sections[0]?.id ?? 0);
    }
  }, [props.sections, targetSectionId]);

  const availableEvidence = useMemo(
    () => props.evidence.filter((item) => item.sectionId === targetSectionId && item.available),
    [props.evidence, targetSectionId],
  );

  useEffect(() => {
    setSelectedEvidenceIds((current) => current.filter((id) => availableEvidence.some((item) => item.id === id)));
  }, [availableEvidence]);

  const processing = useQuery({
    queryKey: ["research-revision-processing", props.projectId],
    queryFn: () => api.researchRevisions.processing.query({ projectId: props.projectId }),
  });
  const jobs = useQuery({
    queryKey: ["research-revisions", props.projectId, props.manuscriptId],
    queryFn: () => api.researchRevisions.list.query({ projectId: props.projectId, manuscriptId: props.manuscriptId, limit: 30 }),
  });
  const detail = useQuery({
    queryKey: ["research-revision", props.projectId, selectedJobId],
    queryFn: () => api.researchRevisions.byId.query({ projectId: props.projectId, jobId: selectedJobId! }),
    enabled: selectedJobId !== null,
  });

  const activeStatus = detail.data?.job.status === "queued"
    || detail.data?.job.status === "running"
    || detail.data?.job.status === "waiting_for_decision";
  useEffect(() => {
    if (!activeStatus) return;
    const timer = window.setInterval(() => {
      void detail.refetch();
      void jobs.refetch();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [activeStatus, detail, jobs]);

  const refresh = async (jobId?: string) => {
    await queryClient.invalidateQueries({ queryKey: ["research-revisions", props.projectId, props.manuscriptId] });
    await queryClient.invalidateQueries({ queryKey: ["research-revision", props.projectId, jobId ?? selectedJobId] });
  };

  const create = useMutation({
    mutationFn: () => {
      const generator = processing.data?.generatorModelAlias;
      const reviewer = processing.data?.reviewerModelAlias;
      if (!generator || !reviewer) throw new Error("研究修订模型配置尚未就绪");
      return api.researchRevisions.create.mutate({
        projectId: props.projectId,
        manuscriptId: props.manuscriptId,
        baseRevisionId: props.revisionId,
        targetSectionId,
        evidenceIds: selectedEvidenceIds,
        objective: objective.trim(),
        requestKey: newKey(),
        confirmExternalProcessing: true,
        confirmedGeneratorModelAlias: generator,
        confirmedReviewerModelAlias: reviewer,
      });
    },
    onSuccess: async (result) => {
      setSelectedJobId(result.job.id);
      setConfirmed(false);
      setObjective("");
      setNotice("生成与独立评审任务已持久保存；当前正文版本没有改变。");
      await refresh(result.job.id);
    },
  });

  const cancel = useMutation({
    mutationFn: (job: { id: string; version: number }) => api.researchRevisions.cancel.mutate({
      projectId: props.projectId,
      jobId: job.id,
      expectedVersion: job.version,
    }),
    onSuccess: async (result) => {
      setNotice("任务已取消；未发布任何建议或正文版本。");
      await refresh(result.job.id);
    },
  });

  const retry = useMutation({
    mutationFn: (job: { id: string; version: number }) => {
      const generator = processing.data?.generatorModelAlias;
      const reviewer = processing.data?.reviewerModelAlias;
      if (!generator || !reviewer) throw new Error("研究修订模型配置尚未就绪");
      return api.researchRevisions.retry.mutate({
        projectId: props.projectId,
        jobId: job.id,
        expectedVersion: job.version,
        requestKey: newKey(),
        confirmExternalProcessing: true,
        confirmedGeneratorModelAlias: generator,
        confirmedReviewerModelAlias: reviewer,
      });
    },
    onSuccess: async (result) => {
      setRetryConfirmed(false);
      setNotice("已用当前显示的生成器与评审器重新确认外发，任务重新进入队列。");
      await refresh(result.job.id);
    },
  });

  const decide = useMutation({
    mutationFn: (input: { itemId: string; itemVersion: number; decision: "accept" | "reject" }) => {
      const value = detail.data;
      if (!value?.patchSet) throw new Error("补丁集尚未就绪");
      return api.researchRevisions.decidePatch.mutate({
        projectId: props.projectId,
        jobId: value.job.id,
        patchItemId: input.itemId,
        expectedJobVersion: value.job.version,
        expectedPatchSetVersion: value.patchSet.version,
        expectedPatchItemVersion: input.itemVersion,
        decision: input.decision,
        requestKey: newKey(),
        reason: input.decision === "reject" ? rejectReasons[input.itemId]?.trim() : undefined,
      });
    },
    onSuccess: async (result) => {
      setNotice("补丁决定已持久保存；尚未创建正文版本。");
      await refresh(result.job.id);
    },
  });

  const finalize = useMutation({
    mutationFn: () => {
      const value = detail.data;
      if (!value?.patchSet) throw new Error("补丁集尚未就绪");
      return api.researchRevisions.finalize.mutate({
        projectId: props.projectId,
        jobId: value.job.id,
        expectedJobVersion: value.job.version,
        expectedPatchSetVersion: value.patchSet.version,
        requestKey: newKey(),
        title: proposalTitle.trim() || `${props.manuscriptTitle} v${props.revisionNo} 的生成—评审修订建议`,
      });
    },
    onSuccess: async (result) => {
      setNotice(`已生成待审建议 #${result.outputProposalId}；当前正文仍为 v${props.revisionNo}。`);
      await refresh(result.job.id);
      props.onOpenProposal(result.outputProposalId);
    },
  });

  const selectedSummary = jobs.data?.items.find((job) => job.id === selectedJobId);
  // A list refresh can learn about revocation/staleness before the detail query returns.
  // Never keep rendering cached patch bodies across that version boundary.
  const selected = !detail.error && detail.data
    && (!selectedSummary || (selectedSummary.version === detail.data.job.version && selectedSummary.status === detail.data.job.status))
    ? detail.data
    : undefined;
  const modelReady = Boolean(processing.data?.enabled && processing.data.generatorModelAlias && processing.data.reviewerModelAlias);
  const allDecided = Boolean(selected?.patchSet && selected.patchSet.counts.decided === selected.patchSet.counts.patches);

  return (
    <section className="mt-6 rounded-2xl border border-violet-200 bg-violet-50/30 p-5" aria-labelledby="research-revision-panel-title">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h3 id="research-revision-panel-title" className="text-lg font-semibold text-slate-900">生成—独立评审—逐项修订</h3>
          <p className="mt-1 max-w-3xl text-sm leading-6 text-slate-600">固定当前不可变 revision、单个章节和已授权证据。生成器提出补丁，独立评审器逐项审阅；你决定后只生成普通待审建议，必须再次人工接受才会升级正文。</p>
        </div>
        <span className="rounded-full bg-white px-3 py-1 text-xs text-violet-700">当前 v{props.revisionNo} · revision #{props.revisionId}</span>
      </div>

      <div className="mt-4 rounded-xl border border-violet-100 bg-white p-4">
        <p className="text-sm font-medium text-slate-800">逐次外发确认</p>
        <p className="mt-1 text-xs leading-5 text-slate-500">将向生成器 <strong>{processing.data?.generatorModelAlias ?? "未配置"}</strong> 发送目标章节和所选证据，再把候选补丁发送给独立评审器 <strong>{processing.data?.reviewerModelAlias ?? "未配置"}</strong>。确认只对本次请求有效，模型配置变化或超过 24 小时必须重新确认。</p>
        {processing.error ? <p className="mt-2 text-sm text-red-700" role="alert">模型配置读取失败：{processing.error.message}</p> : null}
        {!processing.isLoading && !modelReady ? <p className="mt-2 text-sm text-amber-800">生成器或独立评审器尚未配置，当前不能创建任务。</p> : null}
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div className="grid content-start gap-3 rounded-xl border border-slate-200 bg-white p-4">
          <label className="grid gap-1 text-sm font-medium text-slate-700">目标章节
            <select className="rounded-lg border border-slate-300 px-3 py-2" value={targetSectionId} disabled={!props.canWrite || create.isPending} onChange={(event) => {
              setTargetSectionId(Number(event.target.value));
              setSelectedEvidenceIds([]);
              setConfirmed(false);
            }}>
              {props.sections.map((section) => <option key={section.id} value={section.id}>{section.heading}</option>)}
            </select>
          </label>
          <fieldset className="grid gap-2" disabled={!props.canWrite || create.isPending}>
            <legend className="text-sm font-medium text-slate-700">当前章节授权证据（至少一条）</legend>
            {availableEvidence.map((item) => <label key={item.id} className="flex gap-2 rounded-lg border border-slate-200 p-3 text-sm text-slate-700">
              <input type="checkbox" aria-label={`选择证据：${item.claimText}`} checked={selectedEvidenceIds.includes(item.id)} onChange={(event) => {
                setSelectedEvidenceIds((current) => event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id));
                setConfirmed(false);
              }} />
              <span><strong>{item.claimText}</strong><small className="mt-1 block text-slate-500">{item.sourceTitle} · {item.locator}</small></span>
            </label>)}
            {availableEvidence.length === 0 ? <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">该章节没有仍获授权的主张证据。请先在下方建立主张并关联证据。</p> : null}
          </fieldset>
          <label className="grid gap-1 text-sm font-medium text-slate-700">本次修订目标
            <textarea className="min-h-24 rounded-lg border border-slate-300 px-3 py-2" maxLength={2000} value={objective} disabled={!props.canWrite || create.isPending} onChange={(event) => { setObjective(event.target.value); setConfirmed(false); }} placeholder="例如：在不改变结论边界的前提下，补充方法限制并让证据与论证衔接更清楚。" />
          </label>
          <label className="flex items-start gap-2 rounded-lg bg-violet-50 p-3 text-sm text-violet-900">
            <input type="checkbox" aria-label={`确认外发到 ${processing.data?.generatorModelAlias ?? "生成器"} 和 ${processing.data?.reviewerModelAlias ?? "评审器"}`} checked={confirmed} disabled={!props.canWrite || !modelReady || create.isPending} onChange={(event) => setConfirmed(event.target.checked)} />
            <span>我确认本次把目标章节与所选证据发送给 <strong>{processing.data?.generatorModelAlias ?? "生成器"}</strong>，并把候选补丁发送给独立评审器 <strong>{processing.data?.reviewerModelAlias ?? "评审器"}</strong>。</span>
          </label>
          <button className="btn primary" type="button" disabled={!props.canWrite || !modelReady || !confirmed || !objective.trim() || selectedEvidenceIds.length === 0 || create.isPending} onClick={() => create.mutate()}>{create.isPending ? "正在创建…" : "创建生成与独立评审任务"}</button>
          {create.error ? <p className="text-sm text-red-700" role="alert">创建失败：{create.error.message}</p> : null}
        </div>

        <div className="grid content-start gap-2 rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between gap-3"><h4 className="font-semibold text-slate-900">修订任务</h4><span className="text-xs text-slate-500">{jobs.data?.items.length ?? 0} 条</span></div>
          {jobs.isLoading ? <p className="text-sm text-slate-500">正在读取持久任务…</p> : null}
          {jobs.error ? <p className="text-sm text-red-700" role="alert">任务读取失败：{jobs.error.message}</p> : null}
          {jobs.data?.items.map((job) => <button key={job.id} data-testid={`research-revision-job-${job.id}`} className={`rounded-lg border p-3 text-left ${selectedJobId === job.id ? "border-violet-500 bg-violet-50" : "border-slate-200 bg-white"}`} type="button" onClick={() => { setSelectedJobId(job.id); setRetryConfirmed(false); setNotice(""); }}>
            <span className="flex items-center justify-between gap-2"><strong>{jobStatusLabel(job.status)}</strong><small>v{job.version}</small></span>
            <span className="mt-1 block text-xs text-slate-500">{job.generator.modelAlias} → {job.reviewer.modelAlias} · section #{job.targetSectionId}</span>
          </button>)}
          {!jobs.isLoading && jobs.data?.items.length === 0 ? <p className="rounded-lg bg-slate-50 p-3 text-center text-sm text-slate-500">尚无生成—评审任务</p> : null}
        </div>
      </div>

      {notice ? <p className="mt-4 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800" role="status">{notice}</p> : null}

      {selectedJobId ? <div className="mt-4 rounded-xl border border-slate-200 bg-white p-4" data-testid="research-revision-detail">
        {detail.isLoading || (detail.data && !selected && !detail.error) ? <p className="text-sm text-slate-500">正在重新校验任务授权、输入版本与补丁正文…</p> : null}
        {detail.error ? <p className="text-sm text-red-700" role="alert">任务详情读取失败：{detail.error.message}</p> : null}
        {selected ? <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div><h4 className="font-semibold text-slate-900">{jobStatusLabel(selected.job.status)}</h4><p className="mt-1 text-xs text-slate-500">生成器 {selected.job.generator.modelAlias} · 独立评审器 {selected.job.reviewer.modelAlias} · 输入 {selected.job.usage.inputTokens} / 输出 {selected.job.usage.outputTokens} tokens</p></div>
            {props.canWrite && (selected.job.status === "queued" || selected.job.status === "running") ? <button className="outline-btn" type="button" disabled={cancel.isPending} onClick={() => cancel.mutate(selected.job)}>取消任务</button> : null}
          </div>
          {selected.job.status === "failed" ? <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3">
            <label className="flex items-start gap-2 text-sm text-amber-900"><input type="checkbox" aria-label={`重新确认外发到 ${processing.data?.generatorModelAlias ?? "生成器"} 和 ${processing.data?.reviewerModelAlias ?? "评审器"}`} checked={retryConfirmed} disabled={!props.canWrite || !modelReady} onChange={(event) => setRetryConfirmed(event.target.checked)} /><span>我重新确认使用当前显示的生成器 <strong>{processing.data?.generatorModelAlias ?? "未配置"}</strong> 与独立评审器 <strong>{processing.data?.reviewerModelAlias ?? "未配置"}</strong> 外发本任务的冻结输入。</span></label>
            <button className="btn primary mt-3" type="button" disabled={!props.canWrite || !retryConfirmed || !modelReady || retry.isPending} onClick={() => retry.mutate(selected.job)}>重新确认并重试</button>
          </div> : null}

          {selected.patchSet ? <div className="mt-4">
            <dl className="grid gap-3 rounded-lg bg-slate-50 p-4 text-sm sm:grid-cols-4">
              <div><dt className="text-slate-500">独立评审</dt><dd className="font-semibold">{reviewLabel(selected.patchSet.reviewOverall)}</dd></div>
              <div><dt className="text-slate-500">补丁</dt><dd className="font-semibold">{selected.patchSet.counts.patches}</dd></div>
              <div><dt className="text-slate-500">已决定</dt><dd className="font-semibold">{selected.patchSet.counts.decided}</dd></div>
              <div><dt className="text-slate-500">接受/拒绝</dt><dd className="font-semibold">{selected.patchSet.counts.accepted} / {selected.patchSet.counts.rejected}</dd></div>
            </dl>
            <div className="mt-3 rounded-lg border border-slate-200 p-3 text-sm leading-6 text-slate-700"><p><strong>生成摘要：</strong>{selected.patchSet.generatorSummary}</p><p className="mt-1"><strong>评审摘要：</strong>{selected.patchSet.reviewerSummary}</p></div>
            <div className="mt-4 grid gap-4">
              {selected.patchSet.items.map((item) => <article key={item.id} data-testid={`research-revision-patch-${item.id}`} className="rounded-xl border border-slate-200 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3"><div><h5 className="font-semibold text-slate-900">补丁 {item.ordinal + 1} · {item.intent}</h5><p className="mt-1 text-sm text-slate-600">评审建议：{item.reviewerRecommendation} · {item.reviewerReason}</p></div><span className="rounded-full bg-slate-100 px-2 py-1 text-xs">{item.decision === "accept" ? "已接受" : item.decision === "reject" ? "已拒绝" : "待决定"}</span></div>
                {item.findings.length ? <ul className="mt-3 grid gap-1 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">{item.findings.map((finding, index) => <li key={`${finding.category}-${index}`}><strong>{finding.severity}/{finding.category}：</strong>{finding.message}</li>)}</ul> : null}
                <div className="mt-3 grid gap-2 md:grid-cols-2"><div><strong className="text-xs text-rose-700">原文</strong><p className="mt-1 whitespace-pre-wrap rounded-lg bg-rose-50 p-3 text-sm leading-6 text-rose-900">{item.before}</p></div><div><strong className="text-xs text-emerald-700">候选替换</strong><p className="mt-1 whitespace-pre-wrap rounded-lg bg-emerald-50 p-3 text-sm leading-6 text-emerald-900">{item.replacement}</p></div></div>
                {props.canWrite && item.decision === "pending" ? <div className="mt-3 rounded-lg border border-slate-200 p-3">
                  <label className="grid gap-1 text-sm text-slate-700">拒绝原因（拒绝时必填）<textarea className="min-h-16 rounded-lg border border-slate-300 px-3 py-2" maxLength={500} value={rejectReasons[item.id] ?? ""} onChange={(event) => setRejectReasons((current) => ({ ...current, [item.id]: event.target.value }))} /></label>
                  <div className="mt-2 flex flex-wrap justify-end gap-2"><button className="outline-btn" type="button" disabled={!rejectReasons[item.id]?.trim() || decide.isPending} onClick={() => decide.mutate({ itemId: item.id, itemVersion: item.version, decision: "reject" })}>拒绝此补丁</button><button className="btn primary" type="button" disabled={decide.isPending} onClick={() => decide.mutate({ itemId: item.id, itemVersion: item.version, decision: "accept" })}>接受此补丁</button></div>
                </div> : null}
              </article>)}
            </div>
            {props.canWrite && selected.job.status === "waiting_for_decision" && allDecided ? <div className="mt-4 rounded-xl border border-violet-200 bg-violet-50 p-4">
              <label className="grid gap-1 text-sm font-medium text-slate-700">待审建议标题<input className="rounded-lg border border-slate-300 px-3 py-2" maxLength={255} value={proposalTitle} onChange={(event) => setProposalTitle(event.target.value)} placeholder={`${props.manuscriptTitle} 的生成—评审修订建议`} /></label>
              <p className="mt-2 text-xs text-violet-800">此操作只创建待审 proposal，不改变当前 revision。接受的补丁至少一项时才可提交。</p>
              <button className="btn primary mt-3" type="button" disabled={selected.patchSet.counts.accepted === 0 || finalize.isPending} onClick={() => finalize.mutate()}>{finalize.isPending ? "正在生成待审建议…" : "汇总已接受补丁并生成待审建议"}</button>
            </div> : null}
            {selected.job.outputProposalId ? <button className="outline-btn mt-4" type="button" onClick={() => props.onOpenProposal(selected.job.outputProposalId!)}>进入现有建议审阅</button> : null}
          </div> : terminalWithoutPatchSet(selected.job.status)}
          {cancel.error || retry.error || decide.error || finalize.error ? <p className="mt-3 text-sm text-red-700" role="alert">{cancel.error?.message || retry.error?.message || decide.error?.message || finalize.error?.message}</p> : null}
        </> : null}
      </div> : null}
    </section>
  );
}
