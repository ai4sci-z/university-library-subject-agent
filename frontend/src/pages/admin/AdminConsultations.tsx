import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { consultationAttachmentSummary, type ConsultationMetadata } from "@/lib/consultation";

type ConsultationRow = ConsultationMetadata & { id: number; sessionId: string; userId: number | null; role: string; content: string };

// 后台是按消息行存储的，但管理员关心的是「一次咨询对话」而不是零散消息，
// 所以前端按 sessionId 聚合成会话组，标题用会话里的用户编号，避免暴露内部 sessionId。
type SessionGroup = { sessionId: string; userId: number | null; messages: ConsultationRow[] };

export function AdminConsultations() {
  const { toast, toastNode } = useToast();
  const client = useQueryClient();
  // 回复目标会话：非空即弹出回复弹层
  const [replyTarget, setReplyTarget] = useState<SessionGroup | null>(null);
  const [replyContent, setReplyContent] = useState("");
  // 咨询随时可能有新消息进来，30 秒轮询保证管理员不用手动刷新
  const query = useQuery({
    queryKey: ["admin-consultations"],
    queryFn: () => api.consultations.list.query(),
    enabled: canUseApi(),
    retry: 1,
    refetchInterval: 30_000
  });
  const rows: ConsultationRow[] = query.data?.items ?? [];
  const groups = useMemo<SessionGroup[]>(() => {
    const map = new Map<string, SessionGroup>();
    for (const row of rows) {
      const group = map.get(row.sessionId) ?? { sessionId: row.sessionId, userId: row.userId, messages: [] };
      // 会话里专家消息的 userId 也是收件用户，任一条非空即可确定归属
      if (group.userId == null && row.userId != null) group.userId = row.userId;
      group.messages.push(row);
      map.set(row.sessionId, group);
    }
    // 接口按时间倒序返回，组内转回正序方便按对话顺序阅读
    for (const group of map.values()) group.messages.reverse();
    return [...map.values()];
  }, [rows]);
  const reply = useMutation({
    mutationFn: (input: { sessionId: string; content: string }) => api.consultations.reply.mutate(input),
    onSuccess: async () => {
      // 回复会影响咨询列表与总览统计，用前缀 key 一并失效
      await client.invalidateQueries({ queryKey: ["admin-consultations"] });
      await client.invalidateQueries({ queryKey: ["admin-overview"] });
      setReplyTarget(null);
      setReplyContent("");
      toast("专家回复已保存。");
    },
    onError: () => toast("回复失败，请确认完整开发环境正在运行。")
  });
  return <section>
    <div className="admin-top"><div><span>ADMIN MODULE</span><h1>专家咨询管理</h1><p>管理用户向专家发起的咨询、回复状态和会话记录。</p></div></div>
    {toastNode}
    <section className="admin-table admin-consultation-list">
      <div className="panel-head"><h3>咨询会话列表</h3><span>共 {groups.length} 个会话</span></div>
      {query.isLoading ? <div className="detail-section"><p>读取中…</p></div> : null}
      {query.isError ? <div className="detail-section"><p>加载失败，请重试</p><button type="button" onClick={() => query.refetch()}>重试</button></div> : null}
      {!query.isLoading && !query.isError && groups.length === 0 ? <div className="detail-section"><p>暂无咨询会话，用户发起咨询后会显示在这里。</p></div> : null}
      {groups.map((group) => <article key={group.sessionId} className="detail-section admin-consultation-session">
        <div className="panel-head">
          <h3>用户 {group.userId ?? "（游客）"} 的咨询</h3>
          <button type="button" className="outline-btn admin-consultation-reply" disabled={reply.isPending} onClick={() => { setReplyTarget(group); setReplyContent(""); }}>回复</button>
        </div>
        <div className="admin-consultation-messages" role="list" aria-label={`用户 ${group.userId ?? "游客"} 的会话记录`}>
          {group.messages.map((row) => <div key={row.id} className="admin-consultation-message" role="listitem">
            <strong>{row.role === "expert" ? "专家回复" : "用户咨询"}</strong>
            <div><p>{row.content}</p>{row.consultationTopic || row.consultationAttachments?.length ? <dl className="admin-consultation-meta">
              {row.consultationTopic ? <div><dt>咨询主题</dt><dd>{row.consultationTopic}</dd></div> : null}
              {row.consultationAttachments?.length ? <div><dt>附件信息</dt><dd>{consultationAttachmentSummary(row.consultationAttachments)}</dd></div> : null}
            </dl> : null}</div>
          </div>)}
        </div>
      </article>)}
    </section>
    <ResponsiveFormDialog
      open={Boolean(replyTarget)}
      title={`回复用户 ${replyTarget?.userId ?? "（游客）"} 的咨询`}
      description="回复会保存到当前咨询会话，并通知用户查看。请给出完整、明确且可执行的答复。"
      onClose={() => setReplyTarget(null)}
      onSubmit={(e) => {
          e.preventDefault();
          const content = replyContent.trim();
          if (!content) { toast("请先填写回复内容。"); return; }
          if (replyTarget) reply.mutate({ sessionId: replyTarget.sessionId, content });
        }}
      testId="consultation-reply-dialog"
      actions={<>
        <button type="button" className="outline-btn" onClick={() => setReplyTarget(null)}>取消</button>
        <button type="submit" className="btn primary" disabled={reply.isPending || !replyContent.trim()}>{reply.isPending ? "提交中…" : "提交回复"}</button>
      </>}
    >
      <div className="admin-modal-form">
        <label>回复内容
          <textarea autoFocus rows={6} maxLength={20_000} value={replyContent} onChange={(e) => setReplyContent(e.target.value)} placeholder="请输入给用户的完整回复" />
        </label>
      </div>
    </ResponsiveFormDialog>
  </section>;
}
