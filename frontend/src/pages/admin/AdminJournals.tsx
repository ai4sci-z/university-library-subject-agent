import { FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { subjects } from "@/lib/constants";
import { AdminPagination } from "@/components/common/AdminPagination";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";

type AccessMode = "open_access" | "hybrid" | "subscription" | "unknown";
type IssueEntry = { title: string; authors?: string; landingUrl: string; access: "open" | "restricted" | "unknown" };
type JournalRow = NonNullable<ReturnType<typeof useJournalRows>[number]>;
const statusLabels: Record<string, string> = { draft: "草稿", pending: "待审核", published: "已发布", rejected: "已驳回", archived: "已撤回" };

const EMPTY = {
  name: "", englishName: "", issn: "", eissn: "", subject: "理学", publisher: "", publicationPeriod: "", language: "英文",
  description: "", journalScope: "", url: "", submissionUrl: "", authorGuidelinesUrl: "", indexingInfo: "", openAccessPolicy: "",
  journalAccessMode: "unknown" as AccessMode, licenseName: "", licenseUrl: "", accessNote: "", latestIssueLabel: "",
  latestIssuePublishedAt: "", latestIssueUrl: "", latestIssueContents: "", metadataSourceName: "", metadataSourceUrl: "", rightsNote: "",
  isCore: true
};

function issueLines(value: unknown) {
  if (!Array.isArray(value)) return "";
  return value.map((entry) => {
    const item = entry as IssueEntry;
    return [item.title, item.authors ?? "", item.landingUrl, item.access].join(" | ");
  }).join("\n");
}

function parseIssueLines(value: string): IssueEntry[] {
  return value.split("\n").map((line) => line.trim()).filter(Boolean).map((line, index) => {
    const [title, authors, landingUrl, access] = line.split("|").map((item) => item.trim());
    if (!title || !landingUrl || !["open", "restricted", "unknown"].includes(access)) throw new Error(`最新期次目录第 ${index + 1} 行格式不正确`);
    return { title, authors: authors || undefined, landingUrl, access: access as IssueEntry["access"] };
  });
}

function useJournalRows(items: unknown[] | undefined) {
  return (items ?? []).map((value) => value as Record<string, unknown>);
}

export function AdminJournals() {
  const { toast, toastNode } = useToast();
  const queryClient = useQueryClient();
  const PAGE_SIZE = 30;
  const [page, setPage] = useState(1);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [pendingArchive, setPendingArchive] = useState<{ id: number; name: string } | null>(null);
  const [form, setForm] = useState(EMPTY);
  const query = useQuery({
    queryKey: ["admin-journals", page],
    queryFn: () => api.databases.adminList.query({ type: "journal", page, pageSize: PAGE_SIZE }),
    refetchInterval: 30_000,
    enabled: canUseApi(), retry: 1
  });
  const rows = useJournalRows(query.data?.items);
  function setField<K extends keyof typeof form>(field: K, value: (typeof form)[K]) { setForm((current) => ({ ...current, [field]: value })); }
  async function invalidateAll(id?: number) {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["admin-journals"] }), queryClient.invalidateQueries({ queryKey: ["admin-overview"] }),
      queryClient.invalidateQueries({ queryKey: ["journals"] }), id ? queryClient.invalidateQueries({ queryKey: ["journal-detail", String(id)] }) : Promise.resolve()
    ]);
  }
  function closeForm() { setForm(EMPTY); setEditingId(null); setShowForm(false); }
  function payload() {
    return {
      name: form.name, englishName: form.englishName, issn: form.issn, eissn: form.eissn || undefined, subject: form.subject,
      publisher: form.publisher, publicationPeriod: form.publicationPeriod, language: form.language, description: form.description,
      journalScope: form.journalScope, url: form.url, submissionUrl: form.submissionUrl, authorGuidelinesUrl: form.authorGuidelinesUrl,
      indexingInfo: form.indexingInfo, openAccessPolicy: form.openAccessPolicy, journalAccessMode: form.journalAccessMode,
      licenseName: form.licenseName || null, licenseUrl: form.licenseUrl || null, accessNote: form.accessNote,
      latestIssueLabel: form.latestIssueLabel, latestIssuePublishedAt: new Date(`${form.latestIssuePublishedAt}T00:00:00`),
      latestIssueUrl: form.latestIssueUrl, latestIssueContents: form.latestIssueContents.trim() ? parseIssueLines(form.latestIssueContents) : null,
      metadataSourceName: form.metadataSourceName, metadataSourceUrl: form.metadataSourceUrl, rightsNote: form.rightsNote,
      databaseType: "journal" as const, accessType: form.journalAccessMode === "open_access" ? "public" as const : "subscription" as const,
      isCore: form.isCore
    };
  }
  const create = useMutation({
    mutationFn: () => api.databases.create.mutate(payload()),
    onSuccess: async () => { await invalidateAll(); closeForm(); toast("期刊已保存并发布。"); },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败。")
  });
  const update = useMutation({
    mutationFn: ({ id, status }: { id: number; status?: "published" }) => api.databases.update.mutate({ id, ...payload(), ...(status ? { status } : {}) }),
    onSuccess: async (_, variables) => { await invalidateAll(variables.id); closeForm(); toast(variables.status ? "期刊已恢复发布。" : "期刊已更新。"); },
    onError: (error) => toast(error instanceof Error ? error.message : "更新失败。")
  });
  const archive = useMutation({
    mutationFn: (id: number) => api.databases.remove.mutate({ id }),
    onSuccess: async () => { await invalidateAll(); toast("期刊已撤回，公开页面不再展示。"); }, onError: () => toast("撤回失败。")
  });
  const restore = useMutation({
    mutationFn: (id: number) => api.databases.update.mutate({ id, status: "published" }),
    onSuccess: async (_, id) => { await invalidateAll(id); toast("期刊已恢复发布。"); },
    onError: () => toast("恢复失败，请稍后重试。")
  });
  function startEdit(row: JournalRow) {
    setForm({
      name: String(row.name ?? ""), englishName: String(row.englishName ?? ""), issn: String(row.issn ?? ""), eissn: String(row.eissn ?? ""),
      subject: String(row.subject ?? "理学"), publisher: String(row.publisher ?? ""), publicationPeriod: String(row.publicationPeriod ?? ""), language: String(row.language ?? "英文"),
      description: String(row.description ?? ""), journalScope: String(row.journalScope ?? ""), url: String(row.url ?? ""), submissionUrl: String(row.submissionUrl ?? ""),
      authorGuidelinesUrl: String(row.authorGuidelinesUrl ?? ""), indexingInfo: String(row.indexingInfo ?? ""), openAccessPolicy: String(row.openAccessPolicy ?? ""),
      journalAccessMode: (row.journalAccessMode ?? "unknown") as AccessMode, licenseName: String(row.licenseName ?? ""), licenseUrl: String(row.licenseUrl ?? ""),
      accessNote: String(row.accessNote ?? ""), latestIssueLabel: String(row.latestIssueLabel ?? ""), latestIssuePublishedAt: row.latestIssuePublishedAt ? new Date(String(row.latestIssuePublishedAt)).toISOString().slice(0, 10) : "",
      latestIssueUrl: String(row.latestIssueUrl ?? ""), latestIssueContents: issueLines(row.latestIssueContents), metadataSourceName: String(row.metadataSourceName ?? ""),
      metadataSourceUrl: String(row.metadataSourceUrl ?? ""), rightsNote: String(row.rightsNote ?? ""), isCore: row.isCore === true
    });
    setEditingId(Number(row.id)); setShowForm(true);
  }
  function submit(event: FormEvent) { event.preventDefault(); try { payload(); editingId ? update.mutate({ id: editingId }) : create.mutate(); } catch (error) { toast(error instanceof Error ? error.message : "请检查表单。"); } }

  return <section>
    <div className="admin-top"><div><span>ADMIN MODULE</span><h1>期刊管理</h1><p>维护官方入口、最新期次、访问许可、来源与用户评价。</p></div><button className="btn primary" onClick={() => { closeForm(); setShowForm(true); }}>+ 新增期刊</button></div>
    {toastNode}
    <ResponsiveFormDialog open={showForm} title={editingId ? "编辑期刊" : "新增期刊"} onClose={closeForm} onSubmit={submit} size="wide" actions={<><button type="button" className="btn ghost" onClick={closeForm}>取消</button><button className="btn primary" disabled={create.isPending || update.isPending}>{editingId ? "保存修订" : "保存并发布"}</button></>}><div className="admin-form-preview"><div className="form-grid">
      <label>期刊名称<input required value={form.name} onChange={(e) => setField("name", e.target.value)} /></label><label>英文名称<input required value={form.englishName} onChange={(e) => setField("englishName", e.target.value)} /></label>
      <label>ISSN<input required value={form.issn} onChange={(e) => setField("issn", e.target.value)} /></label><label>eISSN<input value={form.eissn} onChange={(e) => setField("eissn", e.target.value)} /></label>
      <label>学科<select value={form.subject} onChange={(e) => setField("subject", e.target.value)}>{subjects.map((item) => <option key={item}>{item}</option>)}</select></label><label>出版机构<input required value={form.publisher} onChange={(e) => setField("publisher", e.target.value)} /></label>
      <label>出版周期<input required value={form.publicationPeriod} onChange={(e) => setField("publicationPeriod", e.target.value)} /></label><label>语种<input required value={form.language} onChange={(e) => setField("language", e.target.value)} /></label>
      <label>期刊官网<input required type="url" value={form.url} onChange={(e) => setField("url", e.target.value)} /></label><label>官方投稿入口<input required type="url" value={form.submissionUrl} onChange={(e) => setField("submissionUrl", e.target.value)} /></label>
      <label>作者指南<input required type="url" value={form.authorGuidelinesUrl} onChange={(e) => setField("authorGuidelinesUrl", e.target.value)} /></label><label>收录与索引<input required value={form.indexingInfo} onChange={(e) => setField("indexingInfo", e.target.value)} /></label>
      <label>访问许可<select value={form.journalAccessMode} onChange={(e) => setField("journalAccessMode", e.target.value as AccessMode)}><option value="open_access">开放获取</option><option value="hybrid">混合开放</option><option value="subscription">订阅 / 校园许可</option><option value="unknown">待核验</option></select></label><label>开放获取政策<input required value={form.openAccessPolicy} onChange={(e) => setField("openAccessPolicy", e.target.value)} /></label>
      <label>许可证名称<input value={form.licenseName} onChange={(e) => setField("licenseName", e.target.value)} placeholder="例如 CC BY 4.0；未核验请如实填写" /></label><label>许可证链接<input type="url" value={form.licenseUrl} onChange={(e) => setField("licenseUrl", e.target.value)} /></label>
      <label>最新期次<input required value={form.latestIssueLabel} onChange={(e) => setField("latestIssueLabel", e.target.value)} placeholder="例如 Vol. 12, No. 3" /></label><label>期次发布日期<input required type="date" value={form.latestIssuePublishedAt} onChange={(e) => setField("latestIssuePublishedAt", e.target.value)} /></label>
      <label>官方期次目录<input required type="url" value={form.latestIssueUrl} onChange={(e) => setField("latestIssueUrl", e.target.value)} /></label><label>元数据来源<input required value={form.metadataSourceName} onChange={(e) => setField("metadataSourceName", e.target.value)} /></label>
      <label>元数据来源链接<input required type="url" value={form.metadataSourceUrl} onChange={(e) => setField("metadataSourceUrl", e.target.value)} /></label><label className="checkbox-row"><input type="checkbox" checked={form.isCore} onChange={(e) => setField("isCore", e.target.checked)} /><span>核心收录</span></label>
    </div>
    <label>期刊简介<textarea required rows={3} value={form.description} onChange={(e) => setField("description", e.target.value)} /></label><label>收稿范围<textarea required rows={3} value={form.journalScope} onChange={(e) => setField("journalScope", e.target.value)} /></label>
    <label>访问说明<textarea required rows={2} value={form.accessNote} onChange={(e) => setField("accessNote", e.target.value)} /></label><label>权利说明<textarea required rows={2} value={form.rightsNote} onChange={(e) => setField("rightsNote", e.target.value)} /></label>
    <label>最新期次文章目录<textarea rows={5} value={form.latestIssueContents} onChange={(e) => setField("latestIssueContents", e.target.value)} placeholder="每行：文章标题 | 作者 | https://官方落地页 | open/restricted/unknown" /></label>
    </div></ResponsiveFormDialog>
    <section className="admin-table"><div className="panel-head"><h3>期刊列表</h3><span>共 {query.data?.total ?? 0} 条</span></div>
      {query.isLoading ? <div className="detail-section"><p>读取中…</p></div> : query.isError ? <div className="detail-section"><p>加载失败，请重试</p><button className="btn" onClick={() => query.refetch()}>重试</button></div> : rows.length === 0 ? <div className="detail-section"><p>暂无期刊。</p></div> : <table><thead><tr><th>期刊名称</th><th>ISSN</th><th>学科</th><th>最新期次</th><th>访问许可</th><th>状态</th><th>操作</th></tr></thead><tbody>{rows.map((row) => <tr key={String(row.id)}><td>{String(row.name)}</td><td>{String(row.issn ?? "未填写")}</td><td>{String(row.subject)}</td><td>{String(row.latestIssueLabel ?? "待维护")}</td><td>{String(row.journalAccessMode ?? "unknown")}</td><td>{statusLabels[String(row.status)] ?? String(row.status)}</td><td className="admin-ops"><button onClick={() => startEdit(row)}>编辑</button>{row.status === "published" ? <button onClick={() => setPendingArchive({ id: Number(row.id), name: String(row.name) })}>撤回</button> : <button disabled={restore.isPending} onClick={() => restore.mutate(Number(row.id))}>恢复发布</button>}</td></tr>)}</tbody></table>}
      <AdminPagination page={page} pageSize={PAGE_SIZE} total={query.data?.total ?? 0} onChange={setPage} />
    </section>
    <ConfirmDialog open={Boolean(pendingArchive)} title="撤回期刊" description={pendingArchive ? `撤回「${pendingArchive.name}」后，公开列表和详情将立即隐藏，后台仍可恢复。` : undefined} confirmText="确认撤回" onConfirm={() => { if (pendingArchive) archive.mutate(pendingArchive.id); setPendingArchive(null); }} onCancel={() => setPendingArchive(null)} />
  </section>;
}
