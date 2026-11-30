import { FormEvent, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { subjects } from "@/lib/constants";
import { AdminPagination } from "@/components/common/AdminPagination";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { FRONTIER_PUBLISHED_AT_MAX, FRONTIER_PUBLISHED_AT_MIN, frontierPublishedAtInput, parseFrontierPublishedAt } from "@/lib/frontierPublishedAt";

const types = [
  ["conference", "学术会议"], ["report", "研究报告"], ["news", "行业新闻"],
  ["standard", "行业标准"], ["trend", "前沿趋势"]
] as const;
type FrontierKind = (typeof types)[number][0];
const splitLines = (value: string) => value.split("\n").map((line) => line.trim()).filter(Boolean);

export function AdminFrontier() {
  const { toast, toastNode } = useToast();
  const client = useQueryClient();
  const PAGE_SIZE = 30;
  const [page, setPage] = useState(1);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editingStatus, setEditingStatus] = useState<"draft" | "pending" | "published" | "rejected" | "archived">("published");
  const [editingVerified, setEditingVerified] = useState(true);
  const [originalNewsType, setOriginalNewsType] = useState<FrontierKind>("trend");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [body, setBody] = useState("");
  const [subject, setSubject] = useState<(typeof subjects)[number]>("交叉学科");
  const [newsType, setNewsType] = useState<FrontierKind>("trend");
  const [sourceName, setSourceName] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [publishedAt, setPublishedAt] = useState("");
  const [publishedAtError, setPublishedAtError] = useState("");
  const publishedAtRef = useRef<HTMLInputElement>(null);
  const [author, setAuthor] = useState("");
  const [highlights, setHighlights] = useState("");
  const [officialDocumentUrl, setOfficialDocumentUrl] = useState("");
  const [documentNumber, setDocumentNumber] = useState("");
  const [versionLabel, setVersionLabel] = useState("");
  const [issuingBody, setIssuingBody] = useState("");
  const [effectiveAt, setEffectiveAt] = useState("");
  const [methodology, setMethodology] = useState("");
  const [dataSources, setDataSources] = useState("");
  const [relatedEventTitle, setRelatedEventTitle] = useState("");
  const [relatedEventUrl, setRelatedEventUrl] = useState("");
  const [evidenceSources, setEvidenceSources] = useState("");
  const [rightsNote, setRightsNote] = useState("仅展示元数据与官方入口，正文权利以来源机构说明为准");
  const [correctionNotice, setCorrectionNotice] = useState("");

  const query = useQuery({
    queryKey: ["admin-frontier", page],
    queryFn: () => api.frontier.adminList.query({ page, pageSize: PAGE_SIZE }),
    refetchInterval: 30_000,
    enabled: canUseApi(), retry: 1
  });
  const rows = query.data?.items ?? [];
  const fullPayload = () => ({
      title, summary, body, subject, newsType, sourceName, sourceUrl,
      author: author || null, highlights: splitLines(highlights).length ? splitLines(highlights) : null,
      officialDocumentUrl: officialDocumentUrl || null,
      documentNumber: documentNumber || null, versionLabel: versionLabel || null,
      issuingBody: issuingBody || null,
      effectiveAt: effectiveAt ? new Date(effectiveAt) : null,
      methodology: methodology || null, dataSources: splitLines(dataSources).length ? splitLines(dataSources) : null,
      relatedEventTitle: relatedEventTitle || null, relatedEventUrl: relatedEventUrl || null,
      evidenceSources: splitLines(evidenceSources).length ? splitLines(evidenceSources) : null,
      rightsNote, correctionNotice: correctionNotice || null,
      hot: false, status: editingStatus
  });
  const repairPayload = () => ({
    title, summary, subject, newsType, status: editingStatus, hot: false,
    ...(body.trim() ? { body } : {}),
    ...(sourceName.trim() ? { sourceName } : {}),
    ...(sourceUrl.trim() ? { sourceUrl } : {}),
    ...(author.trim() ? { author } : {}),
    ...(splitLines(highlights).length ? { highlights: splitLines(highlights) } : {}),
    ...(officialDocumentUrl.trim() ? { officialDocumentUrl } : {}),
    ...(documentNumber.trim() ? { documentNumber } : {}),
    ...(versionLabel.trim() ? { versionLabel } : {}),
    ...(issuingBody.trim() ? { issuingBody } : {}),
    ...(effectiveAt ? { effectiveAt: new Date(effectiveAt) } : {}),
    ...(methodology.trim() ? { methodology } : {}),
    ...(splitLines(dataSources).length ? { dataSources: splitLines(dataSources) } : {}),
    ...(relatedEventTitle.trim() ? { relatedEventTitle } : {}),
    ...(relatedEventUrl.trim() ? { relatedEventUrl } : {}),
    ...(splitLines(evidenceSources).length ? { evidenceSources: splitLines(evidenceSources) } : {}),
    ...(rightsNote.trim() ? { rightsNote } : {}),
    ...(correctionNotice.trim() ? { correctionNotice } : {})
  });
  const createPayload = () => ({
    title, summary, body, subject, newsType, sourceName, sourceUrl,
    author: author || undefined, highlights: splitLines(highlights),
    officialDocumentUrl: officialDocumentUrl || undefined,
    documentNumber: documentNumber || undefined, versionLabel: versionLabel || undefined,
    issuingBody: issuingBody || undefined,
    effectiveAt: effectiveAt ? new Date(effectiveAt) : undefined,
    methodology: methodology || undefined,
    dataSources: splitLines(dataSources).length ? splitLines(dataSources) : undefined,
    relatedEventTitle: relatedEventTitle || undefined, relatedEventUrl: relatedEventUrl || undefined,
    evidenceSources: splitLines(evidenceSources).length ? splitLines(evidenceSources) : undefined,
    rightsNote, correctionNotice: correctionNotice || undefined,
    hot: false, status: editingStatus
  });
  const resetForm = () => {
    setEditingId(null); setEditingStatus("published"); setEditingVerified(true); setOriginalNewsType("trend"); setTitle(""); setSummary(""); setBody("");
    setSubject("交叉学科"); setNewsType("trend"); setSourceName(""); setSourceUrl(""); setAuthor("");
    setPublishedAt(frontierPublishedAtInput(new Date())); setPublishedAtError("");
    setHighlights(""); setOfficialDocumentUrl(""); setDocumentNumber(""); setVersionLabel("");
    setIssuingBody(""); setEffectiveAt(""); setMethodology(""); setDataSources("");
    setRelatedEventTitle(""); setRelatedEventUrl(""); setEvidenceSources("");
    setRightsNote("仅展示元数据与官方入口，正文权利以来源机构说明为准"); setCorrectionNotice("");
  };
  const closeForm = () => { setShowForm(false); resetForm(); };
  const openCreate = () => { resetForm(); setShowForm(true); };
  const openEdit = (row: (typeof rows)[number]) => {
    setEditingId(Number(row.id)); setEditingStatus(row.status);
    setEditingVerified(row.metadataVerifiedAt != null); setOriginalNewsType(row.newsType as FrontierKind);
    setTitle(row.title); setSummary(row.summary); setBody(row.body ?? ""); setSubject(row.subject as (typeof subjects)[number]);
    setNewsType(row.newsType as FrontierKind); setSourceName(row.sourceName ?? ""); setSourceUrl(row.sourceUrl ?? "");
    setPublishedAt(frontierPublishedAtInput(row.publishedAt)); setPublishedAtError("");
    setAuthor(row.author ?? ""); setHighlights((row.highlights ?? []).join("\n"));
    setOfficialDocumentUrl(row.officialDocumentUrl ?? ""); setDocumentNumber(row.documentNumber ?? "");
    setVersionLabel(row.versionLabel ?? ""); setIssuingBody(row.issuingBody ?? "");
    setEffectiveAt(row.effectiveAt ? new Date(row.effectiveAt).toISOString().slice(0, 10) : "");
    setMethodology(row.methodology ?? ""); setDataSources((row.dataSources ?? []).join("\n"));
    setRelatedEventTitle(row.relatedEventTitle ?? ""); setRelatedEventUrl(row.relatedEventUrl ?? "");
    setEvidenceSources((row.evidenceSources ?? []).join("\n")); setRightsNote(row.rightsNote ?? "");
    setCorrectionNotice(row.correctionNotice ?? ""); setShowForm(true);
  };
  const save = useMutation({
    mutationFn: (date: Date) => editingId === null
      ? api.frontier.create.mutate({ ...createPayload(), publishedAt: date })
      : api.frontier.update.mutate({ id: editingId, ...(editingVerified || newsType !== originalNewsType ? fullPayload() : repairPayload()), publishedAt: date }),
    onSuccess: async () => {
      setPage(1);
      await client.invalidateQueries({ queryKey: ["admin-frontier"] });
      await client.invalidateQueries({ queryKey: ["frontier"] });
      await client.invalidateQueries({ queryKey: ["frontier-detail"] });
      const message = editingId === null ? "前沿动态已保存，并同步到前台。" : "前沿动态修改已保存。";
      closeForm(); toast(message);
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败，请检查必填信息。")
  });
  const restore = useMutation({
    mutationFn: (id: number) => api.frontier.update.mutate({ id, status: "published" }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["admin-frontier"] });
      await client.invalidateQueries({ queryKey: ["frontier"] });
      toast("动态已恢复发布。若来源已变化，请及时编辑并重新核验。");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "恢复失败，请先补全来源与权利信息。")
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.frontier.remove.mutate({ id }),
    onSuccess: async () => {
      if (rows.length === 1 && page > 1) setPage((value) => value - 1);
      await client.invalidateQueries({ queryKey: ["admin-frontier"] });
      await client.invalidateQueries({ queryKey: ["frontier"] });
      toast("动态已归档并从前台隐藏。");
    },
    onError: () => toast("归档失败。")
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    if (save.isPending) return;
    const date = parseFrontierPublishedAt(publishedAt);
    if (!date) {
      setPublishedAtError(publishedAt ? "请输入有效的发布时间（北京时间）。" : "请填写发布时间（北京时间）。");
      publishedAtRef.current?.focus();
      return;
    }
    setPublishedAtError("");
    save.mutate(date);
  }
  const needsAuthor = newsType === "report" || newsType === "news" || newsType === "trend";
  const needsDocument = newsType === "report" || newsType === "standard";
  const needsMethod = newsType === "report" || newsType === "trend";
  const requiresComplete = editingId === null || editingVerified || newsType !== originalNewsType;

  return <section>
    <div className="admin-top"><div><span>ADMIN MODULE</span><h1>前沿动态管理</h1><p>维护会议报道、研究报告、行业新闻、标准与趋势分析；不在这里管理活动报名。</p></div><button className="btn primary" onClick={openCreate}>+ 发布动态</button></div>
    {toastNode}
    <ResponsiveFormDialog open={showForm} title={editingId === null ? "发布前沿动态" : "编辑前沿动态"} onClose={closeForm} onSubmit={submit} size="wide" actions={<><button type="button" className="btn ghost" onClick={closeForm}>取消</button><button className="btn primary" disabled={save.isPending}>{save.isPending ? "保存中…" : editingId === null ? "保存并发布" : requiresComplete ? "保存修改" : "保存修复进度"}</button></>}>
        <div className="admin-form-preview">
          <div className="form-grid">
            <label>动态标题<input required value={title} onChange={(event) => setTitle(event.target.value)} /></label>
            <label>学科<select value={subject} onChange={(event) => setSubject(event.target.value as (typeof subjects)[number])}>{subjects.map((item) => <option key={item}>{item}</option>)}</select></label>
            <label>类型<select value={newsType} onChange={(event) => setNewsType(event.target.value as FrontierKind)}>{types.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label><span id="frontier-published-at-label">发布时间（北京时间）</span><input ref={publishedAtRef} required type="datetime-local" step={1} style={{ minHeight: 44, paddingInline: 6 }}
              min={FRONTIER_PUBLISHED_AT_MIN} max={FRONTIER_PUBLISHED_AT_MAX} value={publishedAt}
              aria-labelledby="frontier-published-at-label" aria-describedby={`frontier-published-at-zone${publishedAtError ? " frontier-published-at-error" : ""}`} aria-invalid={Boolean(publishedAtError)}
              onChange={(event) => { setPublishedAt(event.target.value); setPublishedAtError(""); }}
              onInvalid={(event) => {
                event.preventDefault();
                setPublishedAtError(event.currentTarget.validity.valueMissing && !event.currentTarget.validity.badInput ? "请填写发布时间（北京时间）。" : "请输入有效的发布时间（北京时间）。");
                event.currentTarget.focus();
              }} />
              <small id="frontier-published-at-zone">Asia/Shanghai · UTC+08:00</small>
              {publishedAtError ? <small id="frontier-published-at-error" role="alert">{publishedAtError}</small> : null}
            </label>
            <label>来源机构<input required={requiresComplete} value={sourceName} onChange={(event) => setSourceName(event.target.value)} /></label>
            <label>官方来源（HTTPS）<input required={requiresComplete} type="url" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} /></label>
            <label>作者/编辑<input required={requiresComplete && needsAuthor} value={author} onChange={(event) => setAuthor(event.target.value)} /></label>
            {needsDocument ? <label>报告号/标准号<input required={requiresComplete} value={documentNumber} onChange={(event) => setDocumentNumber(event.target.value)} /></label> : null}
            {needsDocument ? <label>官方文件入口<input required={requiresComplete} type="url" value={officialDocumentUrl} onChange={(event) => setOfficialDocumentUrl(event.target.value)} /></label> : null}
            {newsType === "standard" ? <label>标准发布机构<input required={requiresComplete} value={issuingBody} onChange={(event) => setIssuingBody(event.target.value)} /></label> : null}
            {newsType === "standard" ? <label>实施日期<input required={requiresComplete} type="date" value={effectiveAt} onChange={(event) => setEffectiveAt(event.target.value)} /></label> : null}
            {newsType === "conference" ? <label>关联会议名称<input required={requiresComplete} value={relatedEventTitle} onChange={(event) => setRelatedEventTitle(event.target.value)} /></label> : null}
            {newsType === "conference" ? <label>会议官方入口<input required={requiresComplete} type="url" value={relatedEventUrl} onChange={(event) => setRelatedEventUrl(event.target.value)} /></label> : null}
            <label>版本标识<input value={versionLabel} onChange={(event) => setVersionLabel(event.target.value)} /></label>
            <label className="form-span-2">内容摘要<textarea required rows={3} value={summary} onChange={(event) => setSummary(event.target.value)} /></label>
            <label className="form-span-2">正文/材料说明<textarea required={requiresComplete} rows={7} value={body} onChange={(event) => setBody(event.target.value)} /></label>
            <label className="form-span-2">重点观察（每行一条）<textarea required={requiresComplete} rows={4} value={highlights} onChange={(event) => setHighlights(event.target.value)} /></label>
            {needsMethod ? <label className="form-span-2">方法与数据基础<textarea required={requiresComplete} rows={3} value={methodology} onChange={(event) => setMethodology(event.target.value)} /></label> : null}
            {newsType === "report" ? <label className="form-span-2">数据来源（每行一条）<textarea value={dataSources} onChange={(event) => setDataSources(event.target.value)} /></label> : null}
            {newsType === "trend" ? <label className="form-span-2">证据来源（至少两条，每行一条）<textarea required={requiresComplete} rows={3} value={evidenceSources} onChange={(event) => setEvidenceSources(event.target.value)} /></label> : null}
            <label className="form-span-2">权利说明<input required={requiresComplete} value={rightsNote} onChange={(event) => setRightsNote(event.target.value)} /></label>
            <label className="form-span-2">修订/勘误说明<textarea value={correctionNotice} onChange={(event) => setCorrectionNotice(event.target.value)} /></label>
          </div>
        </div>
    </ResponsiveFormDialog>
    <section className="admin-table"><div className="panel-head"><h3>动态列表</h3><span>共 {query.data?.total ?? 0} 条{query.data ? " · 实时数据" : ""}</span></div>
      {query.isLoading ? <div className="empty-state">正在读取前沿动态…</div> : null}
      {query.isError ? <div className="empty-state">前沿动态加载失败，请检查服务连接。<button type="button" className="outline-btn" onClick={() => query.refetch()}>重试</button></div> : null}
      {!query.isLoading && !query.isError && rows.length === 0 ? <div className="empty-state">暂无前沿动态，点击「+ 发布动态」创建第一条。</div> : null}
      {rows.length ? <table><thead><tr><th>动态标题</th><th>学科</th><th>类型</th><th>状态</th><th>操作</th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}><td>{row.title}</td><td>{row.subject}</td><td>{types.find(([value]) => value === row.newsType)?.[1] ?? row.newsType}</td><td>{row.status}</td><td className="admin-ops"><button onClick={() => openEdit(row)}>编辑</button>{row.status === "archived" ? <button disabled={restore.isPending} onClick={() => restore.mutate(Number(row.id))}>恢复</button> : <button disabled={remove.isPending} onClick={() => remove.mutate(Number(row.id))}>归档</button>}</td></tr>)}</tbody></table> : null}
      {!query.isError ? <AdminPagination page={page} pageSize={PAGE_SIZE} total={query.data?.total ?? 0} onChange={setPage} /> : null}
    </section>
  </section>;
}
