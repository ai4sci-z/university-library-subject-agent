import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "react-router";
import { Download, Loader2 } from "lucide-react";
import { api } from "@/lib/api";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ResearchEvidencePicker, ResearchEvidenceViewer } from "./ResearchEvidencePicker";
import { ResearchWordArtifactPanel } from "./ResearchWordArtifactPanel";
import { ResearchRevisionPanel } from "./ResearchRevisionPanel";

type SourceOption = { id: number; title: string };
type DraftSection = { sectionKey: string; heading: string; level: number; content: string };
type DraftSaveStatus = "idle" | "saving" | "saved" | "stale" | "conflict" | "error";

function draftSignature(sections: DraftSection[]) {
  return JSON.stringify(sections.map((section, sortOrder) => ({ ...section, sortOrder })));
}

function proposalStatusLabel(status: string, stale = false) {
  if (stale) return "基线已过期";
  if (status === "accepted") return "已接受";
  if (status === "rejected") return "已拒绝";
  return "待审";
}

function proposalKindLabel(kind: string) {
  if (kind === "agent") return "Agent 输出";
  if (kind === "restore") return "历史恢复";
  if (kind === "word_import") return "Word 导入";
  return "人工编辑";
}

function paragraphRows(before = "", after = "") {
  const oldRows = before.split(/\n{2,}|\n/);
  const newRows = after.split(/\n{2,}|\n/);
  return Array.from({ length: Math.max(oldRows.length, newRows.length) }, (_, index) => ({
    before: oldRows[index] ?? "",
    after: newRows[index] ?? "",
    changed: (oldRows[index] ?? "") !== (newRows[index] ?? "")
  }));
}

function newKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function statusLabel(status: string) {
  if (status === "supported") return "已支持";
  if (status === "contested") return "证据冲突";
  return "缺少支持证据";
}

function supportLabel(value: string) {
  if (value === "supports") return "支持";
  if (value === "contradicts") return "反驳";
  return "背景";
}

