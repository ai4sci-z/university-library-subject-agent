import { FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { AdminPagination } from "@/components/common/AdminPagination";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";

const categories = ["使用指南", "功能介绍", "数据溯源", "账户问题"] as const;
type Category = (typeof categories)[number];
type HelpRow = Awaited<ReturnType<typeof api.faqs.adminList.query>>["items"][number];

const emptyForm = {
  question: "", answer: "", summary: "", category: "使用指南" as Category,
  steps: "", sourceName: "", sourceUrl: "", relatedQuestions: "", rightsNote: "",
  sortOrder: "0", published: true
};

function lines(value: string) {
  return value.split("\n").map((item) => item.trim()).filter(Boolean);
}

export function AdminHelp() {
  const { toast, toastNode } = useToast();
  const client = useQueryClient();
  const PAGE_SIZE = 30;
  const [page, setPage] = useState(1);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [pendingWithdraw, setPendingWithdraw] = useState<{ id: number; question: string } | null>(null);
  const query = useQuery({
    queryKey: ["admin-faqs", page],
    queryFn: () => api.faqs.adminList.query({ page, pageSize: PAGE_SIZE }),
    refetchInterval: 30_000, enabled: canUseApi(), retry: 1
  });
  const rows = query.data?.items ?? [];
  const invalidateAll = () => Promise.all([
    client.invalidateQueries({ queryKey: ["admin-faqs"] }),
    client.invalidateQueries({ queryKey: ["admin-overview"] }),
    client.invalidateQueries({ queryKey: ["faqs"] })
  ]);
  const payload = () => ({
    question: form.question, answer: form.answer, summary: form.summary, category: form.category,
    steps: lines(form.steps), sourceName: form.sourceName, sourceUrl: form.sourceUrl || undefined,
    relatedQuestions: lines(form.relatedQuestions), rightsNote: form.rightsNote,
    sortOrder: Number(form.sortOrder || 0), published: form.published
  });
  const save = useMutation({
    mutationFn: () => editingId == null ? api.faqs.create.mutate(payload()) : api.faqs.update.mutate({ id: editingId, ...payload() }),
    onSuccess: async () => { await invalidateAll(); closeForm(); toast(editingId == null ? "帮助文章已保存。" : "帮助文章已更新并重新复核。"); },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败，请检查必填字段。")
  });
  const setPublished = useMutation({
    mutationFn: ({ id, published }: { id: number; published: boolean }) => api.faqs.update.mutate({ id, published }),
    onSuccess: async (_data, variables) => { await invalidateAll(); toast(variables.published ? "帮助文章已恢复发布。" : "帮助文章已撤回。") },
    onError: () => toast("状态更新失败。")
  });
  const withdraw = useMutation({
    mutationFn: (id: number) => api.faqs.remove.mutate({ id }),
    onSuccess: async () => { await invalidateAll(); toast("帮助文章已撤回，记录仍保留在管理端。") },
    onError: () => toast("撤回失败。")
  });
  function set<K extends keyof typeof emptyForm>(key: K, value: (typeof emptyForm)[K]) { setForm((current) => ({ ...current, [key]: value })); }
  function closeForm() { setForm(emptyForm); setEditingId(null); setShowForm(false); }
  function edit(row: HelpRow) {
    setEditingId(Number(row.id));
    setForm({
      question: row.question, answer: row.answer, summary: row.summary ?? "", category: row.category as Category,
      steps: row.steps?.join("\n") ?? "", sourceName: row.sourceName ?? "", sourceUrl: row.sourceUrl ?? "",
      relatedQuestions: row.relatedQuestions?.join("\n") ?? "", rightsNote: row.rightsNote ?? "",
      sortOrder: String(row.sortOrder), published: row.published
    });
    setShowForm(true);
  }
  function submit(event: FormEvent) { event.preventDefault(); save.mutate(); }
  return <section>
    <div className="admin-top admin-help-top"><div><span>ADMIN MODULE</span><h1>帮助内容管理</h1><p>维护四类完整文章、操作步骤、来源、复核时间与发布状态。</p></div><button className="btn primary" onClick={() => setShowForm(true)}>+ 新增帮助文章</button></div>
    {toastNode}
    <ResponsiveFormDialog open={showForm} title={editingId == null ? "新增帮助文章" : "编辑帮助文章"} description="帮助正文只维护一份；前台和后续 PDF 导出均以此处已发布版本为准。" onClose={closeForm} onSubmit={submit} size="wide" testId="admin-help-form-dialog" actions={<><button type="button" className="btn ghost" onClick={closeForm}>取消</button><button className="btn primary" disabled={save.isPending}>{editingId == null ? "保存文章" : "保存修订"}</button></>}>
      <div className="admin-form-preview admin-modal-form">
      <div className="form-grid">
        <label>文章标题 / 常见问题<input required minLength={5} value={form.question} onChange={(event) => set("question", event.target.value)} /></label>
        <label>栏目<select value={form.category} onChange={(event) => set("category", event.target.value as Category)}>{categories.map((item) => <option key={item}>{item}</option>)}</select></label>
        <label>排序<input type="number" min="0" value={form.sortOrder} onChange={(event) => set("sortOrder", event.target.value)} /></label>
        <label>发布状态<select value={form.published ? "published" : "draft"} onChange={(event) => set("published", event.target.value === "published")}><option value="published">已发布</option><option value="draft">草稿 / 已撤回</option></select></label>
      </div>
      <label>摘要<input required minLength={10} value={form.summary} onChange={(event) => set("summary", event.target.value)} /></label>
      <label>完整正文<textarea required minLength={20} rows={7} value={form.answer} onChange={(event) => set("answer", event.target.value)} /></label>
      <div className="form-grid">
        <label>内容来源<input required value={form.sourceName} onChange={(event) => set("sourceName", event.target.value)} /></label>
        <label>官方来源（HTTPS，可选）<input type="url" value={form.sourceUrl} onChange={(event) => set("sourceUrl", event.target.value)} /></label>
      </div>
      <label>操作步骤（每行一项）<textarea rows={4} value={form.steps} onChange={(event) => set("steps", event.target.value)} /></label>
      <label>相关问题（每行一项）<textarea rows={3} value={form.relatedQuestions} onChange={(event) => set("relatedQuestions", event.target.value)} /></label>
      <label>权利与使用说明<input required minLength={5} value={form.rightsNote} onChange={(event) => set("rightsNote", event.target.value)} /></label>
      </div>
    </ResponsiveFormDialog>
    <section className="admin-table">
      <div className="panel-head"><h3>帮助内容列表</h3><span>共 {query.data?.total ?? 0} 条</span></div>
      <table><thead><tr><th>标题</th><th>栏目</th><th>来源 / 复核</th><th>状态</th><th>操作</th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}><td>{row.question}</td><td>{row.category}</td><td>{row.sourceName || "待补充"}<br/><small>{row.reviewedAt ? new Date(row.reviewedAt).toLocaleDateString("zh-CN") : "未复核"}</small></td><td>{row.published ? "已发布" : "草稿 / 已撤回"}</td><td className="admin-ops"><button onClick={() => edit(row)}>编辑</button>　{row.published ? <button disabled={withdraw.isPending} onClick={() => setPendingWithdraw({ id: Number(row.id), question: row.question })}>撤回</button> : <button disabled={setPublished.isPending} onClick={() => setPublished.mutate({ id: Number(row.id), published: true })}>恢复发布</button>}</td></tr>)}</tbody></table>
      {query.isPending ? <div className="empty-state">读取中…</div> : null}
      {query.isError ? <div className="empty-state">加载失败，请重试　<button className="btn ghost" onClick={() => query.refetch()}>重试</button></div> : null}
      {query.data && rows.length === 0 ? <div className="empty-state">还没有帮助文章，点击右上角创建。</div> : null}
      <AdminPagination page={page} pageSize={PAGE_SIZE} total={query.data?.total ?? 0} onChange={setPage} />
    </section>
    <ConfirmDialog open={Boolean(pendingWithdraw)} title="撤回帮助文章" description={pendingWithdraw ? `确定撤回「${pendingWithdraw.question}」吗？公开页会立即隐藏，管理记录仍保留并可恢复。` : undefined} confirmText="撤回" onConfirm={() => { if (pendingWithdraw) withdraw.mutate(pendingWithdraw.id); setPendingWithdraw(null); }} onCancel={() => setPendingWithdraw(null)} />
  </section>;
}
