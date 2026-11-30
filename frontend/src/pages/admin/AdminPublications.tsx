import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { AdminPagination } from "@/components/common/AdminPagination";
import { Link } from "react-router";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";

const statusLabels: Record<string, string> = { pending: "待审核", approved: "已通过", rejected: "已驳回" };
type PublicationStatus = "pending" | "approved" | "rejected";
const PAGE_SIZE = 30;

export function AdminPublications() {
  const { toast, toastNode } = useToast();
  const client = useQueryClient();
  const [page, setPage] = useState(1);
  const [pendingReject, setPendingReject] = useState<{ id: number; title: string; expectedStatus: PublicationStatus } | null>(null);
  const [rejectNotes, setRejectNotes] = useState("");
  const query = useQuery({
    queryKey: ["admin-publications", page],
    queryFn: () => api.publications.list.query({ page, pageSize: PAGE_SIZE }),
    enabled: canUseApi(),
    retry: 1,
    refetchInterval: 30_000
  });
  const rows = query.data?.items ?? [];
  const review = useMutation({
    mutationFn: ({ id, expectedStatus, approved, adminNotes }: { id: number; expectedStatus: PublicationStatus; approved: boolean; adminNotes?: string }) =>
      approved
        ? api.publications.approve.mutate({ id, expectedStatus })
        : api.publications.reject.mutate({ id, expectedStatus, adminNotes: adminNotes?.trim() ?? "" }),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["admin-publications"] }),
        client.invalidateQueries({ queryKey: ["admin-overview"] }),
        client.invalidateQueries({ queryKey: ["admin-summary"] }),
        client.invalidateQueries({ queryKey: ["resources"] })
      ]);
      setPendingReject(null);
      setRejectNotes("");
      toast("学术成果审核结果已保存，公开落点已同步。");
    },
    onError: () => toast("审核失败，请确认完整开发环境正在运行。")
  });
  return <section>
    <div className="admin-top"><div><span>ADMIN MODULE</span><h1>学术成果管理</h1><p>审核用户提交的论文、项目、专利与获奖成果。</p></div></div>
    {toastNode}
    <section className="admin-table admin-publications-panel"><div className="panel-head"><h3>成果审核列表</h3><span>共 {query.data?.total ?? 0} 条{query.data ? " · 30 秒自动刷新" : ""}</span></div>
      {query.isLoading ? <div className="empty-state">正在读取学术成果…</div> : null}
      {query.isError ? <div className="empty-state">学术成果加载失败，请检查服务连接。<button type="button" className="outline-btn" onClick={() => query.refetch()}>重试</button></div> : null}
      {!query.isLoading && !query.isError && rows.length === 0 ? <div className="empty-state">暂无待管理的学术成果。</div> : null}
      {rows.length ? <table className="admin-responsive-record-table admin-publications-table"><thead><tr><th scope="col">成果名称</th><th scope="col">提交账号</th><th scope="col">作者署名</th><th scope="col">来源核验</th><th scope="col">审核状态</th><th scope="col">公开落点</th><th scope="col">操作</th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}>
        <td data-label="成果名称"><b>{row.title}</b><small>{row.subject ?? "未标注学科"} · {row.publicationType}</small></td>
        <td data-label="提交账号"><span>{row.submitterName ?? "账号资料缺失"}</span><small>{row.submitterUsername ?? `用户 #${row.userId}`}</small></td>
        <td data-label="作者署名">{row.authors ?? "未填写作者"}</td>
        <td data-label="来源核验"><span>{row.journal ?? "未填写来源"}</span><small>{row.doi ?? "未填写 DOI"}</small></td>
        <td data-label="审核状态"><span className={`admin-publication-status ${row.status}`}>{statusLabels[row.status] ?? row.status}</span></td>
        <td data-label="公开落点">{row.publishedResourceId ? <Link className="detail-link" to={`/resources/db-resource-${row.publishedResourceId}`}>查看公开详情</Link> : <span className="muted-text">审核后生成</span>}</td>
        <td data-label="操作" className="admin-ops"><button disabled={review.isPending || row.status === "approved"} onClick={() => review.mutate({ id: Number(row.id), expectedStatus: row.status, approved: true })}>通过</button><button disabled={review.isPending || row.status === "rejected"} onClick={() => { setPendingReject({ id: Number(row.id), title: row.title, expectedStatus: row.status }); setRejectNotes(""); }}>驳回</button></td>
      </tr>)}</tbody></table> : null}
      {!query.isError ? <AdminPagination page={page} pageSize={PAGE_SIZE} total={query.data?.total ?? 0} onChange={setPage} /> : null}
    </section>
    <ResponsiveFormDialog
      open={Boolean(pendingReject)}
      title="驳回学术成果"
      description={pendingReject ? `「${pendingReject.title}」的驳回原因会保存在成果记录中，并通知提交者。` : undefined}
      onClose={() => setPendingReject(null)}
      onSubmit={(event) => {
        event.preventDefault();
        if (pendingReject && rejectNotes.trim()) review.mutate({ id: pendingReject.id, expectedStatus: pendingReject.expectedStatus, approved: false, adminNotes: rejectNotes.trim() });
      }}
      actions={<><button type="button" className="outline-btn" onClick={() => setPendingReject(null)}>取消</button><button type="submit" className="btn primary" disabled={review.isPending || !rejectNotes.trim()}>确认驳回</button></>}
    >
      <div className="admin-modal-form"><label>驳回原因<textarea required autoFocus rows={5} maxLength={2_000} value={rejectNotes} onChange={(event) => setRejectNotes(event.target.value)} placeholder="例如：请补充可核验的 DOI 或官方落地页" /></label></div>
    </ResponsiveFormDialog>
  </section>;
}
