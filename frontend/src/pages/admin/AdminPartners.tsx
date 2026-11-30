import { FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";

export function AdminPartners() {
  const { toast, toastNode } = useToast();
  const client = useQueryClient();
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [partnerType, setPartnerType] = useState("高校");
  const [websiteUrl, setWebsiteUrl] = useState("");
  const [logoUrl, setLogoUrl] = useState("");
  // 用 adminList 而非前台 list：后台需要看到已隐藏的伙伴才能恢复展示
  const query = useQuery({
    queryKey: ["admin-partners"],
    queryFn: () => api.partners.adminList.query(),
    enabled: canUseApi(),
    refetchInterval: 30_000,   // 30 秒自动对齐数据库
    retry: 1
  });
  const rows = query.data?.items ?? [];
  // 伙伴的增改会同时影响前台首页展示，所以前后台缓存要一起失效
  const invalidateAll = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["admin-partners"] }),
      client.invalidateQueries({ queryKey: ["admin-overview"] }),
      client.invalidateQueries({ queryKey: ["home-partners"] })
    ]);
  };
  const create = useMutation({
    mutationFn: () => api.partners.create.mutate({
      name, partnerType, websiteUrl: websiteUrl || undefined, logoUrl: logoUrl || undefined, visible: true
    }),
    onSuccess: async () => {
      await invalidateAll();
      setName(""); setWebsiteUrl(""); setLogoUrl(""); setShowForm(false); toast("合作伙伴已保存。");
    },
    onError: () => toast("保存失败，请检查网址格式和完整开发环境。")
  });
  // 展示状态是可逆开关：停止展示只是前台隐藏，随时可恢复，因此不需要二次确认
  const toggleVisible = useMutation({
    mutationFn: (row: { id: number; visible: boolean }) => api.partners.update.mutate({ id: row.id, visible: !row.visible }),
    onSuccess: async (_data, row) => {
      await invalidateAll();
      toast(row.visible ? "已停止展示，前台不再显示该伙伴。" : "已恢复展示。");
    },
    onError: () => toast("操作失败，请重试。")
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    if (name.trim()) create.mutate();
  }
  return <section>
    <div className="admin-top"><div><span>ADMIN MODULE</span><h1>合作伙伴管理</h1><p>维护合作高校、研究机构与数据库服务商及官方标识。</p></div><button className="btn primary" onClick={() => setShowForm((value) => !value)}>+ 新增伙伴</button></div>
    {toastNode}
    <ResponsiveFormDialog open={showForm} title="新增合作伙伴" onClose={() => setShowForm(false)} onSubmit={submit} actions={<><button type="button" className="btn ghost" onClick={() => setShowForm(false)}>取消</button><button className="btn primary" disabled={create.isPending}>保存并展示</button></>}>
      <div className="admin-form-preview"><div className="form-grid"><label>机构名称<input required value={name} onChange={(event) => setName(event.target.value)} /></label><label>机构类型<select value={partnerType} onChange={(event) => setPartnerType(event.target.value)}><option>高校</option><option>科研机构</option><option>数据库服务商</option></select></label><label>官方网站<input type="url" value={websiteUrl} onChange={(event) => setWebsiteUrl(event.target.value)} placeholder="https://..." /></label><label>官方标识地址<input type="url" value={logoUrl} onChange={(event) => setLogoUrl(event.target.value)} placeholder="https://..." /></label></div></div>
    </ResponsiveFormDialog>
    <section className="admin-table"><div className="panel-head"><h3>合作伙伴列表</h3><span>共 {query.data?.total ?? 0} 条</span></div><table><thead><tr><th>合作伙伴</th><th>机构类型</th><th>官方网站</th><th>展示状态</th><th>操作</th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}><td>{row.name}</td><td>{row.partnerType ?? "未分类"}</td><td>{row.websiteUrl ?? "未填写"}</td><td>{row.visible ? "展示中" : "已隐藏"}</td><td className="admin-ops"><button disabled={toggleVisible.isPending} onClick={() => toggleVisible.mutate({ id: Number(row.id), visible: Boolean(row.visible) })}>{row.visible ? "停止展示" : "恢复展示"}</button></td></tr>)}</tbody></table>
      {query.isLoading ? <p className="admin-empty">读取中…</p> : null}
      {query.isError ? <p className="admin-empty">加载失败，请重试 <button className="btn" onClick={() => query.refetch()}>重试</button></p> : null}
      {!query.isLoading && !query.isError && rows.length === 0 ? <p className="admin-empty">暂无合作伙伴，点击右上角「+ 新增伙伴」添加。</p> : null}
    </section>
  </section>;
}
