import { useEffect, useMemo } from "react";
import { useLocation } from "react-router";

type DateValue = string | Date;
type FeedbackResult = {
  id: number;
  feedbackType: string;
  title: string | null;
  content: string;
  adminReply: string | null;
  status: string;
  createdAt: DateValue;
  handledAt: DateValue | null;
};
type ReportResult = {
  id: number;
  resourceId: number;
  reason: string;
  description: string | null;
  adminReply: string | null;
  status: string;
  createdAt: DateValue;
  handledAt: DateValue | null;
};
type JournalReviewResult = {
  id: number;
  journalName: string;
  reviewCycle: string | null;
  acceptanceExperience: string | null;
  adminNotes: string | null;
  status: string;
  createdAt: DateValue;
  handledAt: DateValue | null;
};

type GroupKey = "feedback" | "reports" | "journalReviews";

const groupMeta: Record<GroupKey, { title: string; description: string }> = {
  feedback: { title: "意见反馈", description: "查看你向平台提交的问题、建议和管理员回复。" },
  reports: { title: "资源纠错与举报", description: "查看资源核验进度和管理员的真实处理说明。" },
  journalReviews: { title: "期刊投稿评价", description: "查看投稿经验的审核结果；驳回时会显示具体原因。" }
};
const statusLabels: Record<string, string> = {
  pending: "待处理", processing: "处理中", resolved: "已解决", closed: "已关闭",
  approved: "已通过", rejected: "已驳回"
};
const statusTone: Record<string, string> = {
  pending: "bg-amber-50 text-amber-700", processing: "bg-sky-50 text-sky-700",
  resolved: "bg-emerald-50 text-emerald-700", approved: "bg-emerald-50 text-emerald-700",
  rejected: "bg-rose-50 text-rose-700", closed: "bg-slate-100 text-slate-600"
};

function formatDate(value: DateValue | null) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", { hour12: false });
}

