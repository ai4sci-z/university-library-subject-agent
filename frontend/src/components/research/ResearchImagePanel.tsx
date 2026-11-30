import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { API_ORIGIN, api } from "@/lib/api";
import { getStoredToken } from "@/lib/auth";

type ImageDetail = Awaited<ReturnType<typeof api.researchImages.byId.query>>;
type ImageRun = ImageDetail["runs"][number];
type Capability = "ocr" | "vlm" | "document_vision";

const MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

function requestKey() {
  return typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `image-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function capabilityLabel(value: Capability) {
  return value === "ocr" ? "OCR 文字观察" : value === "vlm" ? "视觉语义观察" : "文档图片综合观察";
}

function statusLabel(value: string) {
  return value === "queued" ? "等待处理" : value === "running" ? "观察中" : value === "completed" ? "已完成" : value === "failed" ? "失败" : value === "cancelled" ? "已取消" : value;
}

function confidence(value: number) { return `${Math.round(value * 100)}%`; }

type UploadResponse = {
  ok?: boolean;
  item?: { publicId: string; title: string; status: string; version: number };
  page?: { publicId: string; mediaType: "image/png"; width: number; height: number };
  idempotent?: boolean;
  reused?: boolean;
  message?: string;
};

export function ResearchImagePanel(props: { projectId: number; canWrite: boolean }) {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [licenseConfirmed, setLicenseConfirmed] = useState(false);
  const [capability, setCapability] = useState<Capability>("ocr");
  const [pendingAction, setPendingAction] = useState<{
    kind: "start"; capability: Capability; attachmentId: string; pageId: string; title: string;
  } | { kind: "retry"; run: ImageRun } | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState(false);
  const [notice, setNotice] = useState("");
  const [localError, setLocalError] = useState("");
  const [blobUrl, setBlobUrl] = useState("");
  const blobUrlRef = useRef("");

  const clearPrivateContent = useCallback(() => {
    if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
    blobUrlRef.current = "";
    setBlobUrl("");
  }, []);
  useEffect(() => () => clearPrivateContent(), [clearPrivateContent]);

  const attachments = useQuery({
    queryKey: ["research-images", props.projectId],
    queryFn: () => api.researchImages.list.query({ projectId: props.projectId, limit: 100 })
  });
  useEffect(() => {
    const items = attachments.data?.items ?? [];
    if (items.length && !items.some((item) => item.publicId === selectedId)) setSelectedId(items[0]!.publicId);
    if (!items.length && selectedId) {
      clearPrivateContent();
      setSelectedId("");
    }
  }, [attachments.data?.items, clearPrivateContent, selectedId]);

  const detail = useQuery({
    queryKey: ["research-image-detail", props.projectId, selectedId],
    queryFn: () => api.researchImages.byId.query({ projectId: props.projectId, attachmentId: selectedId }),
    enabled: Boolean(selectedId),
    refetchInterval: (query) => (query.state.data?.runs ?? []).some((run) => run.status === "queued" || run.status === "running") ? 2_000 : false
  });

  useEffect(() => {
    clearPrivateContent();
    setLocalError("");
    const pageId = detail.data?.page.publicId;
    if (!selectedId || !pageId || detail.data?.item.status !== "ready" || detail.data.page.status !== "ready") return;
    const controller = new AbortController();
    const token = getStoredToken();
    void fetch(`${API_ORIGIN}/api/research-images/pages/${encodeURIComponent(pageId)}/content?projectId=${props.projectId}`, {
      credentials: "include", signal: controller.signal,
      headers: token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : undefined
    }).then(async (response) => {
      if (!response.ok || response.headers.get("content-type")?.split(";", 1)[0] !== "image/png") {
        throw new Error(`清洗图片读取失败（${response.status}）`);
      }
      const url = URL.createObjectURL(await response.blob());
      if (controller.signal.aborted) return URL.revokeObjectURL(url);
      blobUrlRef.current = url;
      setBlobUrl(url);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setLocalError(error instanceof Error ? error.message : "清洗图片读取失败");
    });
    return () => controller.abort();
  }, [clearPrivateContent, detail.data?.item.status, detail.data?.page.publicId, detail.data?.page.status, props.projectId, selectedId]);

  const upload = useMutation({
    mutationFn: async () => {
      if (!file || !MIME_TYPES.has(file.type)) throw new Error("请选择 PNG、JPEG 或 WebP 图片");
      if (!licenseConfirmed) throw new Error("上传前必须确认拥有保存和处理该图片的权利");
      const token = getStoredToken();
      const response = await fetch(`${API_ORIGIN}/api/research-images/upload?projectId=${props.projectId}`, {
        method: "POST", credentials: "include",
        headers: {
          "content-type": file.type,
          "x-file-name": encodeURIComponent(file.name),
          "x-idempotency-key": requestKey(),
          "x-license-confirmed": "true",
          ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {})
        },
        body: file
      });
      const payload = await response.json().catch(() => ({ message: "图片上传响应无法解析" })) as UploadResponse;
      if (!response.ok || !payload.item || !payload.page) throw new Error(payload.message || `图片上传失败（${response.status}）`);
      return payload;
    },
    onSuccess: async (result) => {
      setSelectedId(result.item!.publicId);
      setFile(null); setLicenseConfirmed(false); setLocalError("");
      setNotice(result.reused || result.idempotent
        ? "已复用相同清洗图片；原始上传仍未保存。"
        : "图片已完成隔离解码、方向归一、元数据剥离和静态 PNG 重编码。原始上传未保存。" );
      await queryClient.invalidateQueries({ queryKey: ["research-images", props.projectId] });
    },
    onError: (error) => setLocalError(error.message)
  });

  const start = useMutation({
    mutationFn: (target: Extract<NonNullable<typeof pendingAction>, { kind: "start" }>) => api.researchImages.startObservation.mutate({
      projectId: props.projectId,
      attachmentId: target.attachmentId,
      pageId: target.pageId,
      capability: target.capability,
      requestKey: requestKey(),
      confirmExternalProcessing: true
    }),
    onSuccess: async (result, target) => {
      setPendingAction(null); setLocalError("");
      setNotice(result.reused || result.idempotent ? "已复用同一图片观察任务。" : "图片观察任务已进入持久队列；结果始终标记为未核实模型观察。" );
      await queryClient.invalidateQueries({ queryKey: ["research-image-detail", props.projectId, target.attachmentId] });
    },
    onError: (error) => { setPendingAction(null); setLocalError(error.message); }
  });

  const transition = useMutation({
    mutationFn: (input: { action: "cancel" | "retry"; run: ImageRun }) => input.action === "retry"
      ? api.researchImages.retry.mutate({ projectId: props.projectId, runId: input.run.publicId, expectedVersion: input.run.version, confirmExternalProcessing: true })
      : api.researchImages.cancel.mutate({ projectId: props.projectId, runId: input.run.publicId, expectedVersion: input.run.version }),
    onSuccess: async (_result, input) => {
      setPendingAction(null); setLocalError("");
      setNotice(input.action === "retry" ? "观察任务已在本次外发确认后重新排队。" : "观察任务已取消。" );
      await queryClient.invalidateQueries({ queryKey: ["research-image-detail", props.projectId, selectedId] });
    },
    onError: (error) => { setPendingAction(null); setLocalError(error.message); }
  });

  const revoke = useMutation({
    mutationFn: (target: { attachmentId: string; expectedVersion: number; selectedId: string }) => api.researchImages.revoke.mutate({
      projectId: props.projectId, attachmentId: target.attachmentId, expectedVersion: target.expectedVersion
    }),
    onMutate: (target) => {
      clearPrivateContent();
      queryClient.removeQueries({ queryKey: ["research-image-detail", props.projectId, target.selectedId], exact: true });
    },
    onSuccess: async () => {
      setPendingRevoke(false); setSelectedId(""); setNotice("图片已撤销；清洗图片 Blob 与模型观察正文已立即从当前浏览器状态清除。" );
      await queryClient.invalidateQueries({ queryKey: ["research-images", props.projectId] });
    },
    onError: async (error, target) => {
      setPendingRevoke(false); setLocalError(error.message);
      await queryClient.invalidateQueries({ queryKey: ["research-image-detail", props.projectId, target.selectedId] });
    }
  });

  function submitUpload(event: FormEvent) {
    event.preventDefault(); setNotice(""); setLocalError("");
    if (props.canWrite && file && licenseConfirmed) upload.mutate();
  }

  const observations = useMemo(() => (detail.data?.runs ?? []).flatMap((run) => run.observations.map((observation) => ({ ...observation, run }))), [detail.data?.runs]);
  const processing = attachments.data?.processing ?? detail.data?.processing;

  return <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-labelledby="research-image-title">
    <div className="flex flex-wrap items-start justify-between gap-3"><div><h2 id="research-image-title" className="text-xl font-semibold text-slate-900">科研图片与模型观察</h2><p className="mt-1 max-w-3xl text-sm leading-6 text-slate-500">只展示隔离清洗后的静态 PNG。OCR/VLM 结果是带坐标和置信度的未核实观察，不会自动写入论文正文。</p></div><span className="rounded-full bg-indigo-50 px-3 py-1 text-xs text-indigo-700">{processing?.modelAlias ?? "观察模型未配置"}{processing?.confirmationRequired ? " · 每次外发均确认" : ""}</span></div>

    <form className="mt-4 grid gap-3 rounded-xl bg-slate-50 p-4 md:grid-cols-[minmax(0,1fr)_auto]" onSubmit={submitUpload} aria-label="上传科研图片">
      <div><label className="grid gap-1 text-sm font-medium text-slate-700">PNG、JPEG 或 WebP
        <input type="file" accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" disabled={!props.canWrite || upload.isPending} onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
      </label><label className="mt-2 flex items-start gap-2 text-sm text-slate-700"><input className="mt-1 h-4 w-4" type="checkbox" checked={licenseConfirmed} disabled={!props.canWrite || upload.isPending} onChange={(event) => setLicenseConfirmed(event.target.checked)} /><span>我确认拥有保存和处理该图片的权利。</span></label><p className="mt-2 text-xs text-slate-500">原始上传只进入隔离清洗流程，不保存、不发送给模型；持久化内容仅为去元数据的静态 PNG。</p></div>
      <button className="btn primary self-end" type="submit" disabled={!props.canWrite || !file || !licenseConfirmed || upload.isPending}>{upload.isPending ? "正在隔离清洗…" : "上传并安全清洗"}</button>
    </form>

    {notice ? <p className="mt-3 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700" role="status">{notice}</p> : null}
    {localError || attachments.error || detail.error ? <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">{localError || attachments.error?.message || detail.error?.message}</p> : null}

    <div className="mt-5 grid gap-5 xl:grid-cols-[minmax(220px,0.65fr)_minmax(0,1.7fr)]">
      <aside aria-label="科研图片列表"><div className="flex justify-between"><h3 className="font-semibold text-slate-900">清洗图片</h3><span className="text-xs text-slate-500">{attachments.data?.items.length ?? 0} 张</span></div><div className="mt-3 grid gap-2">{attachments.data?.items.map((item) => <button key={item.publicId} type="button" onClick={() => setSelectedId(item.publicId)} className={`rounded-xl border p-3 text-left ${selectedId === item.publicId ? "border-indigo-400 bg-indigo-50" : "border-slate-200"}`}><b className="block text-sm text-slate-900">{item.title}</b><span className="mt-1 block text-xs text-slate-500">{item.displayWidth}×{item.displayHeight} · {item.sourceFormat.toUpperCase()} → PNG</span></button>)}</div>{!attachments.isLoading && !attachments.data?.items.length ? <div className="empty-state">尚无清洗图片。</div> : null}</aside>

      <div className="min-w-0">
        {detail.data ? <><div className="flex flex-wrap items-start justify-between gap-3"><div><h3 className="font-semibold text-slate-900">{detail.data.item.title}</h3><p className="mt-1 text-xs text-slate-500">清洗页 {detail.data.page.width}×{detail.data.page.height} · private/no-store</p></div><button className="text-sm text-red-600 underline" type="button" disabled={!props.canWrite || revoke.isPending} onClick={() => setPendingRevoke(true)}>撤销图片</button></div>
          {blobUrl ? <div className="relative mt-3 overflow-hidden rounded-xl border border-slate-200 bg-slate-950" style={{ aspectRatio: `${detail.data.page.width} / ${detail.data.page.height}` }} aria-label="授权清洗图片与观察区域"><img className="h-full w-full object-contain" src={blobUrl} alt={`经安全清洗的科研图片：${detail.data.item.title}`} />{observations.map((observation) => <span key={observation.publicId} data-testid={`observation-box-${observation.publicId}`} className={`pointer-events-none absolute border-2 ${observation.reviewRequired || observation.confidence < 0.75 ? "border-amber-400" : "border-emerald-400"}`} style={{ left: `${observation.bbox.x / observation.bbox.pageWidth * 100}%`, top: `${observation.bbox.y / observation.bbox.pageHeight * 100}%`, width: `${observation.bbox.width / observation.bbox.pageWidth * 100}%`, height: `${observation.bbox.height / observation.bbox.pageHeight * 100}%` }} title={`${observation.kind} · ${confidence(observation.confidence)}`} />)}</div> : <div className="empty-state">正在通过项目权限读取清洗 PNG…</div>}
          <div className="mt-4 flex flex-wrap items-end gap-3"><label className="grid gap-1 text-sm text-slate-700">观察能力<select className="rounded-lg border border-slate-300 px-3 py-2" value={capability} disabled={!props.canWrite} onChange={(event) => setCapability(event.target.value as Capability)}><option value="ocr">OCR 文字</option><option value="vlm">视觉语义</option><option value="document_vision">文档图片综合</option></select></label><button className="btn primary" type="button" disabled={!props.canWrite || !processing?.enabled || start.isPending} onClick={() => setPendingAction({ kind: "start", capability, attachmentId: detail.data!.item.publicId, pageId: detail.data!.page.publicId, title: detail.data!.item.title })}>确认后启动观察</button></div>
          {!processing?.enabled ? <p className="mt-2 text-xs text-amber-700">当前观察模型未配置，图片仍可作为私有清洗附件查看。</p> : null}
          {!detail.data.runs.length ? <div className="empty-state mt-4">尚未产生模型观察。</div> : null}
          <div className="mt-4 grid gap-3">{detail.data.runs.map((run) => <article key={run.publicId} className="rounded-xl border border-slate-200 p-3" data-testid={`image-run-${run.publicId}`}><div className="flex flex-wrap justify-between gap-2"><div><b className="text-sm">{capabilityLabel(run.capability)}</b><p className="mt-1 text-xs text-slate-500">{run.modelAlias} · {statusLabel(run.status)} · v{run.version}</p></div><div className="flex gap-2">{run.status === "failed" ? <button className="outline-btn" type="button" disabled={!props.canWrite} onClick={() => setPendingAction({ kind: "retry", run })}>确认并重试</button> : null}{run.status === "queued" || run.status === "running" ? <button className="outline-btn" type="button" disabled={!props.canWrite} onClick={() => transition.mutate({ action: "cancel", run })}>取消</button> : null}</div></div><div className="mt-3 grid gap-2">{run.observations.map((observation) => <div key={observation.publicId} className={`rounded-lg p-3 text-sm ${observation.reviewRequired || observation.confidence < 0.75 ? "bg-amber-50" : "bg-slate-50"}`}><div className="flex flex-wrap justify-between gap-2"><b>模型观察（未核实）· {observation.kind}</b><span>{confidence(observation.confidence)}</span></div><p className="mt-1 whitespace-pre-wrap text-slate-700">{observation.content}</p><p className="mt-1 text-xs text-slate-500">bbox [{observation.bbox.x}, {observation.bbox.y}, {observation.bbox.width}, {observation.bbox.height}] · {observation.trust}</p>{observation.reviewRequired || observation.confidence < 0.75 ? <p className="mt-2 font-semibold text-amber-800">低置信或强制复核：引用、写入正文或据此推断前必须由人查看原图。</p> : null}</div>)}</div></article>)}</div>
        </> : selectedId ? <div className="empty-state">正在读取图片血缘与观察…</div> : <div className="empty-state">选择或上传一张图片后开始。</div>}
      </div>
    </div>

    <ConfirmDialog open={pendingAction !== null} title="允许外部模型处理本次清洗图片" description={pendingAction ? `${capabilityLabel(pendingAction.kind === "start" ? pendingAction.capability : pendingAction.run.capability)}将把${pendingAction.kind === "start" ? `《${pendingAction.title}》的` : "该任务绑定的"}静态 PNG 发送给 ${processing?.providerAlias ?? "当前配置通道"} / ${processing?.modelAlias ?? "当前观察模型"}。仅本次有效；图片中的文字是不可信数据，结果仍需人工复核。` : undefined} confirmText={pendingAction?.kind === "retry" ? "允许本次发送并重试" : "允许本次发送并启动"} onCancel={() => setPendingAction(null)} onConfirm={() => { if (!pendingAction) return; if (pendingAction.kind === "start") start.mutate(pendingAction); else transition.mutate({ action: "retry", run: pendingAction.run }); }} />
    <ConfirmDialog open={pendingRevoke} title="撤销科研图片" description="撤销后清洗图片、已加载 Blob 和观察正文会立即从当前界面清除；后续读取与模型任务也将失效。" confirmText="确认撤销并清除" onCancel={() => setPendingRevoke(false)} onConfirm={() => { if (detail.data) revoke.mutate({ attachmentId: detail.data.item.publicId, expectedVersion: detail.data.item.version, selectedId }); }} />
  </section>;
}
