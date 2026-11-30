import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { AdminPagination } from "@/components/common/AdminPagination";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";

const typeLabels: Record<string, string> = { suggestion: "功能建议", bug: "问题反馈", complaint: "投诉", praise: "表扬" };
const statusLabels: Record<string, string> = { pending: "待处理", processing: "处理中", resolved: "已解决", closed: "已关闭" };
const isTerminalSubmissionStatus = (status: string) => status === "resolved" || status === "closed";
const reviewStatusLabel = (status: string, featured: boolean) => status === "published"
  ? (featured ? "已精选" : "已通过")
  : status === "archived" ? "已撤回"
  : status === "pending" ? "待审核"
  : status === "rejected" ? "已驳回" : status;
const PAGE_SIZE = 20;

// 回复弹层的目标：kind 区分是回复反馈还是处理举报，避免维护两套几乎相同的弹层
type ReplyTarget = { kind: "feedback" | "report"; id: number; summary: string };

export function AdminFeedback() {
  const { toast, toastNode } = useToast();
  const client = useQueryClient();
  const [mode, setMode] = useState<"feedback" | "reports" | "reviews">("feedback");
  const [feedbackPage, setFeedbackPage] = useState(1);
  const [reportPage, setReportPage] = useState(1);
  const [reviewPage, setReviewPage] = useState(1);
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | null>(null);
  const [replyText, setReplyText] = useState("");
  const query = useQuery({
    queryKey: ["admin-feedback", feedbackPage],
    queryFn: () => api.feedback.list.query({ page: feedbackPage, pageSize: PAGE_SIZE }),
    enabled: canUseApi() && mode === "feedback",
    retry: 1,
    refetchInterval: 30_000
  });
  const reportsQuery = useQuery({
    queryKey: ["admin-resource-reports", reportPage],
    queryFn: () => api.reports.list.query({ page: reportPage, pageSize: PAGE_SIZE }),
    enabled: canUseApi() && mode === "reports",
    retry: 1,
    refetchInterval: 30_000
  });
  const reviewsQuery = useQuery({ queryKey: ["admin-reviews", reviewPage], queryFn: () => api.reviews.list.query({ page: reviewPage, pageSize: PAGE_SIZE }), enabled: canUseApi() && mode === "reviews", retry: 1, refetchInterval: 30_000 });
  const reviewRows = reviewsQuery.data?.items ?? [];
  const [pendingReviewDelete, setPendingReviewDelete] = useState<{ id: number; userName: string } | null>(null);
  const reviewAct = useMutation({
    mutationFn: (input: { kind: "approve" | "feature" | "remove"; id: number; featured?: boolean }) =>
      input.kind === "approve" ? api.reviews.approve.mutate({ id: input.id })
      : input.kind === "feature" ? api.reviews.feature.mutate({ id: input.id, featured: Boolean(input.featured) })
      : api.reviews.remove.mutate({ id: input.id }),
    onSuccess: async (_data, input) => {
      await client.invalidateQueries({ queryKey: ["admin-reviews"] });
      await client.invalidateQueries({ queryKey: ["admin-overview"] });
      // 评价直接展示在前台首页，同步失效前台缓存
      await client.invalidateQueries({ queryKey: ["home-reviews"] });
      toast("评价处理已生效，前台首页同步更新。");
    },
    onError: (error) => toast(
      error instanceof Error && /已经|仅|不能/.test(error.message)
        ? error.message
        : "评价处理失败，请刷新列表后重试。",
      "warn"
    )
  });
  const rows = query.data?.items ?? [];
  const reports = reportsQuery.data?.items ?? [];
  const reply = useMutation({
    mutationFn: (input: { id: number; adminReply: string }) => api.feedback.reply.mutate(input),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["admin-feedback"] });
      await client.invalidateQueries({ queryKey: ["admin-overview"] });
      setReplyTarget(null);
      setReplyText("");
      toast("处理结果已保存，并标记为已解决。");
    },
    onError: () => toast("处理失败，请确认完整开发环境正在运行。")
  });
  const resolveReport = useMutation({
    mutationFn: (input: { id: number; adminReply: string }) => api.reports.resolve.mutate(input),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["admin-resource-reports"] });
      await client.invalidateQueries({ queryKey: ["admin-overview"] });
      setReplyTarget(null);
      setReplyText("");
      toast("举报已处理完成，已通知举报人。");
    },
    onError: () => toast("举报处理失败，请确认完整开发环境正在运行。")
  });
  const openReply = (target: ReplyTarget) => { setReplyTarget(target); setReplyText(""); };
  const submitReply = () => {
    if (!replyTarget || !replyText.trim()) return;
    if (replyTarget.kind === "feedback") reply.mutate({ id: replyTarget.id, adminReply: replyText.trim() });
    else resolveReport.mutate({ id: replyTarget.id, adminReply: replyText.trim() });
  };
  return <section>
    <div className="admin-top"><div><span>ADMIN MODULE</span><h1>反馈与举报</h1><p>处理用户意见、资源纠错、内容举报和平台回复。</p></div></div>
    {toastNode}
    <div className="subject-tabs expert-tabs"><button type="button" className={mode === "feedback" ? "active" : ""} onClick={() => setMode("feedback")}>用户反馈</button><button type="button" className={mode === "reports" ? "active" : ""} onClick={() => setMode("reports")}>资源举报</button><button type="button" className={mode === "reviews" ? "active" : ""} onClick={() => setMode("reviews")}>平台评价审核</button></div>
    {mode === "feedback" ? <section className="admin-table"><div className="panel-head"><h3>用户反馈列表</h3><span>共 {query.data?.total ?? 0} 条{query.data ? " · 实时数据" : ""}</span></div>{query.isLoading ? <div className="empty-state">正在读取用户反馈…</div> : null}{query.isError ? <div className="empty-state">用户反馈加载失败。<button type="button" onClick={() => query.refetch()}>重试</button></div> : null}{rows.length ? <table><thead><tr><th>反馈摘要</th><th>具体内容</th><th>类型</th><th>处理状态</th><th>操作</th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}><td>{row.title ?? `用户 ${row.userId ?? "-"}`}</td><td>{row.content}</td><td>{typeLabels[row.feedbackType] ?? row.feedbackType}</td><td>{statusLabels[row.status] ?? row.status}</td><td className="admin-ops">{isTerminalSubmissionStatus(row.status) ? <span className="admin-ops-done">已处理</span> : <button disabled={reply.isPending} onClick={() => openReply({ kind: "feedback", id: Number(row.id), summary: row.title ?? row.content })}>回复并解决</button>}</td></tr>)}</tbody></table> : null}{query.isSuccess && rows.length === 0 ? <div className="empty-state">暂无用户反馈。</div> : null}{!query.isError ? <AdminPagination page={feedbackPage} pageSize={PAGE_SIZE} total={query.data?.total ?? 0} onChange={setFeedbackPage} /> : null}</section> : null}
    {mode === "reports" ? <section className="admin-table"><div className="panel-head"><h3>资源举报列表</h3><span>共 {reportsQuery.data?.total ?? 0} 条{reportsQuery.data ? " · 实时数据" : ""}</span></div>{reportsQuery.isLoading ? <div className="empty-state">正在读取资源举报…</div> : null}{reportsQuery.isError ? <div className="empty-state">资源举报加载失败。<button type="button" onClick={() => reportsQuery.refetch()}>重试</button></div> : null}{reports.length ? <table><thead><tr><th>资源编号</th><th>举报用户</th><th>举报原因</th><th>具体说明</th><th>状态</th><th>操作</th></tr></thead><tbody>{reports.map((row) => <tr key={row.id}><td>{row.resourceId}</td><td>{row.reporterId}</td><td>{row.reason}</td><td>{row.description || "未填写"}</td><td>{statusLabels[row.status] ?? row.status}</td><td className="admin-ops">{isTerminalSubmissionStatus(row.status) ? <span className="admin-ops-done">已处理</span> : <button disabled={resolveReport.isPending} onClick={() => openReply({ kind: "report", id: Number(row.id), summary: row.reason })}>核验并解决</button>}</td></tr>)}</tbody></table> : null}{reportsQuery.isSuccess && reports.length === 0 ? <div className="empty-state">暂无资源举报。</div> : null}{!reportsQuery.isError ? <AdminPagination page={reportPage} pageSize={PAGE_SIZE} total={reportsQuery.data?.total ?? 0} onChange={setReportPage} /> : null}</section> : null}
    {mode === "reviews" ? <section className="admin-table"><div className="panel-head"><h3>平台评价审核</h3><span>共 {reviewsQuery.data?.total ?? 0} 条{reviewsQuery.data ? " · 实时数据" : ""}</span></div>{reviewsQuery.isLoading ? <div className="empty-state">正在读取平台评价…</div> : null}{reviewsQuery.isError ? <div className="empty-state">平台评价加载失败。<button type="button" onClick={() => reviewsQuery.refetch()}>重试</button></div> : null}{reviewRows.length ? <table><thead><tr><th>用户</th><th>评价内容</th><th>评分</th><th>状态</th><th>操作</th></tr></thead><tbody>{reviewRows.map((row) => <tr key={row.id}><td>{row.userName}</td><td>{row.content}</td><td>{row.rating} 星</td><td>{reviewStatusLabel(row.status, row.isFeatured)}</td><td className="admin-ops"><button disabled={reviewAct.isPending || row.status !== "pending"} onClick={() => reviewAct.mutate({ kind: "approve", id: Number(row.id) })}>通过</button>　<button disabled={reviewAct.isPending || row.status !== "published"} onClick={() => reviewAct.mutate({ kind: "feature", id: Number(row.id), featured: !row.isFeatured })}>{row.isFeatured ? "取消精选" : "精选"}</button>　<button disabled={reviewAct.isPending || row.status !== "published"} onClick={() => setPendingReviewDelete({ id: Number(row.id), userName: row.userName })}>撤回</button></td></tr>)}</tbody></table> : null}{reviewsQuery.isSuccess && reviewRows.length === 0 ? <div className="empty-state">暂无用户评价。</div> : null}{!reviewsQuery.isError ? <AdminPagination page={reviewPage} pageSize={PAGE_SIZE} total={reviewsQuery.data?.total ?? 0} onChange={setReviewPage} /> : null}</section> : null}
    <ResponsiveFormDialog open={Boolean(replyTarget)} title={replyTarget?.kind === "feedback" ? "回复反馈" : "处理举报"} description={replyTarget ? `「${replyTarget.summary}」` : undefined} onClose={() => setReplyTarget(null)} onSubmit={(e) => { e.preventDefault(); submitReply(); }} actions={<><button type="button" className="outline-btn" onClick={() => setReplyTarget(null)}>取消</button><button type="submit" className="btn primary" disabled={reply.isPending || resolveReport.isPending || !replyText.trim()}>提交并标记解决</button></>}>
        <div className="admin-modal-form">
          <label>回复内容
            <textarea autoFocus value={replyText} onChange={(e) => setReplyText(e.target.value)} rows={5} placeholder="填写给用户的真实处理说明，将通过站内通知送达对方" />
          </label>
        </div>
    </ResponsiveFormDialog>
    <ConfirmDialog open={Boolean(pendingReviewDelete)} title="撤回评价" description={pendingReviewDelete ? `确定撤回「${pendingReviewDelete.userName}」的评价吗？撤回后不再公开展示，但评价与点赞记录会保留。` : undefined} confirmText="确认撤回" onConfirm={() => { if (pendingReviewDelete) reviewAct.mutate({ kind: "remove", id: pendingReviewDelete.id }); setPendingReviewDelete(null); }} onCancel={() => setPendingReviewDelete(null)} />
  </section>;
}
