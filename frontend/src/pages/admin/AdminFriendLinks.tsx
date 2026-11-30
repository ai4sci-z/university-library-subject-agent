import { FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";

export function AdminFriendLinks() {
  const { toast, toastNode } = useToast();
  const client = useQueryClient();
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: number; name: string } | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [sortOrder, setSortOrder] = useState(1);
  // 管理端要看到已隐藏的链接才能做两态切换，所以走 adminList 而不是公开 list
  const query = useQuery({
    queryKey: ["admin-friend-links"],
    queryFn: () => api.friendLinks.adminList.query(),
    refetchInterval: 30_000, // 30 秒自动对齐数据库
    enabled: canUseApi(),
    retry: 1
  });
  const rows = query.data?.items ?? [];
  const visibleCount = rows.filter((row) => row.visible).length;

  // 隐藏/展示、删除都会影响前台页脚，成功后连同前台 key 一起失效
  const invalidateAll = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ["admin-friend-links"] }),
      client.invalidateQueries({ queryKey: ["admin-overview"] }),
      client.invalidateQueries({ queryKey: ["friend-links"] })
    ]);

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setUrl("");
    setSortOrder(1);
  };
  const closeForm = () => {
    setShowForm(false);
    resetForm();
  };

  const save = useMutation({
    mutationFn: () =>
      editingId
        ? api.friendLinks.update.mutate({ id: editingId, name, url, sortOrder })
        : api.friendLinks.create.mutate({ name, url, sortOrder, visible: true }),
    onSuccess: async () => {
      await invalidateAll();
      toast(editingId ? "链接修改已保存。" : "友情链接已保存。");
      closeForm();
    },
    onError: () => toast("保存失败，请检查链接格式和完整开发环境。")
  });
  const toggleVisible = useMutation({
    mutationFn: ({ id, visible }: { id: number; visible: boolean }) =>
      api.friendLinks.update.mutate({ id, visible }),
    onSuccess: async (_data, variables) => {
      await invalidateAll();
      toast(variables.visible ? "链接已恢复展示。" : "链接已隐藏，前台不再显示。");
    },
    onError: () => toast("状态切换失败。")
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.friendLinks.remove.mutate({ id }),
    onSuccess: async () => {
      await invalidateAll();
      toast("链接已删除。");
    },
    onError: () => toast("删除失败。")
  });

  function startCreate() {
    resetForm();
    setShowForm(true);
  }
  function startEdit(row: (typeof rows)[number]) {
    setEditingId(Number(row.id));
    setName(row.name);
    setUrl(row.url);
    setSortOrder(row.sortOrder ?? 1);
    setShowForm(true);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (name.trim() && url.trim()) save.mutate();
  }

  return <section>
    <div className="admin-top"><div><span>ADMIN MODULE</span><h1>友情链接管理</h1><p>维护平台页脚和资源入口中的外部链接。</p></div><button className="btn primary" onClick={startCreate}>+ 新增链接</button></div>
    {toastNode}
    <ResponsiveFormDialog open={showForm} title={editingId ? "编辑友情链接" : "新增友情链接"} onClose={closeForm} onSubmit={submit} actions={<><button type="button" className="btn ghost" onClick={closeForm}>取消</button><button className="btn primary" disabled={save.isPending}>{save.isPending ? "正在保存…" : editingId ? "保存修改" : "保存并启用"}</button></>}>
          <div className="admin-form-preview">
            <div className="form-grid">
              <label>网站名称<input required value={name} onChange={(event) => setName(event.target.value)} /></label>
              <label>链接地址<input required type="url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://..." /></label>
              <label>排序（数字越小越靠前）<input min={1} type="number" value={sortOrder} onChange={(event) => setSortOrder(Number(event.target.value))} /></label>
            </div>
          </div>
    </ResponsiveFormDialog>
    <section className="admin-table">
      <div className="panel-head"><h3>友情链接列表</h3><span>共 {query.data?.total ?? 0} 条 · 展示中 {visibleCount} 条</span></div>
      <table><thead><tr><th>网站名称</th><th>链接地址</th><th>排序</th><th>状态</th><th>操作</th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}>
        <td>{row.name}</td><td>{row.url}</td><td>{row.sortOrder}</td>
        <td><span className={`admin-status ${row.visible ? "published" : "archived"}`}>{row.visible ? "展示中" : "已隐藏"}</span></td>
        <td className="admin-ops">
          <button disabled={remove.isPending} onClick={() => startEdit(row)}>编辑</button>
          <button disabled={toggleVisible.isPending} onClick={() => toggleVisible.mutate({ id: Number(row.id), visible: !row.visible })}>{row.visible ? "隐藏" : "展示"}</button>
          <button disabled={remove.isPending} onClick={() => setPendingDelete({ id: Number(row.id), name: row.name })}>删除</button>
        </td>
      </tr>)}</tbody></table>
      {query.isLoading ? <div className="empty-state">读取中…</div> : null}
      {query.isError ? <div className="empty-state">加载失败，请重试。<button className="btn ghost" onClick={() => query.refetch()}>重试</button></div> : null}
      {query.data && rows.length === 0 ? <div className="empty-state">还没有友情链接，点击右上角「新增链接」添加第一条。</div> : null}
    </section>
    <ConfirmDialog open={Boolean(pendingDelete)} title="删除友情链接" description={pendingDelete ? `确定删除「${pendingDelete.name}」吗？删除后前台将不再显示，且不可恢复。` : undefined} confirmText="删除" onConfirm={() => { if (pendingDelete) remove.mutate(pendingDelete.id); setPendingDelete(null); }} onCancel={() => setPendingDelete(null)} />
  </section>;
}