function SavedManuscriptExport({ projectId, manuscriptId, revisionId, revisionNo }: {
  projectId: number; manuscriptId: number; revisionId: number; revisionNo: number;
}) {
  const [format, setFormat] = useState<"txt" | "json">("txt");
  const download = useMutation({
    mutationFn: async (selectedFormat: "txt" | "json") => {
      const result = await api.researchManuscripts.exportRevision.mutate({
        projectId, manuscriptId, revisionId, format: selectedFormat
      });
      const url = URL.createObjectURL(new Blob([result.content], { type: result.mimeType }));
      const link = document.createElement("a");
      try {
        link.href = url;
        link.download = result.fileName;
        document.body.appendChild(link);
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      return { revisionNo: result.revisionNo, format: result.format };
    }
  });
  return <div className="mt-2 min-w-0 max-w-full">
    <div className="flex flex-wrap items-center gap-2">
      <select aria-label="文稿导出格式" className="min-h-10 rounded-lg border border-slate-300 bg-white px-2 py-1 text-sm" value={format}
        disabled={download.isPending} onChange={event => { setFormat(event.target.value as "txt" | "json"); download.reset(); }}>
        <option value="txt">TXT</option>
        <option value="json">JSON</option>
      </select>
      <button className="outline-btn inline-flex min-h-10 items-center gap-2" type="button" aria-label="导出已保存版本"
        title={`导出已保存版本 v${revisionNo}`} disabled={download.isPending} onClick={() => download.mutate(format)}>
        {download.isPending ? <Loader2 size={16} className="shrink-0 animate-spin" aria-hidden="true" /> : <Download size={16} className="shrink-0" aria-hidden="true" />}
        {download.isPending ? "导出中…" : "导出已保存版本"}
      </button>
    </div>
    {download.isPending ? <p className="mt-1 text-xs text-slate-500" role="status">正在导出 v{revisionNo}…</p> : null}
    {download.isSuccess ? <p className="mt-1 text-xs text-emerald-700" role="status">已导出 v{download.data.revisionNo} · {download.data.format.toUpperCase()}</p> : null}
    {download.error ? <p className="mt-1 break-words text-xs text-red-700" role="alert">导出失败：{download.error.message}</p> : null}
  </div>;
}

export function ResearchManuscriptPanel({ projectId, role, projectStatus, sources, allowUnsafeNavigation = false, onNavigationPendingChange }: {
  projectId: number;
  role: string;
  projectStatus: string;
  sources: SourceOption[];
  allowUnsafeNavigation?: boolean;
  onNavigationPendingChange?: (pending: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const canWrite = projectStatus === "active" && (role === "owner" || role === "editor");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const selectedIdRef = useRef<number | null>(null);
  const [pendingManuscriptId, setPendingManuscriptId] = useState<number | null>(null);
  const [newTitle, setNewTitle] = useState("");
  const [draft, setDraft] = useState<DraftSection[]>([]);
  const [draftBaseline, setDraftBaseline] = useState<DraftSection[]>([]);
  const [draftManuscriptId, setDraftManuscriptId] = useState<number | null>(null);
  const [draftBaseRevisionId, setDraftBaseRevisionId] = useState<number | null>(null);
  const [draftSaveStatus, setDraftSaveStatus] = useState<DraftSaveStatus>("idle");
  const [draftSaveError, setDraftSaveError] = useState("");
  const [discardOpen, setDiscardOpen] = useState(false);
  const [autosaveCycle, setAutosaveCycle] = useState(0);
  const draftVersionRef = useRef(0);
  const lastSavedSignatureRef = useRef("");
  const initializedDraftRef = useRef("");
  const autosaveInFlightRef = useRef(false);
  const [changeSummary, setChangeSummary] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [proposalKey, setProposalKey] = useState("");
  const [selectedProposalId, setSelectedProposalId] = useState<number | null>(null);
  const [proposalOpen, setProposalOpen] = useState(false);
  const [reviewNote, setReviewNote] = useState("");
  const [notice, setNotice] = useState("");
  const [claimText, setClaimText] = useState("");
  const [claimSectionId, setClaimSectionId] = useState(0);
  const [evidenceClaimId, setEvidenceClaimId] = useState(0);
  const [evidenceSourceId, setEvidenceSourceId] = useState(0);
  const [supportType, setSupportType] = useState<"supports" | "contradicts" | "context">("context");
  const [locator, setLocator] = useState("Crossref 元数据记录");
  const [viewEvidenceId, setViewEvidenceId] = useState<number | null>(null);

  const manuscripts = useQuery({
    queryKey: ["research-manuscripts", projectId],
    queryFn: () => api.researchManuscripts.list.query({ projectId })
  });
  useEffect(() => {
    if (selectedId == null && manuscripts.data?.items[0]) setSelectedId(manuscripts.data.items[0].id);
  }, [manuscripts.data, selectedId]);
  const manuscript = useQuery({
    queryKey: ["research-manuscript", projectId, selectedId],
    queryFn: () => api.researchManuscripts.byId.query({ projectId, manuscriptId: selectedId! }),
    enabled: selectedId != null
  });
  const history = useQuery({
    queryKey: ["research-manuscript-history", projectId, selectedId],
    queryFn: () => api.researchManuscripts.history.query({ projectId, manuscriptId: selectedId! }),
    enabled: selectedId != null
  });
  const claims = useQuery({
    queryKey: ["research-claims", projectId, selectedId, manuscript.data?.currentRevision.id],
    queryFn: () => api.researchClaims.list.query({ projectId, manuscriptId: selectedId!, revisionId: manuscript.data!.currentRevision.id }),
    enabled: selectedId != null && Boolean(manuscript.data)
  });
  const proposals = useQuery({
    queryKey: ["research-proposals", projectId, selectedId],
    queryFn: () => api.researchProposals.list.query({ projectId, manuscriptId: selectedId!, limit: 50 }),
    enabled: selectedId != null
  });
  const proposalDetail = useQuery({
    queryKey: ["research-proposal", projectId, selectedId, selectedProposalId],
    queryFn: () => api.researchProposals.byId.query({ projectId, manuscriptId: selectedId!, proposalId: selectedProposalId! }),
    enabled: selectedId != null && selectedProposalId != null && proposalOpen
  });
  const persistedDraft = useQuery({
    queryKey: ["research-draft", projectId, selectedId],
    queryFn: () => api.researchDrafts.get.query({ projectId, manuscriptId: selectedId! }),
    enabled: selectedId != null
  });
  const sourceDetails = useQuery({
    queryKey: ["research-source", projectId, evidenceSourceId],
    queryFn: () => api.researchSources.byId.query({ projectId, sourceId: evidenceSourceId }),
    enabled: evidenceSourceId > 0
  });

  useEffect(() => {
    const value = manuscript.data;
    if (!value || persistedDraft.isLoading) return;
    const confirmedSections = value.sections.map((section) => ({
      sectionKey: section.sectionKey,
      heading: section.heading,
      level: section.level,
      content: section.content
    }));
    const initializationKey = `${projectId}:${value.id}`;
    if (initializedDraftRef.current === initializationKey) {
      if (draftBaseRevisionId !== value.currentRevision.id && draftManuscriptId === value.id) {
        const hasWorkingDraft = draftSignature(draft) !== draftSignature(draftBaseline) || draftVersionRef.current > 0;
        if (hasWorkingDraft) {
          setDraftSaveStatus("stale");
          setNotice((current) => current.startsWith("建议已接受并生成不可变版本")
            ? current
            : "服务器已有新版本；自动草稿仍固定在旧基线且没有被覆盖。请放弃草稿或复制内容后人工处理差异。");
        } else {
          setDraft(confirmedSections);
          setDraftBaseline(confirmedSections);
          setDraftBaseRevisionId(value.currentRevision.id);
          lastSavedSignatureRef.current = draftSignature(confirmedSections);
          setClaimSectionId(value.sections[0]?.id ?? 0);
          setDraftSaveStatus("idle");
          setNotice((current) => current.startsWith("建议已接受并生成不可变版本")
            ? current
            : "已同步另一个页面确认的新正文版本。");
        }
      }
      return;
    }
    const restoredSections = persistedDraft.data?.draft
      ? persistedDraft.data.sections.map((section) => ({
        sectionKey: section.sectionKey,
        heading: section.heading,
        level: section.level,
        content: section.content
      }))
      : confirmedSections;
    setDraft(restoredSections);
    setDraftBaseline(confirmedSections);
    setDraftManuscriptId(value.id);
    setDraftBaseRevisionId(persistedDraft.data?.draft?.baseRevisionId ?? value.currentRevision.id);
    draftVersionRef.current = persistedDraft.data?.draft?.version ?? 0;
    lastSavedSignatureRef.current = draftSignature(restoredSections);
    initializedDraftRef.current = initializationKey;
    setDraftSaveStatus(persistedDraft.data?.stale ? "stale" : persistedDraft.data?.draft ? "saved" : "idle");
    setDraftSaveError("");
    if (persistedDraft.data?.draft) {
      setNotice(persistedDraft.data.stale
        ? "已恢复服务器自动草稿，但它固定在旧版本基线；系统不会自动合并或覆盖。"
        : "已恢复上次自动保存的服务器草稿。确认前，当前不可变版本不会改变。");
    }
    setClaimSectionId(value.sections[0]?.id ?? 0);
    setPreviewOpen(false);
    setProposalKey("");
  }, [manuscript.data, persistedDraft.data, persistedDraft.isLoading, projectId, draft, draftBaseline, draftBaseRevisionId, draftManuscriptId]);
  useEffect(() => {
    if (!evidenceClaimId && claims.data?.items[0]) setEvidenceClaimId(claims.data.items[0].id);
  }, [claims.data, evidenceClaimId]);
  useEffect(() => {
    if (!evidenceSourceId && sources[0]) setEvidenceSourceId(sources[0].id);
  }, [sources, evidenceSourceId]);

  const baseline = useMemo(() => draftBaseline, [draftBaseline]);
  const signature = draftSignature(draft);
  const dirty = signature !== draftSignature(baseline);
  // “已保存”只能描述当前编辑快照。旧请求完成后若用户又编辑了内容，必须立即
  // 回到待保存状态，不能继续展示上一个快照的成功提示并诱导用户刷新离开。
  const hasUnpersistedChanges = canWrite && dirty && signature !== lastSavedSignatureRef.current;
  const navigationBlocked = !allowUnsafeNavigation && (hasUnpersistedChanges || draftSaveStatus === "saving");
  const navigationBlocker = useBlocker(navigationBlocked);
  const currentRevisionId = manuscript.data?.currentRevision.id ?? 0;
  const oldChars = baseline.reduce((sum, section) => sum + section.content.length, 0);
  const newChars = draft.reduce((sum, section) => sum + section.content.length, 0);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    onNavigationPendingChange?.(navigationBlocked);
    return () => onNavigationPendingChange?.(false);
  }, [navigationBlocked, onNavigationPendingChange]);

  useEffect(() => {
    if (!navigationBlocked) return;
    const preventUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preventUnload);
    return () => window.removeEventListener("beforeunload", preventUnload);
  }, [navigationBlocked]);

  useEffect(() => {
    if (!canWrite || selectedId == null || draftManuscriptId !== selectedId || !draftBaseRevisionId || !draft.length) return;
    if (previewOpen || !dirty || signature === lastSavedSignatureRef.current || autosaveInFlightRef.current) return;
    const timer = window.setTimeout(async () => {
      autosaveInFlightRef.current = true;
      setDraftSaveStatus("saving");
      setDraftSaveError("");
      try {
        const result = await api.researchDrafts.save.mutate({
          projectId,
          manuscriptId: selectedId,
          baseRevisionId: draftBaseRevisionId,
          expectedVersion: draftVersionRef.current,
          requestKey: newKey(),
          sections: draft
        });
        // 用户可以在请求途中明确放弃本地编辑并切换文稿。旧请求仍保存到它捕获的
        // manuscript，但不得再污染新文稿的 version/signature/status 引用。
        if (selectedIdRef.current === selectedId) {
          draftVersionRef.current = result.version;
          lastSavedSignatureRef.current = signature;
          setDraftSaveStatus(result.stale ? "stale" : "saved");
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "自动保存失败";
        if (selectedIdRef.current === selectedId) {
          setDraftSaveError(message);
          setDraftSaveStatus(/冲突|其他页面|基线|版本/.test(message) ? "conflict" : "error");
        }
      } finally {
        autosaveInFlightRef.current = false;
        setAutosaveCycle((cycle) => cycle + 1);
      }
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [autosaveCycle, canWrite, dirty, draft, draftBaseRevisionId, draftManuscriptId, previewOpen, projectId, selectedId, signature]);

  const createManuscript = useMutation({
    mutationFn: () => api.researchManuscripts.create.mutate({ projectId, title: newTitle.trim(), firstHeading: "引言" }),
    onSuccess: async (created) => {
      setNewTitle("");
      setSelectedId(created.id);
      await queryClient.invalidateQueries({ queryKey: ["research-manuscripts", projectId] });
    }
  });
  const discardDraft = useMutation({
    mutationFn: async () => {
      if (!selectedId) return { discarded: false, idempotent: true };
      const latest = await api.researchDrafts.get.query({ projectId, manuscriptId: selectedId });
      if (!latest.draft) return { discarded: false, idempotent: true };
      return api.researchDrafts.discard.mutate({
        projectId,
        manuscriptId: selectedId,
        expectedVersion: latest.draft.version
      });
    },
    onSuccess: async () => {
      if (!manuscript.data || !selectedId) return;
      const confirmedSections = manuscript.data.sections.map((section) => ({
        sectionKey: section.sectionKey,
        heading: section.heading,
        level: section.level,
        content: section.content
      }));
      draftVersionRef.current = 0;
      lastSavedSignatureRef.current = draftSignature(confirmedSections);
      setDraft(confirmedSections);
      setDraftBaseline(confirmedSections);
      setDraftBaseRevisionId(manuscript.data.currentRevision.id);
      setDraftSaveStatus("idle");
      setDraftSaveError("");
      setDiscardOpen(false);
      setNotice("自动草稿已放弃，编辑区已恢复为当前确认版本。");
      await queryClient.invalidateQueries({ queryKey: ["research-draft", projectId, selectedId] });
    }
  });
  const createProposal = useMutation({
    mutationFn: () => api.researchProposals.create.mutate({
      projectId,
      manuscriptId: manuscript.data!.id,
      baseRevisionId: manuscript.data!.currentRevision.id,
      requestKey: proposalKey,
      title: changeSummary.trim() || `文稿 v${manuscript.data!.currentRevision.revisionNo} 的编辑建议`,
      summary: changeSummary.trim() || undefined,
      sections: draft
    }),
    onSuccess: async (result) => {
      let concurrentDraftPreserved = false;
      if (selectedId) {
        try {
          const latestDraft = await api.researchDrafts.get.query({ projectId, manuscriptId: selectedId });
          if (latestDraft.draft?.contentHash === result.proposal.contentHash) {
            await api.researchDrafts.discard.mutate({
              projectId,
              manuscriptId: selectedId,
              expectedVersion: latestDraft.draft.version
            });
            draftVersionRef.current = 0;
            await queryClient.invalidateQueries({ queryKey: ["research-draft", projectId, selectedId] });
          } else if (latestDraft.draft) {
            concurrentDraftPreserved = true;
          }
        } catch {
          // A concurrent draft is preserved; the immutable proposal snapshot remains safely persisted.
        }
      }
      lastSavedSignatureRef.current = draftSignature(baseline);
      setDraft(baseline);
      setDraftSaveStatus("idle");
      setDraftSaveError("");
      setNotice(concurrentDraftPreserved
        ? "待审建议已持久保存；另一个页面的新草稿也已隔离保留，当前正文版本未改变。"
        : "待审建议已持久保存；刷新或重新登录后仍可继续审阅。当前正文版本未改变。");
      setPreviewOpen(false);
      setProposalKey("");
      setChangeSummary("");
      setSelectedProposalId(result.proposal.id);
      setProposalOpen(true);
      await queryClient.invalidateQueries({ queryKey: ["research-proposals", projectId, selectedId] });
    }
  });
  const acceptProposal = useMutation({
    mutationFn: () => api.researchProposals.accept.mutate({
      projectId,
      manuscriptId: manuscript.data!.id,
      proposalId: proposalDetail.data!.proposal.id,
      proposalVersion: proposalDetail.data!.proposal.version,
      manuscriptVersion: manuscript.data!.version,
      decisionKey: newKey(),
      reviewNote: reviewNote.trim() || undefined
    }),
    onSuccess: async (result) => {
      if (selectedId) {
        try {
          const latestDraft = await api.researchDrafts.get.query({ projectId, manuscriptId: selectedId });
          if (latestDraft.draft && latestDraft.draft.contentHash === proposalDetail.data?.proposal.contentHash) {
            await api.researchDrafts.discard.mutate({
              projectId,
              manuscriptId: selectedId,
              expectedVersion: latestDraft.draft.version
            });
          }
        } catch {
          // The accepted immutable revision is authoritative. A competing stale draft remains isolated for explicit recovery.
        }
      }
      setProposalOpen(false);
      setReviewNote("");
      setDraft([]);
      setDraftBaseline([]);
      setDraftBaseRevisionId(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["research-manuscript", projectId, selectedId] }),
        queryClient.invalidateQueries({ queryKey: ["research-manuscript-history", projectId, selectedId] }),
        queryClient.invalidateQueries({ queryKey: ["research-proposals", projectId, selectedId] }),
        queryClient.invalidateQueries({ queryKey: ["research-claims", projectId, selectedId] }),
        queryClient.invalidateQueries({ queryKey: ["research-draft", projectId, selectedId] })
      ]);
      initializedDraftRef.current = "";
      draftVersionRef.current = 0;
      lastSavedSignatureRef.current = "";
      setDraftManuscriptId(null);
      setDraftSaveStatus("idle");
      setNotice(`建议已接受并生成不可变版本 v${result.revision.revisionNo}。`);
    }
  });
  const rejectProposal = useMutation({
    mutationFn: () => api.researchProposals.reject.mutate({
      projectId,
      manuscriptId: manuscript.data!.id,
      proposalId: proposalDetail.data!.proposal.id,
      proposalVersion: proposalDetail.data!.proposal.version,
      decisionKey: newKey(),
      reviewNote: reviewNote.trim()
    }),
    onSuccess: async () => {
      setNotice("建议已拒绝并保留审阅记录；当前正文版本未改变。");
      setProposalOpen(false);
      setReviewNote("");
      await queryClient.invalidateQueries({ queryKey: ["research-proposals", projectId, selectedId] });
    }
  });
  const restoreProposal = useMutation({
    mutationFn: (targetRevisionId: number) => api.researchProposals.restoreAsProposal.mutate({
      projectId,
      manuscriptId: manuscript.data!.id,
      targetRevisionId,
      requestKey: newKey()
    }),
    onSuccess: async (result) => {
      setNotice("历史正文已复制成新的待审建议；当前版本尚未改变。");
      setSelectedProposalId(result.proposal.id);
      setProposalOpen(true);
      await queryClient.invalidateQueries({ queryKey: ["research-proposals", projectId, selectedId] });
    }
  });
  const createClaim = useMutation({
    mutationFn: () => api.researchClaims.create.mutate({
      projectId,
      manuscriptId: manuscript.data!.id,
      revisionId: manuscript.data!.currentRevision.id,
      sectionId: claimSectionId,
      claimText: claimText.trim()
    }),
    onSuccess: async () => {
      setClaimText("");
      await queryClient.invalidateQueries({ queryKey: ["research-claims", projectId, selectedId] });
    }
  });
  const attachEvidence = useMutation({
    mutationFn: () => {
      const snapshot = sourceDetails.data?.snapshots[0];
      if (!snapshot) throw new Error("所选来源还没有可用快照");
      return api.researchClaims.attachEvidence.mutate({
        projectId,
        claimId: evidenceClaimId,
        sourceSnapshotId: snapshot.id,
        evidenceKind: "metadata",
        supportType,
        locator: locator.trim()
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["research-claims", projectId, selectedId] });
    }
  });

  function submitManuscript(event: FormEvent) {
    event.preventDefault();
    if (canWrite && newTitle.trim()) createManuscript.mutate();
  }

  function requestManuscriptSelection(nextId: number) {
    if (nextId === selectedId) return;
    if (navigationBlocked) {
      setPendingManuscriptId(nextId);
      return;
    }
    setSelectedId(nextId);
  }

  function openPreview() {
    if (!dirty || !canWrite) return;
    if (draftBaseRevisionId !== currentRevisionId) {
      setDraftSaveStatus("stale");
      setNotice("该自动草稿基于旧版本，不能直接作为当前版本的建议提交。请先复制需要的内容并放弃旧草稿，再在当前版本上编辑。");
      return;
    }
    setNotice("");
    setProposalKey(newKey());
    setPreviewOpen(true);
  }

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-labelledby="manuscript-panel-title">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 id="manuscript-panel-title" className="text-xl font-semibold text-slate-900">论文文稿与版本</h2>
          <p className="mt-1 text-sm text-slate-500">编辑内容先预览差异，只有你确认后才生成新的不可变版本。</p>
        </div>
        {manuscripts.data?.items.length ? (
          <label className="grid gap-1 text-sm font-medium text-slate-700">当前文稿
            <select className="rounded-lg border border-slate-300 px-3 py-2" value={selectedId ?? ""} onChange={(event) => requestManuscriptSelection(Number(event.target.value))}>
              {manuscripts.data.items.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
          </label>
        ) : null}
      </div>

      {manuscripts.isLoading ? <div className="empty-state">正在恢复文稿版本…</div> : null}
      {manuscripts.error ? <div className="empty-state" role="alert">文稿读取失败：{manuscripts.error.message}</div> : null}
      {!manuscripts.isLoading && !manuscripts.error && manuscripts.data?.items.length === 0 ? (
        <div className="mt-5 rounded-xl border border-dashed border-slate-300 p-5">
          <p className="text-sm text-slate-600">尚未建立文稿，不会自动生成占位正文。</p>
          {canWrite ? <form className="mt-4 flex flex-wrap gap-3" onSubmit={submitManuscript}>
            <label className="min-w-64 flex-1 text-sm font-medium text-slate-700">文稿名称
              <input className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" value={newTitle} onChange={(event) => setNewTitle(event.target.value)} maxLength={255} required placeholder="例如：具身智能技术演进综述" />
            </label>
            <button className="btn primary self-end" type="submit" disabled={!newTitle.trim() || createManuscript.isPending}>{createManuscript.isPending ? "创建中…" : "创建第一份文稿"}</button>
          </form> : <p className="mt-3 text-sm text-amber-700">当前角色为只读，需 owner 或 editor 创建文稿。</p>}
          {createManuscript.error ? <p className="mt-3 text-sm text-red-700" role="alert">{createManuscript.error.message}。文稿名称仍保留在当前页面。</p> : null}
        </div>
      ) : null}

      {manuscript.data ? <div className="mt-6 grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]">
        <div className="min-w-0">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-semibold text-slate-900">{manuscript.data.title}</h3>
              <p className="text-xs text-slate-500">当前版本 v{manuscript.data.currentRevision.revisionNo} · {manuscript.data.currentRevision.contentHash.slice(0, 12)}…</p>
              <SavedManuscriptExport key={`${projectId}:${manuscript.data.id}:${manuscript.data.currentRevision.id}`}
                projectId={projectId} manuscriptId={manuscript.data.id}
                revisionId={manuscript.data.currentRevision.id} revisionNo={manuscript.data.currentRevision.revisionNo} />
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {canWrite && (dirty || draftVersionRef.current > 0) ? <button className="outline-btn" type="button" onClick={() => setDiscardOpen(true)}>放弃未提交草稿</button> : null}
              <button className="btn primary" type="button" disabled={!canWrite || !dirty || draftBaseRevisionId !== currentRevisionId || createProposal.isPending} onClick={openPreview}>预览并保存待审建议</button>
            </div>
          </div>
          {canWrite && (draftSaveStatus !== "idle" || hasUnpersistedChanges) ? <p className={`mb-3 rounded-lg p-3 text-sm ${draftSaveStatus === "conflict" || draftSaveStatus === "error" ? "bg-red-50 text-red-700" : draftSaveStatus === "stale" ? "bg-amber-50 text-amber-800" : "bg-sky-50 text-sky-700"}`} role={draftSaveStatus === "conflict" || draftSaveStatus === "error" ? "alert" : "status"} aria-label="自动保存状态">
            {draftSaveStatus === "conflict" || draftSaveStatus === "error" ? `自动保存未完成：${draftSaveError || "草稿发生版本冲突"}。编辑内容仍保留在当前页面。` : draftSaveStatus === "stale" ? "服务器已有新正文版本；旧基线草稿已隔离保留，不会自动覆盖或合并。" : draftSaveStatus === "saving" ? "正在自动保存到服务器…" : hasUnpersistedChanges ? "最新编辑尚未保存，正在等待自动保存…" : `草稿已自动保存到服务器 v${draftVersionRef.current}`}
          </p> : null}
          {!canWrite ? <p className="mb-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-800">{projectStatus !== "active" ? "项目已归档，文稿保持只读。" : "当前角色只能阅读，不能创建新版本。"}</p> : null}
          <div className="grid gap-4">
            {draft.map((section, index) => <article key={section.sectionKey} className="rounded-xl border border-slate-200 p-4">
              <div className="flex flex-wrap gap-2">
                <label className="min-w-48 flex-1 text-sm font-medium text-slate-700">章节标题
                  <input className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" value={section.heading} disabled={!canWrite} onChange={(event) => setDraft((items) => items.map((item, itemIndex) => itemIndex === index ? { ...item, heading: event.target.value } : item))} />
                </label>
                {canWrite && draft.length > 1 ? <button className="outline-btn self-end" type="button" onClick={() => setDraft((items) => items.filter((_, itemIndex) => itemIndex !== index))}>移除章节</button> : null}
              </div>
              <label className="mt-3 grid gap-1 text-sm font-medium text-slate-700">正文
                <textarea className="min-h-40 rounded-lg border border-slate-300 px-3 py-2 leading-7" value={section.content} disabled={!canWrite} maxLength={60000} onChange={(event) => setDraft((items) => items.map((item, itemIndex) => itemIndex === index ? { ...item, content: event.target.value } : item))} placeholder="输入这一节的正文；保存前会先显示差异摘要。" />
              </label>
            </article>)}
          </div>
          {canWrite ? <button className="outline-btn mt-3" type="button" onClick={() => setDraft((items) => [...items, { sectionKey: newKey(), heading: `新章节 ${items.length + 1}`, level: 1, content: "" }])}>添加章节</button> : null}
          {notice ? <p className="mt-3 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700" role="status">{notice}</p> : null}
          {createProposal.error ? <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">{createProposal.error.message}。本地草稿未丢失。</p> : null}
        </div>

        <aside className="grid content-start gap-5">
          <section className="rounded-xl bg-slate-50 p-4">
            <h3 className="font-semibold text-slate-900">版本历史</h3>
            <div className="mt-3 grid gap-2 text-sm">
              {history.data?.items.map((item) => <div key={item.id} className="rounded-lg bg-white p-3"><div className="flex items-center justify-between gap-2"><strong>v{item.revisionNo}</strong>{canWrite && item.id !== currentRevisionId ? <button className="border-0 bg-transparent text-xs text-sky-700" type="button" disabled={restoreProposal.isPending} onClick={() => restoreProposal.mutate(item.id)}>恢复为待审建议</button> : null}</div><p className="mt-1 text-xs text-slate-500">{item.changeSummary || "未填写修改说明"}</p><code className="mt-1 block text-[11px] text-slate-400">{item.contentHash.slice(0, 12)}…</code></div>)}
            </div>
          </section>
          <section className="rounded-xl border border-slate-200 p-4">
            <div className="flex items-center justify-between gap-2"><h3 className="font-semibold text-slate-900">待审建议</h3><span className="text-xs text-slate-500">{proposals.data?.items.length ?? 0} 条</span></div>
            <p className="mt-1 text-xs leading-5 text-slate-500">建议独立持久保存；接受后才会创建新版本。</p>
            <div className="mt-3 grid max-h-80 gap-2 overflow-y-auto text-sm">
              {proposals.data?.items.map((item) => <button key={item.id} type="button" className="rounded-lg border border-slate-200 bg-white p-3 text-left hover:border-sky-300" onClick={() => { setSelectedProposalId(item.id); setProposalOpen(true); setReviewNote(""); }}><span className="flex items-center justify-between gap-2"><strong className="truncate">{item.title}</strong><em className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] not-italic ${item.stale ? "bg-amber-50 text-amber-700" : item.status === "accepted" ? "bg-emerald-50 text-emerald-700" : item.status === "rejected" ? "bg-rose-50 text-rose-700" : "bg-sky-50 text-sky-700"}`}>{proposalStatusLabel(item.status, item.stale)}</em></span><small className="mt-1 block text-slate-400">基于 revision #{item.baseRevisionId} · {proposalKindLabel(item.proposalKind)}</small></button>)}
              {!proposals.isLoading && proposals.data?.items.length === 0 ? <p className="rounded-lg bg-slate-50 p-3 text-center text-xs text-slate-400">暂无待审记录</p> : null}
            </div>
          </section>
          <section className="rounded-xl border border-slate-200 p-4">
            <h3 className="font-semibold text-slate-900">建立事实主张</h3>
            <p className="mt-1 text-xs leading-5 text-slate-500">主张固定到当前版本和章节；后续编辑不会静默改变旧主张。</p>
            <label className="mt-3 grid gap-1 text-sm text-slate-700">所属章节
              <select className="rounded-lg border border-slate-300 px-3 py-2" value={claimSectionId} disabled={!canWrite} onChange={(event) => setClaimSectionId(Number(event.target.value))}>
                {manuscript.data.sections.map((section) => <option key={section.id} value={section.id}>{section.heading}</option>)}
              </select>
            </label>
            <label className="mt-3 grid gap-1 text-sm text-slate-700">主张内容
              <textarea className="min-h-24 rounded-lg border border-slate-300 px-3 py-2" value={claimText} disabled={!canWrite} onChange={(event) => setClaimText(event.target.value)} placeholder="例如：该方法在特定基准上降低了误差。" />
            </label>
            <button className="btn primary mt-3 w-full" type="button" disabled={!canWrite || !claimText.trim() || !claimSectionId || createClaim.isPending} onClick={() => createClaim.mutate()}>保存主张</button>
            {createClaim.error ? <p className="mt-3 text-sm text-red-700" role="alert">{createClaim.error.message}。主张内容仍保留在当前页面。</p> : null}
          </section>
        </aside>
      </div> : null}

      {manuscript.data ? <ResearchRevisionPanel
        projectId={projectId}
        manuscriptId={manuscript.data.id}
        manuscriptTitle={manuscript.data.title}
        revisionId={manuscript.data.currentRevision.id}
        revisionNo={manuscript.data.currentRevision.revisionNo}
        sections={manuscript.data.sections.map((section) => ({ id: section.id, heading: section.heading }))}
        evidence={(claims.data?.items ?? []).flatMap((claim) => claim.evidence.map((item) => ({
          id: item.id,
          sectionId: claim.sectionId,
          claimText: claim.claimText,
          sourceTitle: item.sourceTitle,
          locator: item.locator,
          available: item.evidenceKind !== "fulltext" || item.availability === "available"
        })))}
        canWrite={canWrite}
        onOpenProposal={(proposalId) => {
          setSelectedProposalId(proposalId);
          setProposalOpen(true);
          setReviewNote("");
          void queryClient.invalidateQueries({ queryKey: ["research-proposals", projectId, manuscript.data!.id] });
        }}
      /> : null}

      {manuscript.data ? <ResearchWordArtifactPanel
        projectId={projectId}
        manuscriptId={manuscript.data.id}
        manuscriptTitle={manuscript.data.title}
        revisionId={manuscript.data.currentRevision.id}
        revisionNo={manuscript.data.currentRevision.revisionNo}
        revisionContentHash={manuscript.data.currentRevision.contentHash}
        canWrite={canWrite}
        onOpenProposal={(proposalId) => {
          setSelectedProposalId(proposalId);
          setProposalOpen(true);
          setReviewNote("");
          void queryClient.invalidateQueries({ queryKey: ["research-proposals", projectId, manuscript.data!.id] });
        }}
      /> : null}

      {manuscript.data ? <section className="mt-6 border-t border-slate-200 pt-5" aria-labelledby="claim-evidence-title">
        <div className="flex flex-wrap items-baseline justify-between gap-3"><div><h3 id="claim-evidence-title" className="text-lg font-semibold text-slate-900">主张—证据检查</h3><p className="mt-1 text-sm text-slate-500">Crossref 只能作为元数据证据；已摄取文献可关联到服务器校验的页、节、chunk 和字符范围。</p></div><span className="text-sm text-slate-500">{claims.data?.items.length ?? 0} 条主张</span></div>
        {!claims.isLoading && claims.data?.items.length === 0 ? <div className="empty-state">尚未建立论证映射。</div> : null}
        <div className="mt-4 grid gap-3 lg:grid-cols-2">
          {claims.data?.items.map((claim) => <article key={claim.id} className="rounded-xl border border-slate-200 p-4">
            <div className="flex items-start justify-between gap-3"><p className="font-medium text-slate-900">{claim.claimText}</p><span className={`shrink-0 rounded-full px-2 py-1 text-xs ${claim.status === "supported" ? "bg-emerald-50 text-emerald-700" : claim.status === "contested" ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-700"}`}>{statusLabel(claim.status)}</span></div>
            <p className="mt-2 text-xs text-slate-500">固定到 revision #{claim.revisionId} / section #{claim.sectionId}</p>
            <div className="mt-3 grid gap-2">{claim.evidence.map((item) => <div key={item.id} className="rounded-lg bg-slate-50 p-3 text-sm"><div className="flex flex-wrap gap-2"><span className="rounded bg-blue-50 px-2 py-0.5 text-xs text-blue-700">{item.evidenceKind === "metadata" ? "元数据证据" : item.evidenceKind === "fulltext" ? "全文证据" : item.evidenceKind}</span><span className="rounded bg-white px-2 py-0.5 text-xs text-slate-600">{supportLabel(item.supportType)}</span>{item.evidenceKind === "fulltext" ? <span className={`rounded px-2 py-0.5 text-xs ${item.availability === "available" ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>{item.availability === "available" ? "原文可回看" : "来源已不可用"}</span> : null}</div><p className="mt-2 font-medium">{item.sourceTitle}</p><p className="mt-1 text-xs text-slate-500">定位：{item.locator}</p>{item.evidenceKind === "fulltext" ? <button className="mt-2 border-0 bg-transparent p-0 text-sm text-sky-700 hover:underline" type="button" onClick={() => setViewEvidenceId(item.id)}>查看证据区域</button> : null}</div>)}</div>
          </article>)}
        </div>
        {claims.data?.items.length ? <div className="mt-5 rounded-xl bg-slate-50 p-4">
          <h4 className="font-semibold text-slate-900">关联来源快照</h4>
          {sources.length === 0 ? <p className="mt-2 text-sm text-amber-700">尚无来源，请先导入 DOI。</p> : <div className="mt-3 grid gap-3 md:grid-cols-4">
            <label className="grid gap-1 text-sm text-slate-700">主张<select className="rounded-lg border border-slate-300 px-3 py-2" value={evidenceClaimId} disabled={!canWrite} onChange={(event) => setEvidenceClaimId(Number(event.target.value))}>{claims.data.items.map((claim) => <option key={claim.id} value={claim.id}>{claim.claimText.slice(0, 24)}</option>)}</select></label>
            <label className="grid gap-1 text-sm text-slate-700">来源<select className="rounded-lg border border-slate-300 px-3 py-2" value={evidenceSourceId} disabled={!canWrite} onChange={(event) => setEvidenceSourceId(Number(event.target.value))}>{sources.map((source) => <option key={source.id} value={source.id}>{source.title.slice(0, 28)}</option>)}</select></label>
            <label className="grid gap-1 text-sm text-slate-700">关系<select className="rounded-lg border border-slate-300 px-3 py-2" value={supportType} disabled={!canWrite} onChange={(event) => setSupportType(event.target.value as typeof supportType)}><option value="context">背景</option><option value="supports">支持</option><option value="contradicts">反驳</option></select></label>
            <label className="grid gap-1 text-sm text-slate-700">证据定位<input className="rounded-lg border border-slate-300 px-3 py-2" value={locator} disabled={!canWrite} onChange={(event) => setLocator(event.target.value)} /></label>
          </div>}
          {sources.length ? <button className="btn primary mt-3" type="button" disabled={!canWrite || !evidenceClaimId || !evidenceSourceId || !locator.trim() || attachEvidence.isPending || sourceDetails.isLoading} onClick={() => attachEvidence.mutate()}>关联元数据快照</button> : null}
          {attachEvidence.error ? <p className="mt-3 text-sm text-red-600" role="alert">{attachEvidence.error.message}</p> : null}
        </div> : null}
        {claims.data?.items.length ? <ResearchEvidencePicker
          projectId={projectId}
          canWrite={canWrite}
          claims={claims.data.items.map((claim) => ({ id: claim.id, claimText: claim.claimText }))}
          onAttached={() => queryClient.invalidateQueries({ queryKey: ["research-claims", projectId, selectedId] })}
        /> : null}
      </section> : null}

      {viewEvidenceId !== null ? <ResearchEvidenceViewer projectId={projectId} evidenceId={viewEvidenceId} onClose={() => setViewEvidenceId(null)} /> : null}

      {previewOpen && manuscript.data ? <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/40 p-4" role="dialog" aria-modal="true" aria-labelledby="revision-preview-title">
        <div className="max-h-[92vh] w-full max-w-6xl overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl">
          <h3 id="revision-preview-title" className="text-xl font-semibold text-slate-900">保存为待审建议</h3>
          <p className="mt-2 text-sm leading-6 text-slate-600">当前 v{manuscript.data.currentRevision.revisionNo} 保持不变。这里逐段对照本地编辑；保存后可在任何设备继续接受或拒绝。</p>
          <dl className="mt-4 grid grid-cols-2 gap-3 rounded-xl bg-slate-50 p-4 text-sm"><div><dt className="text-slate-500">章节变化</dt><dd className="font-semibold">{baseline.length} → {draft.length}</dd></div><div><dt className="text-slate-500">正文字符</dt><dd className="font-semibold">{oldChars} → {newChars}（{newChars - oldChars >= 0 ? "+" : ""}{newChars - oldChars}）</dd></div></dl>
          <div className="mt-4 grid gap-4">
            {draft.map((section) => {
              const before = baseline.find((item) => item.sectionKey === section.sectionKey);
              const rows = paragraphRows(before?.content, section.content).filter((row) => row.changed);
              if (before?.heading === section.heading && rows.length === 0) return null;
              return <section key={section.sectionKey} className="rounded-xl border border-slate-200 p-4"><h4 className="mt-0 text-slate-800">{before?.heading || "新增章节"} → {section.heading}</h4><div className="mt-3 grid gap-2 md:grid-cols-2"><strong className="text-xs text-rose-700">原段落</strong><strong className="text-xs text-emerald-700">建议段落</strong>{rows.map((row, index) => <div className="contents" key={index}><del className="whitespace-pre-wrap rounded-lg bg-rose-50 p-3 text-sm leading-6 text-rose-900 no-underline">{row.before || "（无）"}</del><ins className="whitespace-pre-wrap rounded-lg bg-emerald-50 p-3 text-sm leading-6 text-emerald-900 no-underline">{row.after || "（删除）"}</ins></div>)}</div></section>;
            })}
          </div>
          <label className="mt-4 grid gap-1 text-sm font-medium text-slate-700">建议标题/修改说明（可选）<input className="rounded-lg border border-slate-300 px-3 py-2" value={changeSummary} onChange={(event) => setChangeSummary(event.target.value)} maxLength={500} placeholder="例如：补充方法与局限章节" /></label>
          <div className="mt-5 flex justify-end gap-3"><button className="outline-btn" type="button" onClick={() => setPreviewOpen(false)} disabled={createProposal.isPending}>继续编辑</button><button className="btn primary" type="button" onClick={() => createProposal.mutate()} disabled={createProposal.isPending}>{createProposal.isPending ? "保存中…" : "保存为待审建议"}</button></div>
        </div>
      </div> : null}

      {discardOpen ? <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/40 p-4" role="dialog" aria-modal="true" aria-labelledby="discard-draft-title">
        <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl">
          <h3 id="discard-draft-title" className="text-xl font-semibold text-slate-900">放弃未提交草稿？</h3>
          <p className="mt-3 text-sm leading-6 text-slate-600">服务器自动草稿和当前页面编辑都会被清除，编辑区恢复到当前确认版本。已保存的待审建议和不可变版本不会受影响。</p>
          {discardDraft.error ? <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">{discardDraft.error.message}</p> : null}
          <div className="mt-5 flex justify-end gap-3"><button className="outline-btn" type="button" disabled={discardDraft.isPending} onClick={() => setDiscardOpen(false)}>继续编辑</button><button className="btn primary" type="button" disabled={discardDraft.isPending} onClick={() => discardDraft.mutate()}>{discardDraft.isPending ? "正在放弃…" : "确认放弃并恢复"}</button></div>
        </div>
      </div> : null}

      {proposalOpen && selectedProposalId ? <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/40 p-4" role="dialog" aria-modal="true" aria-labelledby="proposal-review-title">
        <div className="max-h-[92vh] w-full max-w-6xl overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl">
          <div className="flex items-start justify-between gap-4"><div><h3 id="proposal-review-title" className="m-0 text-xl font-semibold text-slate-900">审阅持久建议</h3>{proposalDetail.data ? <p className="mt-2 text-sm text-slate-500">{proposalDetail.data.proposal.title} · {proposalStatusLabel(proposalDetail.data.proposal.status, proposalDetail.data.stale)}</p> : null}</div><button className="outline-btn" type="button" onClick={() => setProposalOpen(false)}>关闭</button></div>
          {proposalDetail.isLoading ? <div className="empty-state">正在读取不可变建议快照…</div> : null}
          {proposalDetail.error ? <p className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">{proposalDetail.error.message}</p> : null}
          {proposalDetail.data ? <>
            <dl className="mt-4 grid gap-3 rounded-xl bg-slate-50 p-4 text-sm sm:grid-cols-4"><div><dt className="text-slate-500">变化章节</dt><dd className="font-semibold">{proposalDetail.data.diff.summary.changedSections}</dd></div><div><dt className="text-slate-500">新增/删除</dt><dd className="font-semibold">+{proposalDetail.data.diff.summary.added} / -{proposalDetail.data.diff.summary.removed}</dd></div><div><dt className="text-slate-500">正文字符</dt><dd className="font-semibold">{proposalDetail.data.diff.summary.oldChars} → {proposalDetail.data.diff.summary.newChars}</dd></div><div><dt className="text-slate-500">固定基线</dt><dd className="font-semibold">revision #{proposalDetail.data.proposal.baseRevisionId}</dd></div></dl>
            <div className="mt-4 grid gap-4">{proposalDetail.data.diff.sections.filter((section) => section.kind !== "unchanged").map((section) => <section key={section.sectionKey} className="rounded-xl border border-slate-200 p-4"><h4 className="m-0 text-slate-800">{section.before?.heading || "新增章节"} → {section.after?.heading || "删除章节"} <small className="ml-2 font-normal text-slate-400">{section.kind}</small></h4><div className="mt-3 grid gap-2 md:grid-cols-2"><strong className="text-xs text-rose-700">基线段落</strong><strong className="text-xs text-emerald-700">建议段落</strong>{paragraphRows(section.before?.content, section.after?.content).filter((row) => row.changed).map((row, index) => <div className="contents" key={index}><del className="whitespace-pre-wrap rounded-lg bg-rose-50 p-3 text-sm leading-6 text-rose-900 no-underline">{row.before || "（无）"}</del><ins className="whitespace-pre-wrap rounded-lg bg-emerald-50 p-3 text-sm leading-6 text-emerald-900 no-underline">{row.after || "（删除）"}</ins></div>)}</div></section>)}</div>
            {proposalDetail.data.stale ? <p className="mt-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-800">该建议的基线已过期，因此不能覆盖当前正文；内容仍完整保留，可据此重新编辑。</p> : null}
            {canWrite && proposalDetail.data.proposal.status === "pending" && !proposalDetail.data.stale ? <div className="mt-5 rounded-xl border border-slate-200 p-4"><label className="grid gap-1 text-sm font-medium text-slate-700">审阅说明（拒绝时必填）<textarea className="min-h-20 rounded-lg border border-slate-300 px-3 py-2" maxLength={500} value={reviewNote} onChange={(event) => setReviewNote(event.target.value)} /></label><div className="mt-3 flex flex-wrap justify-end gap-3"><button className="outline-btn" type="button" disabled={!reviewNote.trim() || rejectProposal.isPending || acceptProposal.isPending} onClick={() => rejectProposal.mutate()}>拒绝并保留记录</button><button className="btn primary" type="button" disabled={acceptProposal.isPending || rejectProposal.isPending} onClick={() => acceptProposal.mutate()}>{acceptProposal.isPending ? "接受中…" : "接受并创建新版本"}</button></div></div> : null}
            {acceptProposal.error || rejectProposal.error ? <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">{acceptProposal.error?.message || rejectProposal.error?.message}</p> : null}
          </> : null}
        </div>
      </div> : null}
      <ConfirmDialog
        open={navigationBlocker.state === "blocked"}
        title="最新编辑尚未保存"
        description="自动保存尚未完成。现在离开会丢失当前页面中仍未写入服务器的编辑。"
        confirmText="仍然离开"
        cancelText="留在这里等待保存"
        onConfirm={() => navigationBlocker.proceed?.()}
        onCancel={() => navigationBlocker.reset?.()}
      />
      <ConfirmDialog
        open={pendingManuscriptId != null}
        title="切换文稿会放弃未保存编辑"
        description="当前编辑尚未完成自动保存。继续切换只会放弃当前页面中的未保存内容，不会修改已经确认的正文版本。"
        confirmText="切换并放弃本地编辑"
        cancelText="留在当前文稿"
        onConfirm={() => {
          const nextId = pendingManuscriptId;
          setPendingManuscriptId(null);
          if (nextId != null) setSelectedId(nextId);
        }}
        onCancel={() => setPendingManuscriptId(null)}
      />
    </section>
  );
}
