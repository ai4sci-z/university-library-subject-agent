import { FormEvent, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { useAuth } from "@/hooks/useAuth";
import { consultationAttachmentSummary, type ConsultationMetadata } from "@/lib/consultation";

// 专家咨询面板。
// 设计要点（对照真实反馈整改）：
// 1. 标题显示「谁在问」，绝不暴露内部会话号（expert-29-user-19 这类是实现细节）；
// 2. 组内消息按时间正序（先问后答），每条带时间戳——倒序会让回复显示在提问上面；
// 3. 每个会话有明确状态：最后一条是用户 → 「待回复」（专家最需要的工作队列信号）；
// 4. 回复走弹层，带上会话上下文，而不是把表单丢在页面最底部。

type ConsultationItem = ConsultationMetadata & {
  id: number;
  sessionId: string;
  role: "user" | "assistant" | "expert";
  content: string;
  createdAt: string | Date;
  userId: number | null;
  userName: string | null;
};

type ConsultationSession = {
  sessionId: string;
  messages: ConsultationItem[];
  userLabel: string;
  status: "awaiting_reply" | "answered";
  latestAt: string | Date;
};

const formatTime = (value: string | Date) => {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return "";
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

function consultationAuthorLabel(role: ConsultationItem["role"], userLabel: string, isAdmin: boolean) {
  if (role === "expert") return isAdmin ? "专家回复" : "我的回复";
  if (role === "user") return userLabel;
  return "系统消息";
}

export function ExpertConsultations() {
  const { isAdmin } = useAuth();
  const { toast, toastNode } = useToast();
  const queryClient = useQueryClient();
  const [replyTarget, setReplyTarget] = useState<{ sessionId: string; userLabel: string } | null>(null);
  const [replyContent, setReplyContent] = useState("");
  const query = useQuery({
    queryKey: ["expert-assigned-consultations"],
    queryFn: () => api.consultations.listAssigned.query(),
    enabled: canUseApi(),
    refetchInterval: 30_000,
    retry: 1
  });

  const sessions = useMemo(() => {
    const response = query.data as { items?: ConsultationItem[]; sessions?: ConsultationSession[] } | undefined;
    if (response?.sessions) return response.sessions;
    // Rolling-release fallback for an older backend that still returns only flat messages.
    const groups = new Map<string, ConsultationItem[]>();
    const items = response?.items ?? [];
    for (const item of items) groups.set(item.sessionId, [...(groups.get(item.sessionId) ?? []), item]);
    return [...groups.entries()]
      .map(([sessionId, messages]) => {
        const ordered = [...messages].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
        const asker = ordered.find((m) => m.role === "user");
        const displayName = asker?.userName?.trim();
        const last = ordered[ordered.length - 1];
        return {
          sessionId,
          messages: ordered,
          userLabel: displayName || (asker?.userId ? `用户 ${asker.userId}` : "游客"),
          status: last?.role === "expert" ? "answered" as const : "awaiting_reply" as const,
          latestAt: last?.createdAt ?? new Date(0)
        };
      })
      .sort((a, b) => Number(b.status === "awaiting_reply") - Number(a.status === "awaiting_reply") || new Date(b.latestAt).getTime() - new Date(a.latestAt).getTime());
  }, [query.data]);

  const awaitingCount = sessions.filter((session) => session.status === "awaiting_reply").length;

  const reply = useMutation({
    mutationFn: () => api.consultations.reply.mutate({ sessionId: replyTarget!.sessionId, content: replyContent }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["expert-assigned-consultations"] });
      setReplyContent("");
      setReplyTarget(null);
      toast("回复已发送，用户会在站内通知里收到提醒。");
    },
    onError: (error: unknown) => toast(`回复失败：${(error as Error)?.message ?? "请稍后重试"}`)
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    if (replyTarget && replyContent.trim()) reply.mutate();
  }

  return <section>
    <div className="admin-top"><div><span>CONSULTATION MANAGEMENT</span><h1>咨询管理</h1><p>{isAdmin ? "管理员视角：显示全部专家咨询；待回复的会话排在最前。" : "只显示分配给你的咨询；待回复的会话排在最前。"}</p></div></div>
    {toastNode}
    <section className="consultation-worklist">
      <div className="consultation-worklist-head">
        <div><h2>咨询队列</h2><p>待回复会话优先，其余按最近活动时间排列。</p></div>
        <div className="consultation-summary" data-consultation-summary aria-label="咨询队列统计">
          <span><b>{sessions.length}</b>全部会话</span>
          <span><b>{awaitingCount}</b>待回复</span>
          {query.data ? <small>每 30 秒自动刷新</small> : null}
        </div>
      </div>
      {query.isLoading ? <div className="empty-state">读取中…</div> : null}
      {query.isError ? <div className="empty-state">加载失败，请重试。<button className="outline-btn" onClick={() => query.refetch()}>重试</button></div> : null}
      {sessions.map((session) => (
        <article className="consultation-thread" key={session.sessionId}>
          <header className="consultation-thread-head">
            <div><span>咨询人</span><h3>{session.userLabel}</h3></div>
            <div className="consultation-thread-actions">
              {session.status === "awaiting_reply" ? <span className="consult-badge waiting">待回复</span> : <span className="consult-badge done">已回复</span>}
              <button className="outline-btn" onClick={() => { setReplyTarget({ sessionId: session.sessionId, userLabel: session.userLabel }); setReplyContent(""); }}>回复</button>
            </div>
          </header>
          <div className="consultation-message-list" role="list" aria-label={`${session.userLabel}的咨询记录`}>
            {session.messages.map((message) => <div key={message.id} role="listitem" className={`consultation-message from-${message.role}`}>
              <div><strong>{consultationAuthorLabel(message.role, session.userLabel, isAdmin)}</strong><small>{formatTime(message.createdAt)}</small></div>
              {message.consultationTopic || message.consultationAttachments?.length ? <dl className="consultation-message-meta">
                {message.consultationTopic ? <div><dt>咨询主题</dt><dd>{message.consultationTopic}</dd></div> : null}
                {message.consultationAttachments?.length ? <div><dt>附件信息</dt><dd>{consultationAttachmentSummary(message.consultationAttachments)}</dd></div> : null}
              </dl> : null}
              <p>{message.content}</p>
            </div>)}
          </div>
        </article>
      ))}
      {query.data && sessions.length === 0 ? <div className="empty-state">{isAdmin ? "当前没有专家咨询。" : "暂无分配给你的咨询。"}</div> : null}
    </section>

    <ResponsiveFormDialog
      open={Boolean(replyTarget)}
      title={`回复 ${replyTarget?.userLabel ?? "用户"}`}
      description="用户会在个人中心与站内通知看到这条回复。"
      onClose={() => setReplyTarget(null)}
      onSubmit={submit}
      testId="expert-consultation-reply-dialog"
      actions={<>
        <button type="button" className="outline-btn" onClick={() => setReplyTarget(null)}>取消</button>
        <button type="submit" className="btn primary" disabled={reply.isPending || !replyContent.trim()}>{reply.isPending ? "正在发送…" : "发送回复"}</button>
      </>}
    >
      <div className="admin-modal-form">
        <label>回复内容
          <textarea required rows={6} autoFocus value={replyContent} placeholder="写下你的专业建议。" onChange={(event) => setReplyContent(event.target.value)} />
        </label>
      </div>
    </ResponsiveFormDialog>
  </section>;
}