function ResultCard(props: {
  id: string;
  title: string;
  status: string;
  submittedAt: DateValue;
  handledAt: DateValue | null;
  body?: string | null;
  reply?: string | null;
  replyLabel: string;
  meta?: string;
}) {
  const handled = Boolean(props.handledAt);
  return <article id={props.id} data-submission-record className="scroll-mt-28 rounded-xl border border-slate-200 bg-white p-4 shadow-sm target:border-sky-400 target:ring-2 target:ring-sky-100">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0"><h4 className="break-words text-base font-semibold text-slate-800">{props.title}</h4>{props.meta ? <p className="mt-1 text-xs text-slate-500">{props.meta}</p> : null}</div>
      <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-medium ${statusTone[props.status] ?? "bg-slate-100 text-slate-600"}`}>{statusLabels[props.status] ?? props.status}</span>
    </header>
    <dl className="mt-3 grid gap-2 text-xs text-slate-500 sm:grid-cols-2">
      <div><dt className="inline">提交时间：</dt><dd className="inline text-slate-700">{formatDate(props.submittedAt)}</dd></div>
      <div><dt className="inline">处理时间：</dt><dd className="inline text-slate-700">{handled ? formatDate(props.handledAt) : "尚未处理"}</dd></div>
    </dl>
    {props.body ? <p className="mt-3 whitespace-pre-wrap break-words rounded-lg bg-slate-50 px-3 py-2 text-sm leading-6 text-slate-700">{props.body}</p> : null}
    <div className={`mt-3 rounded-lg border px-3 py-2 ${props.reply ? "border-sky-100 bg-sky-50/60" : "border-slate-100 bg-slate-50"}`}>
      <b className="text-xs text-slate-600">{props.replyLabel}</b>
      <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-6 text-slate-700">{props.reply || (handled ? "管理员未补充文字说明。" : "尚未收到管理员处理结果。")}</p>
    </div>
  </article>;
}

export function SubmissionResults(props: {
  feedback: FeedbackResult[];
  reports: ReportResult[];
  journalReviews: JournalReviewResult[];
  loading: boolean;
  error: boolean;
}) {
  const location = useLocation();
  const params = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const selectedGroup = params.get("group") as GroupKey | null;
  const selectedRecord = params.get("record");
  const groups: { key: GroupKey; count: number }[] = [
    { key: "feedback", count: props.feedback.length },
    { key: "reports", count: props.reports.length },
    { key: "journalReviews", count: props.journalReviews.length }
  ];

  useEffect(() => {
    if (props.loading) return;
    const target = selectedRecord
      ? document.getElementById(selectedRecord)
      : selectedGroup ? document.querySelector(`[data-result-group="${selectedGroup}"]`) : null;
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [props.loading, selectedGroup, selectedRecord]);

  if (props.loading) return <p className="empty-state" role="status">正在读取投稿处理结果…</p>;
  if (props.error) return <p className="empty-state" role="alert">投稿处理结果加载失败，请刷新页面后重试。</p>;

  return <div className="grid gap-5" aria-label="用户投稿结果中心">
    <nav className="flex flex-wrap gap-2" aria-label="投稿结果分组">
      {groups.map(({ key, count }) => <a key={key} href={`#submission-group-${key}`} className={`rounded-lg border px-3 py-2 text-sm ${selectedGroup === key ? "border-sky-300 bg-sky-50 text-sky-700" : "border-slate-200 bg-white text-slate-600 hover:border-sky-200"}`}>{groupMeta[key].title}<span className="ml-2 text-xs">{count}</span></a>)}
    </nav>

    <section id="submission-group-feedback" data-result-group="feedback" className="scroll-mt-28 rounded-2xl border border-slate-200 bg-slate-50/50 p-4 sm:p-5">
      <header><h3 className="text-lg font-semibold text-slate-800">{groupMeta.feedback.title}</h3><p className="mt-1 text-sm text-slate-500">{groupMeta.feedback.description}</p></header>
      <div className="mt-4 grid gap-3">
        {props.feedback.map((item) => <ResultCard key={item.id} id={`submission-feedback-${item.id}`} title={item.title || item.content.slice(0, 32)} status={item.status} submittedAt={item.createdAt} handledAt={item.handledAt} body={item.content} reply={item.adminReply} replyLabel="管理员回复" meta={`记录 #${item.id}`} />)}
        {!props.feedback.length ? <p className="empty-state">尚未提交意见反馈。</p> : null}
      </div>
    </section>

    <section id="submission-group-reports" data-result-group="reports" className="scroll-mt-28 rounded-2xl border border-slate-200 bg-slate-50/50 p-4 sm:p-5">
      <header><h3 className="text-lg font-semibold text-slate-800">{groupMeta.reports.title}</h3><p className="mt-1 text-sm text-slate-500">{groupMeta.reports.description}</p></header>
      <div className="mt-4 grid gap-3">
        {props.reports.map((item) => <ResultCard key={item.id} id={`submission-report-${item.id}`} title={item.reason} status={item.status} submittedAt={item.createdAt} handledAt={item.handledAt} body={item.description} reply={item.adminReply} replyLabel="核验结果" meta={`资源 #${item.resourceId} · 记录 #${item.id}`} />)}
        {!props.reports.length ? <p className="empty-state">尚未提交资源纠错或举报。</p> : null}
      </div>
    </section>

    <section id="submission-group-journalReviews" data-result-group="journalReviews" className="scroll-mt-28 rounded-2xl border border-slate-200 bg-slate-50/50 p-4 sm:p-5">
      <header><h3 className="text-lg font-semibold text-slate-800">{groupMeta.journalReviews.title}</h3><p className="mt-1 text-sm text-slate-500">{groupMeta.journalReviews.description}</p></header>
      <div className="mt-4 grid gap-3">
        {props.journalReviews.map((item) => <ResultCard key={item.id} id={`submission-journal-review-${item.id}`} title={item.journalName} status={item.status} submittedAt={item.createdAt} handledAt={item.handledAt} body={item.acceptanceExperience} reply={item.adminNotes} replyLabel={item.status === "rejected" ? "驳回原因" : "审核说明"} meta={`${item.reviewCycle || "未填写审稿周期"} · 记录 #${item.id}`} />)}
        {!props.journalReviews.length ? <p className="empty-state">尚未提交期刊投稿评价。</p> : null}
      </div>
    </section>
  </div>;
}
