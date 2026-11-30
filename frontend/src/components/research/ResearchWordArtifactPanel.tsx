import { FormEvent, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { API_ORIGIN, api } from "@/lib/api";
import { getStoredToken } from "@/lib/auth";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

type WordUploadResponse = {
  ok?: boolean;
  item?: {
    publicId: string;
    projectId: number;
    manuscriptId: number;
    revisionId: number;
    direction: "import";
    status: string;
    phase: string;
    version: number;
  };
  idempotent?: boolean;
  reused?: boolean;
  message?: string;
};

function requestKey() {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `word-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function jobStatusLabel(status: string) {
  if (status === "queued") return "等待处理";
  if (status === "running") return "处理中";
  if (status === "completed") return "已完成";
  if (status === "failed") return "失败";
  if (status === "cancelled") return "已取消";
  return status;
}

function phaseLabel(phase: string) {
  if (phase === "prepare") return "准备输入";
  if (phase === "generate") return "生成文档";
  if (phase === "package") return "校验文档包";
  if (phase === "reopen") return "重开解析";
  if (phase === "render") return "渲染检查";
  if (phase === "persist") return "保存产物";
  if (phase === "proposal") return "建立待审建议";
  return phase;
}

function gateLabel(gate: string | null | undefined) {
  if (gate === "passed") return "通过";
  if (gate === "failed") return "失败";
  return "未完成";
}

function humanBytes(value: number) {
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${Math.ceil(value / 1_024).toLocaleString()} KB`;
  return `${(value / 1_048_576).toFixed(1)} MB`;
}

export function ResearchWordArtifactPanel(props: {
  projectId: number;
  manuscriptId: number;
  manuscriptTitle: string;
  revisionId: number;
  revisionNo: number;
  revisionContentHash: string;
  canWrite: boolean;
  onOpenProposal: (proposalId: number) => void;
}) {
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [licenseConfirmed, setLicenseConfirmed] = useState(false);
  const [notice, setNotice] = useState("");

  const jobs = useQuery({
    queryKey: ["research-word-jobs", props.projectId, props.manuscriptId],
    queryFn: () => api.researchWordArtifacts.listJobs.query({
      projectId: props.projectId, manuscriptId: props.manuscriptId, limit: 30
    }),
    refetchInterval: (query) => (query.state.data?.items ?? []).some((job) => job.status === "queued" || job.status === "running") ? 2_000 : false
  });
  const versions = useQuery({
    queryKey: ["research-word-versions", props.projectId, props.manuscriptId],
    queryFn: () => api.researchWordArtifacts.listVersions.query({
      projectId: props.projectId, manuscriptId: props.manuscriptId, limit: 30
    })
  });
  const terminalSignature = useMemo(() => (jobs.data?.items ?? [])
    .filter((job) => ["completed", "failed", "cancelled"].includes(job.status))
    .map((job) => `${job.publicId}:${job.version}:${job.status}:${job.outputProposalId ?? ""}`)
    .sort()
    .join("|"), [jobs.data?.items]);

  useEffect(() => {
    setFile(null);
    setLicenseConfirmed(false);
    setNotice("");
  }, [props.manuscriptId, props.revisionId]);
  useEffect(() => {
    if (!terminalSignature) return;
    void queryClient.invalidateQueries({ queryKey: ["research-word-versions", props.projectId, props.manuscriptId] });
    void queryClient.invalidateQueries({ queryKey: ["research-proposals", props.projectId, props.manuscriptId] });
  }, [props.manuscriptId, props.projectId, queryClient, terminalSignature]);

  const createExport = useMutation({
    mutationFn: () => api.researchWordArtifacts.createExport.mutate({
      projectId: props.projectId,
      manuscriptId: props.manuscriptId,
      revisionId: props.revisionId,
      requestKey: requestKey()
    }),
    onSuccess: async (result) => {
      setNotice(result.reused
        ? `已复用 revision #${props.revisionId} 的同一导出作业；不会重复生成版本。`
        : `已按不可变 revision #${props.revisionId} 创建 Word 导出作业。`);
      await queryClient.invalidateQueries({ queryKey: ["research-word-jobs", props.projectId, props.manuscriptId] });
    }
  });
  const transition = useMutation({
    mutationFn: (input: { action: "cancel" | "retry"; publicId: string; version: number }) => {
      const payload = { projectId: props.projectId, jobPublicId: input.publicId, expectedVersion: input.version };
      return input.action === "cancel"
        ? api.researchWordArtifacts.cancel.mutate(payload)
        : api.researchWordArtifacts.retry.mutate(payload);
    },
    onSuccess: async (_result, input) => {
      setNotice(input.action === "cancel" ? "Word 作业已取消；不会发布半成品。" : "Word 作业已重新进入队列。以前的失败记录仍保留。" );
      await queryClient.invalidateQueries({ queryKey: ["research-word-jobs", props.projectId, props.manuscriptId] });
    }
  });
  const upload = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("请选择 DOCX 文件");
      const token = getStoredToken();
      const endpoint = `${API_ORIGIN}/api/research-word/import?projectId=${props.projectId}&manuscriptId=${props.manuscriptId}&revisionId=${props.revisionId}`;
      const response = await fetch(endpoint, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": DOCX_MIME,
          "x-file-name": encodeURIComponent(file.name),
          "x-idempotency-key": requestKey(),
          "x-license-confirmed": "true",
          ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {})
        },
        body: file
      });
      const payload = await response.json().catch(() => ({ message: "Word 导入响应无法解析" })) as WordUploadResponse;
      if (!response.ok || !payload.item) throw new Error(payload.message || `Word 导入失败（${response.status}）`);
      return payload;
    },
    onSuccess: async (result) => {
      setFile(null);
      setLicenseConfirmed(false);
      setNotice(result.reused || result.idempotent
        ? "已复用相同 DOCX 的导入作业。解析完成后仍只会生成待审建议。"
        : "DOCX 已进入解析队列。解析结果只会成为待审建议，不会覆盖当前正文。" );
      await queryClient.invalidateQueries({ queryKey: ["research-word-jobs", props.projectId, props.manuscriptId] });
    }
  });
  const download = useMutation({
    mutationFn: async (version: { downloadUrl: string; filename: string }) => {
      const token = getStoredToken();
      const response = await fetch(`${API_ORIGIN}${version.downloadUrl}`, {
        credentials: "include",
        headers: token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : undefined
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({ message: "Word 下载失败" })) as { message?: string };
        throw new Error(payload.message || `Word 下载失败（${response.status}）`);
      }
      return { blob: await response.blob(), filename: version.filename };
    },
    onSuccess: ({ blob, filename }) => {
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      setNotice("已通过当前项目权限下载经重开与渲染门禁通过的 DOCX。" );
    }
  });

  function submitImport(event: FormEvent) {
    event.preventDefault();
    setNotice("");
    if (props.canWrite && file && licenseConfirmed) upload.mutate();
  }

  const activeCount = (jobs.data?.items ?? []).filter((job) => job.status === "queued" || job.status === "running").length;
  const currentRevision = `v${props.revisionNo} · revision #${props.revisionId} · sha256:${props.revisionContentHash.slice(0, 16)}…`;

  return (
    <section className="mt-6 border-t border-slate-200 pt-5" aria-labelledby="research-word-artifact-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 id="research-word-artifact-title" className="text-lg font-semibold text-slate-900">Word 产物与 DOCX 往返</h3>
          <p className="mt-1 text-sm leading-6 text-slate-500">导出固定到精确文稿版本；导入只建立待审建议，任何操作都不会静默覆盖正文。</p>
        </div>
        <span className={`rounded-full px-3 py-1 text-sm ${activeCount ? "bg-amber-50 text-amber-700" : "bg-emerald-50 text-emerald-700"}`}>{activeCount ? `${activeCount} 个 Word 作业处理中` : "Word 队列空闲"}</span>
      </div>

      <div className="mt-4 rounded-xl bg-slate-50 p-4" aria-label="Word 精确版本">
        <p className="text-xs font-medium uppercase tracking-wide text-slate-500">当前不可变导出基线</p>
        <p className="mt-1 break-all font-mono text-sm text-slate-800">{currentRevision}</p>
        <p className="mt-1 text-xs text-slate-500">文稿：{props.manuscriptTitle}</p>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200 p-4" aria-labelledby="word-export-title">
          <h4 id="word-export-title" className="font-semibold text-slate-900">从当前 revision 导出</h4>
          <p className="mt-1 text-xs leading-5 text-slate-500">只有文档包、重开解析和渲染三道门禁全部通过后，版本才会出现在下载区。</p>
          <button className="btn primary mt-4" type="button" disabled={!props.canWrite || createExport.isPending} onClick={() => createExport.mutate()}>{createExport.isPending ? "正在创建导出作业…" : `导出 v${props.revisionNo} 为 DOCX`}</button>
          {!props.canWrite ? <p className="mt-2 text-xs text-amber-700">当前角色可下载已有产物，但不能创建新导出。</p> : null}
        </section>

        <form className="rounded-xl border border-slate-200 p-4" onSubmit={submitImport} aria-labelledby="word-import-title">
          <h4 id="word-import-title" className="font-semibold text-slate-900">导入修改后的 DOCX</h4>
          <p className="mt-1 rounded-lg bg-amber-50 p-3 text-xs font-medium leading-5 text-amber-800">DOCX 解析后先成为待审建议，不会覆盖当前正文。你需要进入建议审阅并明确接受，才会生成新的不可变 revision。</p>
          <label className="mt-3 grid gap-1 text-sm font-medium text-slate-700">导入 DOCX 文件
            <input className="rounded-lg border border-slate-300 px-3 py-2 text-sm" type="file" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" disabled={!props.canWrite || upload.isPending} onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
          </label>
          <label className="mt-3 flex items-start gap-2 text-xs leading-5 text-slate-600"><input className="mt-1 h-4 w-4" type="checkbox" checked={licenseConfirmed} disabled={!props.canWrite || upload.isPending} onChange={(event) => setLicenseConfirmed(event.target.checked)} />我确认拥有保存和导入该 DOCX 的权利。</label>
          <button className="outline-btn mt-3" type="submit" disabled={!props.canWrite || !file || !licenseConfirmed || upload.isPending}>{upload.isPending ? "正在校验并上传…" : "上传并生成待审建议"}</button>
        </form>
      </div>

      {notice ? <p className="mt-4 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700" role="status">{notice}</p> : null}
      {jobs.error || versions.error || createExport.error || transition.error || upload.error || download.error ? <p className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">{jobs.error?.message ?? versions.error?.message ?? createExport.error?.message ?? transition.error?.message ?? upload.error?.message ?? download.error?.message}</p> : null}

      <section className="mt-5" aria-labelledby="word-jobs-title">
        <div className="flex items-center justify-between gap-3"><h4 id="word-jobs-title" className="font-semibold text-slate-900">Word 作业</h4><span className="text-xs text-slate-400">{jobs.data?.items.length ?? 0} 条</span></div>
        {jobs.isLoading ? <div className="empty-state">正在读取 Word 作业…</div> : !jobs.data?.items.length ? <div className="empty-state">尚无 Word 导出或导入作业。</div> : (
          <div className="mt-3 grid gap-3">
            {jobs.data.items.map((job) => <article key={job.publicId} className="rounded-xl border border-slate-200 p-4" data-testid={`word-job-${job.publicId}`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div><p className="font-medium text-slate-900">{job.direction === "export" ? "DOCX 导出" : "DOCX 导入"} · revision #{job.revisionId}</p><p className="mt-1 font-mono text-[11px] text-slate-400">{job.publicId} · CAS v{job.version}</p></div>
                <span className={`rounded-full px-2 py-1 text-xs ${job.status === "completed" ? "bg-emerald-50 text-emerald-700" : job.status === "failed" ? "bg-red-50 text-red-700" : job.status === "cancelled" ? "bg-slate-100 text-slate-600" : "bg-amber-50 text-amber-700"}`}>{jobStatusLabel(job.status)}</span>
              </div>
              <p className="mt-2 text-xs text-slate-500">阶段：{phaseLabel(job.phase)} · preset {job.provenance.presetVersion} · schema {job.provenance.schemaVersion}</p>
              {job.gates ? <p className="mt-2 text-xs text-slate-600">门禁：package {gateLabel(job.gates.package)} · reopen {gateLabel(job.gates.reopen)} · render {gateLabel(job.gates.render)}</p> : null}
              {job.failure ? <p className="mt-2 rounded-lg bg-red-50 p-2 text-xs text-red-700">{job.failure.message}（{job.failure.code}）</p> : null}
              {job.direction === "import" && job.status === "completed" && job.outputProposalId ? <div className="mt-3 rounded-lg bg-sky-50 p-3 text-sm text-sky-800"><p>已生成待审建议 #{job.outputProposalId}；当前正文未改变。</p><button className="mt-2 border-0 bg-transparent p-0 font-medium text-sky-700 hover:underline" type="button" onClick={() => props.onOpenProposal(job.outputProposalId!)}>进入现有建议审阅</button></div> : null}
              <div className="mt-3 flex flex-wrap gap-3">
                {props.canWrite && (job.status === "queued" || job.status === "running") ? <button className="text-xs text-red-600 hover:underline" type="button" disabled={transition.isPending} onClick={() => transition.mutate({ action: "cancel", publicId: job.publicId, version: job.version })}>取消作业</button> : null}
                {props.canWrite && job.status === "failed" && job.failure?.code !== "word_toolchain_changed" ? <button className="text-xs text-sky-700 hover:underline" type="button" disabled={transition.isPending} onClick={() => transition.mutate({ action: "retry", publicId: job.publicId, version: job.version })}>重试作业</button> : null}
              </div>
            </article>)}
          </div>
        )}
      </section>

      <section className="mt-5" aria-labelledby="word-versions-title">
        <div className="flex items-center justify-between gap-3"><h4 id="word-versions-title" className="font-semibold text-slate-900">可下载 DOCX 版本</h4><span className="text-xs text-slate-400">{versions.data?.items.length ?? 0} 个</span></div>
        {versions.isLoading ? <div className="empty-state">正在读取产物版本…</div> : !versions.data?.items.length ? <div className="empty-state">尚无通过全部门禁的 DOCX。</div> : <div className="mt-3 grid gap-3 md:grid-cols-2">
          {versions.data.items.map((version) => <article key={version.publicId} className="rounded-xl border border-slate-200 p-4">
            <div className="flex items-start justify-between gap-3"><div><p className="font-medium text-slate-900">Word v{version.versionNo} · revision #{version.revisionId}</p><p className="mt-1 break-all text-xs text-slate-500">{version.filename} · {humanBytes(version.byteSize)}</p></div><span className="rounded-full bg-emerald-50 px-2 py-1 text-xs text-emerald-700">门禁通过</span></div>
            <p className="mt-2 text-xs text-slate-500">package / reopen / render：{gateLabel(version.gates.package)} / {gateLabel(version.gates.reopen)} / {gateLabel(version.gates.render)} · {version.gates.pageCount ?? "?"} 页 · {version.gates.warningCount ?? 0} 条警告</p>
            <p className="mt-1 text-[11px] text-slate-400">generator {version.provenance.generatorVersion} · preset {version.provenance.presetVersion}</p>
            <button className="outline-btn mt-3" type="button" disabled={download.isPending} onClick={() => download.mutate({ downloadUrl: version.downloadUrl, filename: version.filename })}>{download.isPending ? "正在鉴权下载…" : "下载 DOCX"}</button>
          </article>)}
        </div>}
      </section>
    </section>
  );
}
