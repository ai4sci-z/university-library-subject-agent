import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { AdminPagination } from "@/components/common/AdminPagination";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";

const statusLabels: Record<string, string> = { pending: "待审核", approved: "已通过", rejected: "已驳回" };
type ReviewStatus = "all" | "pending" | "approved" | "rejected";

export function AdminJournalReviews() {
  const { toast, toastNode } = useToast();
  const client = useQueryClient();
  const PAGE_SIZE = 30;
  const [page, setPage] = useState(1);
  const [status, setStatusRaw] = useState<ReviewStatus>("all");
  const setStatus = (v: ReviewStatus) => { setStatusRaw(v); setPage(1); };
  const [keyword, setKeywordRaw] = useState("");
  // 搜索条件一变就回到第一页，避免停在超出结果范围的页码上
  const setKeyword = (v: string) => { setKeywordRaw(v); setPage(1); };
  // 驳回前先弹层收集管理员意见，null 表示弹层关闭
  const [pendingReject, setPendingReject] = useState<{ id: number; journalName: string } | null>(null);
  const [rejectNotes, setRejectNotes] = useState("");
  const query = useQuery({
    queryKey: ["admin-journal-reviews", status, keyword, page],
    queryFn: () => api.journalReviews.list.query({
      status: status === "all" ? undefined : status,
      keyword: keyword || undefined,
      page,
      pageSize: PAGE_SIZE
    }),
    refetchInterval: 30_000,
    enabled: canUseApi(),
    retry: 1
  });
  const rows = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  const review = useMutation({
    mutationFn: ({ id, approved, adminNotes }: { id: number; approved: boolean; adminNotes?: string }) =>
      approved ? api.journalReviews.approve.mutate({ id }) : api.journalReviews.reject.mutate({ id, adminNotes: adminNotes?.trim() ?? "" }),
    onSuccess: async () => {
      // 审核结果会改变前台期刊详情页的已发布评价，需一并刷新
      await Promise.all([
        client.invalidateQueries({ queryKey: ["admin-journal-reviews"] }),
        client.invalidateQueries({ queryKey: ["admin-overview"] }),
        client.invalidateQueries({ queryKey: ["journal-reviews"] })
      ]);
      setPendingReject(null);
      setRejectNotes("");
      toast("期刊评价审核结果已保存。");
    },
    onError: () => toast("审核失败，请确认完整开发环境正在运行。")
  });

  return (
    <section>
      <div className="admin-top">
        <div><span>JOURNAL AND REVIEW MANAGEMENT</span><h1>期刊与评价管理</h1><p>管理核心期刊目录，审核用户提交的真实投稿经验。</p></div>
      </div>
      {toastNode}

      <div className="admin-management-tabs">
        <Link to="/admin/journals">▤ 期刊管理</Link>
        <Link className="active" to="/admin/journal-reviews">▰ 用户投稿评价 <em>{total}</em></Link>
      </div>

      <div className="admin-review-toolbar">
        <div>
          {([
            ["all", "全部"],
            ["pending", "待审核"],
            ["approved", "已通过"],
            ["rejected", "已驳回"]
          ] as const).map(([value, label]) => (
            <button key={value} className={status === value ? "active" : ""} onClick={() => setStatus(value)}>{label}</button>
          ))}
        </div>
        <input value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="搜索期刊或投稿用户" />
      </div>

      <div className="admin-review-list">
        {rows.map((row) => (
          <article key={row.id}>
            <header>
              <div><b>{row.journalName}</b><span className={`admin-status ${row.status}`}>{statusLabels[row.status] ?? row.status}</span><small>提交用户：{row.userName}　·　{new Date(row.createdAt).toISOString().slice(0, 10)}</small></div>
              <div className="admin-review-actions">
                {row.status === "pending" ? (<>
                  <button disabled={review.isPending} onClick={() => review.mutate({ id: Number(row.id), approved: true })}>✓ 通过</button>
                  <button disabled={review.isPending} onClick={() => { setPendingReject({ id: Number(row.id), journalName: row.journalName }); setRejectNotes(""); }}>⊘ 驳回</button>
                </>) : <span className="admin-ops-done">已处理</span>}
              </div>
            </header>
            <div className="admin-review-metrics">
              <span><small>审稿周期</small><b>{row.reviewCycle || "未填写"}</b></span>
              <span><small>投稿评分</small><b>{"★".repeat(row.rating)}{"☆".repeat(5 - row.rating)}</b></span>
              <span><small>审核状态</small><b>{statusLabels[row.status] ?? row.status}</b></span>
            </div>
            <div className="admin-review-content">
              <p><b>录用经验</b>{row.acceptanceExperience || "未填写"}</p>
              <p><b>踩雷避坑</b>{row.pitfalls || "未填写"}</p>
            </div>
          </article>
        ))}
        {query.isLoading ? <div className="empty-state">读取中…</div> : null}
        {query.isError ? (
          <div className="empty-state">加载失败，请重试 <button type="button" onClick={() => query.refetch()}>重试</button></div>
        ) : null}
        {!query.isLoading && !query.isError && rows.length === 0 ? (
          <div className="empty-state">没有符合当前状态或关键词的投稿评价。</div>
        ) : null}
      </div>

      <AdminPagination page={page} pageSize={PAGE_SIZE} total={total} onChange={setPage} />

      <ResponsiveFormDialog
        open={Boolean(pendingReject)}
        title="驳回投稿评价"
        description={pendingReject ? `即将驳回「${pendingReject.journalName}」的投稿评价，驳回原因会通过站内通知发给提交者。` : undefined}
        onClose={() => setPendingReject(null)}
        onSubmit={(event) => {
                event.preventDefault();
                if (pendingReject) review.mutate({ id: pendingReject.id, approved: false, adminNotes: rejectNotes.trim() || undefined });
              }}
        actions={<><button type="button" className="outline-btn" onClick={() => setPendingReject(null)}>取消</button><button type="submit" className="btn primary" disabled={review.isPending || !rejectNotes.trim()}>{review.isPending ? "提交中…" : "确认驳回"}</button></>}
      >
            <div className="admin-modal-form">
              <label>
                驳回原因
                <textarea required value={rejectNotes} onChange={(event) => setRejectNotes(event.target.value)} rows={4} placeholder="例如：内容与该期刊无关，请核对后重新提交" />
              </label>
            </div>
      </ResponsiveFormDialog>
    </section>
  );
}
