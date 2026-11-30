import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { api, canUseApi } from "@/lib/api";
import { eventTimestamp, formatEventTime, registrationCutoff, registrationLabels, useEventClock } from "@/lib/eventRegistrations";
import { CancelRegistrationButton } from "./CancelRegistrationButton";
import { EventCalendarButton } from "./EventCalendarButton";
import "./registrations.css";

type Registration = Awaited<ReturnType<typeof api.registrations.listMine.query>>["items"][number];

function RegistrationRow({ item }: { item: Registration }) {
  const now = useEventClock(item.eventStartsAt);
  const published = item.eventStatus === "published";
  const active = item.status === "pending" || item.status === "approved";
  const canCancel = item.canCancel === true && (!published || now < eventTimestamp(item.eventStartsAt));
  const title = published ? item.eventTitle || `活动 #${item.eventId}` : `活动 #${item.eventId}`;
  const cutoff = registrationCutoff(item.eventStartsAt, item.eventRegistrationDeadline);
  return <li className="attendee-registration-row">
    <div className="attendee-registration-heading">
      <h4>{published ? <Link to={`/events/db-event-${item.eventId}`}>{title}</Link> : title}</h4>
      <span className={`attendee-status attendee-status--${item.status}`}>{registrationLabels[item.status] ?? "状态待确认"}</span>
    </div>
    {!published ? <p className="attendee-unavailable">活动当前未公开</p> : null}
    <dl className="attendee-registration-facts">
      {published ? <>
        <div><dt>活动时间（北京时间）</dt><dd>{formatEventTime(item.eventStartsAt)}{item.eventEndsAt ? ` 至 ${formatEventTime(item.eventEndsAt)}` : ""}</dd></div>
        <div><dt>活动地点</dt><dd>{item.eventLocation || "待公布"}</dd></div>
        <div><dt>报名截止（北京时间）</dt><dd>{formatEventTime(cutoff)}</dd></div>
      </> : null}
      <div><dt>报名时间（北京时间）</dt><dd>{formatEventTime(item.createdAt)}</dd></div>
      {item.reviewedAt ? <div><dt>处理时间（北京时间）</dt><dd>{formatEventTime(item.reviewedAt)}</dd></div> : null}
    </dl>
    {item.reviewNote ? <div className="attendee-review-note" role="status"><b>审核说明</b><p>{item.reviewNote}</p></div> : null}
    {published && item.eventChangeNotice ? <div className="attendee-change-notice"><b>活动变更通知</b><p>{item.eventChangeNotice}</p></div> : null}
    <div className="attendee-actions">
      {active ? <CancelRegistrationButton registrationId={item.id} submissionVersion={item.submissionVersion} eventTitle={title} canCancel={canCancel} /> : null}
      <EventCalendarButton eventId={item.eventId} published={published} />
      {item.status === "cancelled" && published ? <Link className="detail-link" to={`/events/db-event-${item.eventId}`}>查看活动与报名</Link> : null}
    </div>
    {active && !canCancel ? <p className="attendee-unavailable">当前报名不可取消。</p> : null}
  </li>;
}

export function RegistrationList({ userId }: { userId?: string }) {
  const query = useQuery({
    queryKey: ["my-registrations", userId], queryFn: () => api.registrations.listMine.query(),
    enabled: canUseApi() && Boolean(userId), retry: 1
  });
  if (!canUseApi()) return <p className="empty-state" role="status">离线预览不提供报名记录，请联网后查看。</p>;
  if (!userId) return <p className="empty-state" role="status">请登录后查看报名记录。</p>;
  if (query.isPending) return <p className="empty-state" role="status">正在读取报名记录…</p>;
  if (query.isError) return <div className="attendee-feedback"><p className="attendee-error" role="alert">报名记录读取失败，请重试。</p>
    <button className="outline-btn" type="button" disabled={query.isFetching} onClick={() => void query.refetch()}>{query.isFetching ? "正在读取…" : "重新读取"}</button></div>;
  if (!query.data.items.length) return <p className="empty-state">还没有报名活动。<Link className="detail-link" to="/events">浏览学术活动</Link></p>;
  return <ul className="attendee-registration-list" aria-label="我的活动报名" aria-busy={query.isFetching}>
    {query.data.items.map((item) => <RegistrationRow key={item.id} item={item} />)}
  </ul>;
}
