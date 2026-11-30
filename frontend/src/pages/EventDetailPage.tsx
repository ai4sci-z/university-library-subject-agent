import { FormEvent, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { CancelRegistrationButton } from "@/components/registrations/CancelRegistrationButton";
import { EventCalendarButton } from "@/components/registrations/EventCalendarButton";
import { useAuth } from "@/hooks/useAuth";
import { useRequireAuth } from "@/hooks/useRequireAuth";
import { useToast } from "@/hooks/useToast";
import { useBrowseRecord } from "@/hooks/useBrowseRecord";
import { api, canUseApi } from "@/lib/api";
import { mapDatabaseEvent } from "@/lib/apiMappers";
import { eventTimestamp, formatEventTime, invalidateRegistrationQueries, registrationCutoff, registrationLabels, useEventClock } from "@/lib/eventRegistrations";
import { events } from "@/mock/events";

export function EventDetailPage() {
  const { id } = useParams();
  const queryClient = useQueryClient();
  const { isAuthed, user } = useAuth();
  const requireAuth = useRequireAuth(isAuthed);
  const { showToast, toastNode } = useToast();
  const [showRegistration, setShowRegistration] = useState(false);
  const [email, setEmail] = useState("");
  const [affiliation, setAffiliation] = useState("");
  const [researchInterest, setResearchInterest] = useState("");
  const [attendanceNote, setAttendanceNote] = useState("");
  const databaseId = id?.match(/^db-event-(\d+)$/)?.[1];
  const eventId = Number(databaseId);
  const onlineEvent = canUseApi() && Number.isSafeInteger(eventId) && eventId > 0;
  const databaseQuery = useQuery({
    queryKey: ["event-detail", databaseId],
    queryFn: () => api.events.byId.query({ id: Number(databaseId) }),
    enabled: onlineEvent,
    retry: 1
  });
  const item = databaseQuery.data
    ? mapDatabaseEvent(databaseQuery.data as Parameters<typeof mapDatabaseEvent>[0])
    : databaseId ? undefined : events.find((event) => event.id === id);
  useBrowseRecord("学术活动", id, item?.title, item?.subject);
  const published = onlineEvent && databaseQuery.data?.status === "published";
  const registrationQuery = useQuery({
    queryKey: ["event-registration", eventId, user?.id],
    queryFn: () => api.registrations.byEvent.query({ id: eventId }),
    enabled: published && isAuthed,
    retry: 1
  });
  const now = useEventClock(item?.startsAt, item?.endsAt, item?.registrationDeadline);
  const cutoff = registrationCutoff(item?.startsAt, item?.registrationDeadline);
  const registration = isAuthed ? registrationQuery.data?.registration : null;
  const registrationReady = !isAuthed || (registrationQuery.isSuccess && !registrationQuery.isError);
  const registrationClosed = Boolean(cutoff && now >= cutoff.getTime());
  const started = now >= eventTimestamp(item?.startsAt);
  const ended = item?.status === "已结束" || now >= eventTimestamp(item?.endsAt);
  const full = Boolean(item && item.capacity > 0 && item.attendees >= item.capacity);
  const unavailableReason = !published ? "示例内容暂不支持报名"
    : ended ? "活动已结束" : started ? "活动已开始，报名已截止" : registrationClosed ? "报名已截止"
    : !cutoff ? "报名时间待公布" : full ? "名额已满" : "";
  const canRegister = !unavailableReason && registrationReady && (!registration || registration.status === "cancelled");
  const canCancel = published && now < eventTimestamp(item?.startsAt);
  const enrollMutation = useMutation({
    mutationFn: () => {
      if (!onlineEvent || !isAuthed || !canRegister || !cutoff || Date.now() >= cutoff.getTime()) {
        throw new Error(unavailableReason || "报名状态已变化，请重新读取后再试。");
      }
      return api.registrations.enroll.mutate({
        id: eventId,
        userEmail: email.trim() || undefined,
        note: [
          affiliation.trim() ? `单位/院系：${affiliation.trim()}` : "",
          researchInterest.trim() ? `研究方向：${researchInterest.trim()}` : "",
          attendanceNote.trim() ? `备注：${attendanceNote.trim()}` : ""
        ].filter(Boolean).join("\n") || undefined
      });
    },
    onSuccess: async (result) => {
      queryClient.setQueryData(["event-registration", eventId, user?.id], { registration: { id: result.id, status: "pending", submissionVersion: result.submissionVersion } });
      setShowRegistration(false);
      showToast("报名成功，请等待审核；进度可在个人中心查看");
      await invalidateRegistrationQueries(queryClient);
    },
    onError: (error) => {
      showToast(error.message || "报名失败，请稍后重试。");
      void invalidateRegistrationQueries(queryClient);
    }
  });
  useEffect(() => {
    setShowRegistration(false);
    setEmail(""); setAffiliation(""); setResearchInterest(""); setAttendanceNote("");
    enrollMutation.reset();
  }, [id, user?.id]);

  if (databaseId && !onlineEvent) return <div className="container page-content empty-state" role="status">当前无法读取活动，请联网后重试。</div>;
  if (databaseId && databaseQuery.isPending) return <div className="container page-content empty-state" role="status">正在读取活动详情…</div>;
  if (databaseId && databaseQuery.isError) return <div className="container page-content empty-state">
    <p role="alert">活动暂不可用或读取失败，请重试。</p>
    <button type="button" className="outline-btn" disabled={databaseQuery.isFetching} onClick={() => void databaseQuery.refetch()}>{databaseQuery.isFetching ? "正在读取…" : "重新读取"}</button>
    <Link className="detail-link" to="/events">返回学术活动</Link>
  </div>;
  if (!item) return <div className="container page-content empty-state" role="status">活动不存在</div>;
  const event = item;

  function openRegistration() {
    if (!requireAuth({ returnTo: `/events/${id ?? ""}` })) return;
    if (!canRegister) {
      showToast(unavailableReason || "请先确认当前报名状态。");
      return;
    }
    enrollMutation.reset();
    setShowRegistration(true);
  }

  function submitRegistration(formEvent: FormEvent) {
    formEvent.preventDefault();
    if (!requireAuth({ returnTo: `/events/${id ?? ""}` })) return;
    if (!enrollMutation.isPending) enrollMutation.mutate();
  }

  return (
    <>
      <section className="simple-hero event-detail-hero">
        <div className="container"><span>EVENT DETAIL</span><h1>{event.title}</h1><p>{event.type} · {event.subject}</p></div>
      </section>
      <section className="container page-content event-detail-page attendee-detail-page">
        <Link className="detail-link" to={`/events?subject=${event.subject}&type=${event.type}`}>← 返回筛选结果</Link>
        {toastNode}
        <div className="event-detail-layout">
          <div>
            <div className="detail-section"><b>活动介绍</b><p>{event.summary}</p></div>
            <div className="detail-section">
              <b>主办与参与信息</b>
              <dl className="event-source-list">
                <div><dt>主办机构</dt><dd>{event.organizer ?? "以官方通知为准"}</dd></div>
                {event.coOrganizer ? <div><dt>承办 / 协办</dt><dd>{event.coOrganizer}</dd></div> : null}
                <div><dt>参与方式</dt><dd>{event.participationNotes ?? "请查看官方通知"}</dd></div>
                <div><dt>费用说明</dt><dd>{event.feeInfo ?? "以官方通知为准"}</dd></div>
                <div><dt>联系渠道</dt><dd>{event.contactInfo ?? "请通过活动官网联系主办方"}</dd></div>
              </dl>
              <div className="event-official-actions" aria-label="活动官方入口">
                {event.officialUrl ? <a className="btn" href={event.officialUrl} target="_blank" rel="noreferrer">活动官网</a> : null}
                {event.noticeUrl ? <a className="btn" href={event.noticeUrl} target="_blank" rel="noreferrer">官方通知</a> : null}
                {event.registrationUrl ? <a className="btn" href={event.registrationUrl} target="_blank" rel="noreferrer">外部报名入口</a> : null}
                {event.materialsUrl ? <a className="btn" href={event.materialsUrl} target="_blank" rel="noreferrer">活动材料</a> : null}
              </div>
              {event.metadataVerifiedAt ? <small className="metadata-note">平台最近核验：{new Date(event.metadataVerifiedAt).toLocaleDateString("zh-CN")}</small> : null}
            </div>
            <div className="detail-section">
              <b>时间与地点</b>
              <div className="event-facts">
                <span><small>活动时间（北京时间）</small><b>{event.startsAt ? formatEventTime(event.startsAt) : event.date}{event.endsAt ? ` 至 ${formatEventTime(event.endsAt)}` : ""}</b></span>
                <span><small>活动地点</small><b>{event.location}</b></span>
                <span><small>报名进度</small><b>{event.capacity === 0 ? `${event.attendees} 人已报名 · 名额不限` : `${event.attendees} / ${event.capacity} 人`}</b></span>
                <span><small>当前状态</small><b>{event.status}</b></span>
                {cutoff ? <span><small>报名截止（北京时间）</small><b>{formatEventTime(cutoff)}</b></span> : null}
              </div>
            </div>
            <div className="detail-section">
              <b>活动安排</b>
              {event.agenda?.length ? <ol className="event-agenda">{event.agenda.map((line, index) => <li key={`${index}-${line}`}><time>{String(index + 1).padStart(2, "0")}</time><span>{line}</span></li>)}</ol> : <p className="metadata-note">详细日程尚未由主办方发布，请以官方通知为准。</p>}
            </div>
            {event.type === "学术竞赛" ? (
              <div className="detail-section competition-detail-section">
                <b>竞赛规则与提交</b>
                <dl className="event-source-list">
                  <div><dt>参赛资格</dt><dd>{event.eligibility ?? "请以竞赛官方通知为准"}</dd></div>
                  <div><dt>组队规则</dt><dd>{event.teamRules ?? "请以竞赛官方通知为准"}</dd></div>
                  <div><dt>作品提交要求</dt><dd>{event.submissionRequirements ?? "请以竞赛官方通知为准"}</dd></div>
                  <div><dt>异议与申诉</dt><dd>{event.appealProcess ?? "请通过主办方官方渠道咨询"}</dd></div>
                </dl>
                {event.competitionTracks?.length ? <div><h4>赛道设置</h4><ul className="event-guest-list">{event.competitionTracks.map((line) => <li key={line}>{line}</li>)}</ul></div> : null}
                {event.competitionSchedule?.length ? <div><h4>竞赛赛程</h4><ol className="event-agenda">{event.competitionSchedule.map((line, index) => <li key={`${index}-${line}`}><time>{String(index + 1).padStart(2, "0")}</time><span>{line}</span></li>)}</ol></div> : null}
                {event.judgingCriteria?.length ? <div><h4>评审标准</h4><ul className="event-guest-list">{event.judgingCriteria.map((line) => <li key={line}>{line}</li>)}</ul></div> : null}
                {event.awards?.length ? <div><h4>奖项设置</h4><ul className="event-guest-list">{event.awards.map((line) => <li key={line}>{line}</li>)}</ul></div> : null}
              </div>
            ) : null}
            {event.type === "学术沙龙" ? (
              <div className="detail-section salon-detail-section">
                <b>沙龙主题与参与方式</b>
                <dl className="event-source-list">
                  <div><dt>讨论主题</dt><dd>{event.salonTheme ?? "请以沙龙官方通知为准"}</dd></div>
                  <div><dt>小规模交流</dt><dd>{event.salonCapacityNote ?? "请以主办方名额与候补规则为准"}</dd></div>
                  {event.salonExchangeRecordSummary ? <div><dt>交流记录摘要</dt><dd>{event.salonExchangeRecordSummary}</dd></div> : null}
                </dl>
                {event.salonFacilitators?.length ? <div><h4>引导人</h4><ul className="event-guest-list">{event.salonFacilitators.map((line) => <li key={line}>{line}</li>)}</ul></div> : null}
                {event.salonDiscussionRules?.length ? <div><h4>讨论规则</h4><ul className="event-guest-list">{event.salonDiscussionRules.map((line) => <li key={line}>{line}</li>)}</ul></div> : null}
                {event.salonDiscussionPrompts?.length ? <div><h4>讨论问题</h4><ol className="event-agenda">{event.salonDiscussionPrompts.map((line, index) => <li key={`${index}-${line}`}><time>{String(index + 1).padStart(2, "0")}</time><span>{line}</span></li>)}</ol></div> : null}
                {event.salonPreReadingItems?.length ? <div><h4>预读材料</h4><ul className="event-guest-list">{event.salonPreReadingItems.map((item) => <li key={`${item.officialUrl}-${item.title}`}><a className="detail-link" href={item.officialUrl} target="_blank" rel="noreferrer">{item.title}</a><span> · {item.sourceName} · {item.access === "open" ? "开放访问" : item.access === "restricted" ? "受限访问" : "访问条件待核验"}</span></li>)}</ul></div> : null}
                {event.salonExchangeRecordUrl ? <a className="btn" href={event.salonExchangeRecordUrl} target="_blank" rel="noreferrer">查看官方交流记录</a> : null}
              </div>
            ) : null}
            {event.type === "学术论坛" ? (
              <div className="detail-section forum-detail-section">
                <b>论坛主旨与议程结构</b>
                <dl className="event-source-list">
                  <div><dt>论坛主题</dt><dd>{event.forumTheme ?? "请以论坛官方通知为准"}</dd></div>
                  <div><dt>论坛主旨</dt><dd>{event.forumKeynote ?? "请以主办方最新说明为准"}</dd></div>
                  <div><dt>参会对象</dt><dd>{event.forumAudience ?? "请以报名通知为准"}</dd></div>
                  <div><dt>容量与候补</dt><dd>{event.forumCapacityNote ?? "请以主办方名额安排为准"}</dd></div>
                  <div><dt>报名说明</dt><dd>{event.forumRegistrationNotes ?? "请通过官方报名入口核验"}</dd></div>
                  {event.forumOutcomeSummary ? <div><dt>论坛成果</dt><dd>{event.forumOutcomeSummary}</dd></div> : null}
                </dl>
                {event.forumModerators?.length ? <div><h4>主持人</h4><ul className="event-guest-list">{event.forumModerators.map((line) => <li key={line}>{line}</li>)}</ul></div> : null}
                {event.forumSpeakers?.length ? <div><h4>演讲嘉宾</h4><ul className="event-guest-list">{event.forumSpeakers.map((speaker) => <li key={`${speaker.name}-${speaker.institution}-${speaker.role}`}><b>{speaker.name}</b><span> · {speaker.institution} · {speaker.role}</span></li>)}</ul></div> : null}
                {event.forumSessions?.length ? <div><h4>主论坛 / 分论坛</h4><ol className="event-agenda">{event.forumSessions.map((session, index) => <li key={`${session.title}-${session.startsAt}`}><time>{String(index + 1).padStart(2, "0")}</time><span><b>{session.kind === "main" ? "主论坛" : "分论坛"} · {session.title}</b><br />{session.startsAt} · 主持：{session.moderator}<br />议题：{session.topics.join("；")}</span></li>)}</ol></div> : null}
                {event.forumInteractionRules?.length ? <div><h4>提问与互动规则</h4><ul className="event-guest-list">{event.forumInteractionRules.map((line) => <li key={line}>{line}</li>)}</ul></div> : null}
                {event.forumResourceLinks?.length ? <div><h4>官方材料、直播、回放与成果</h4><ul className="event-guest-list">{event.forumResourceLinks.map((item) => <li key={`${item.officialUrl}-${item.kind}`}><a className="detail-link" href={item.officialUrl} target="_blank" rel="noreferrer">{item.title}</a><span> · {item.kind === "material" ? "材料" : item.kind === "livestream" ? "直播" : item.kind === "replay" ? "回放" : "成果"} · {item.access === "open" ? "开放访问" : item.access === "restricted" ? "受限访问" : "访问条件待核验"}</span></li>)}</ul></div> : null}
              </div>
            ) : null}
            {event.type === "学术研讨会" ? (
              <div className="detail-section seminar-detail-section">
                <b>研讨问题与参与方式</b>
                <dl className="event-source-list">
                  <div><dt>参与方式</dt><dd>{event.seminarParticipationMode === "open" ? "开放参加" : event.seminarParticipationMode === "invitation" ? "定向邀请" : "申请审核"}</dd></div>
                  <div><dt>参与者条件</dt><dd>{event.seminarParticipantCriteria ?? "请以主办方研讨会通知为准"}</dd></div>
                  <div><dt>记录与公开政策</dt><dd>{event.seminarDocumentationPolicy ?? "请以主办方授权说明为准"}</dd></div>
                  {event.seminarMinutesSummary ? <div><dt>会议纪要摘要</dt><dd>{event.seminarMinutesSummary}</dd></div> : null}
                </dl>
                {event.seminarResearchQuestions?.length ? <div><h4>研究问题</h4><ol className="event-agenda">{event.seminarResearchQuestions.map((line, index) => <li key={`${index}-${line}`}><time>{String(index + 1).padStart(2, "0")}</time><span>{line}</span></li>)}</ol></div> : null}
                {event.seminarContributors?.length ? <div><h4>研讨贡献者</h4><ul className="event-guest-list">{event.seminarContributors.map((person) => <li key={`${person.name}-${person.institution}-${person.role}`}><b>{person.name}</b><span> · {person.institution} · {person.role === "chair" ? "主持" : person.role === "presenter" ? "报告" : person.role === "discussant" ? "评议" : "记录"}</span></li>)}</ul></div> : null}
                {event.seminarPreReadingItems?.length ? <div><h4>预读材料</h4><ul className="event-guest-list">{event.seminarPreReadingItems.map((item) => <li key={`${item.officialLandingUrl}-${item.title}`}><a className="detail-link" href={item.officialLandingUrl} target="_blank" rel="noreferrer">{item.title}</a><span> · {item.sourceName} · {item.access === "open" ? "开放访问" : item.access === "registered" ? "报名后访问" : item.access === "invited" ? "受邀者访问" : "按需申请"}</span></li>)}</ul></div> : null}
                {event.seminarAgendaItems?.length ? <div><h4>研讨议程</h4><ol className="event-agenda">{event.seminarAgendaItems.map((item, index) => <li key={`${item.startsAt}-${item.title}`}><time>{String(index + 1).padStart(2, "0")}</time><span><b>{item.phase === "framing" ? "问题界定" : item.phase === "presentation" ? "专题报告" : item.phase === "commentary" ? "学术评议" : item.phase === "discussion" ? "集中讨论" : "总结与后续"} · {item.title}</b><br />{new Date(item.startsAt).toLocaleString("zh-CN")} · {item.durationMinutes} 分钟 · 负责人：{item.lead}</span></li>)}</ol></div> : null}
                {event.seminarDiscussionRules?.length ? <div><h4>讨论规则</h4><ul className="event-guest-list">{event.seminarDiscussionRules.map((line) => <li key={line}>{line}</li>)}</ul></div> : null}
                {event.seminarConsensusItems?.length ? <div><h4>共识、开放问题与后续</h4><ul className="event-guest-list">{event.seminarConsensusItems.map((item) => <li key={`${item.kind}-${item.statement}`}><b>{item.kind === "consensus" ? "形成共识" : item.kind === "open_question" ? "开放问题" : "后续行动"}</b><span> · {item.statement}{item.owner ? ` · 负责人：${item.owner}` : ""}</span></li>)}</ul></div> : null}
                {event.seminarMinutesUrl ? <a className="btn" href={event.seminarMinutesUrl} target="_blank" rel="noreferrer">查看官方会议纪要</a> : null}
              </div>
            ) : null}
            {event.type === "工作坊" ? (
              <div className="detail-section workshop-detail-section">
                <b>学习目标与课前准备</b>
                <dl className="event-source-list">
                  <div><dt>适合程度</dt><dd>{event.workshopAudienceLevel === "beginner" ? "入门" : event.workshopAudienceLevel === "intermediate" ? "进阶" : event.workshopAudienceLevel === "advanced" ? "高级" : event.workshopAudienceLevel === "mixed" ? "混合程度" : "待主办方核验"}</dd></div>
                  <div><dt>先修要求</dt><dd>{event.workshopPrerequisites ?? "请以主办方工作坊通知为准"}</dd></div>
                  {event.workshopOutcomeSummary ? <div><dt>实际成果摘要</dt><dd>{event.workshopOutcomeSummary}</dd></div> : null}
                </dl>
                {event.workshopLearningObjectives?.length ? <div><h4>学习目标</h4><ol className="event-agenda">{event.workshopLearningObjectives.map((line, index) => <li key={`${index}-${line}`}><time>{String(index + 1).padStart(2, "0")}</time><span>{line}</span></li>)}</ol></div> : null}
                {event.workshopInstructors?.length ? <div><h4>讲师与助教</h4><ul className="event-guest-list">{event.workshopInstructors.map((person) => <li key={`${person.name}-${person.institution}-${person.role}`}><b>{person.name}</b><span> · {person.institution} · {person.role === "instructor" ? "讲师" : "助教"} · {person.expertise}</span></li>)}</ul></div> : null}
                {event.workshopSetupItems?.length ? <div><h4>设备、软件与账号准备</h4><ul className="event-guest-list">{event.workshopSetupItems.map((item) => <li key={`${item.kind}-${item.name}`}><b>{item.name}</b><span> · {item.kind === "hardware" ? "设备" : item.kind === "software" ? "软件" : item.kind === "account" ? "账号" : "数据集"} · {item.requirement === "required" ? "必须准备" : item.requirement === "recommended" ? "建议准备" : "现场提供"}{item.platforms?.length ? ` · ${item.platforms.join(" / ")}` : ""}{item.note ? ` · ${item.note}` : ""}</span>{item.setupUrl ? <> · <a className="detail-link" href={item.setupUrl} target="_blank" rel="noreferrer">配置说明</a></> : null}</li>)}</ul></div> : null}
                {event.workshopHandsOnTasks?.length ? <div><h4>现场动手任务</h4><ol className="event-agenda">{event.workshopHandsOnTasks.map((task, index) => <li key={`${task.title}-${index}`}><time>{String(index + 1).padStart(2, "0")}</time><span><b>{task.title}</b><br />{task.mode === "guided" ? "讲师带练" : task.mode === "individual" ? "个人练习" : task.mode === "pair" ? "两人协作" : "小组协作"} · {task.durationMinutes} 分钟<br />预期产出：{task.expectedOutput}</span></li>)}</ol></div> : null}
                {event.workshopMaterials?.length ? <div><h4>官方材料包</h4><ul className="event-guest-list">{event.workshopMaterials.map((item) => <li key={`${item.officialUrl}-${item.kind}`}><a className="detail-link" href={item.officialUrl} target="_blank" rel="noreferrer">{item.title}</a><span> · {item.kind === "setup" ? "安装配置" : item.kind === "lesson" ? "课程讲义" : item.kind === "dataset" ? "数据集" : item.kind === "code" ? "代码" : item.kind === "slides" ? "课件" : item.kind === "template" ? "模板" : "参考资料"} · {item.access === "open" ? "开放访问" : item.access === "registered" ? "报名后访问" : item.access === "institution" ? "机构用户访问" : "按需申请"}</span></li>)}</ul></div> : null}
                {event.workshopExpectedOutputs?.length ? <div><h4>学员预期成果</h4><ul className="event-guest-list">{event.workshopExpectedOutputs.map((line) => <li key={line}>{line}</li>)}</ul></div> : null}
                {event.workshopOutcomeUrl ? <a className="btn" href={event.workshopOutcomeUrl} target="_blank" rel="noreferrer">查看官方成果</a> : null}
              </div>
            ) : null}
            {event.sourceName || event.sourceUrl || event.rightsNote ? (
              <div className="detail-section">
                <b>来源与权利说明</b>
                <dl className="event-source-list">
                  {event.sourceName ? <div><dt>信息来源</dt><dd>{event.sourceName}</dd></div> : null}
                  {event.sourceUrl ? <div><dt>来源入口</dt><dd><a className="detail-link" href={event.sourceUrl} target="_blank" rel="noreferrer">查看官方来源</a></dd></div> : null}
                  {event.rightsNote ? <div><dt>访问与权利</dt><dd>{event.rightsNote}</dd></div> : null}
                </dl>
              </div>
            ) : null}
            {event.guests?.length ? <div className="detail-section"><b>嘉宾 / 评委 / 主讲人</b><ul className="event-guest-list">{event.guests.map((guest) => <li key={guest}>{guest}</li>)}</ul></div> : null}
            {event.changeNotice ? <div className="detail-section event-change-notice" role="status"><b>活动变更通知</b><p>{event.changeNotice}</p></div> : null}
          </div>
          <aside className="event-registration-card">
            <span className={`chip ${event.status === "报名中" ? "blue" : ""}`}>{event.status}</span>
            <h3>报名参加本次活动</h3>
            <p>报名提交后由管理员审核，审核结果可在个人中心查看。</p>
            {event.capacity > 0 ? <>
              <progress aria-label="活动报名人数" max={event.capacity} value={Math.min(event.attendees, event.capacity)} />
              <small>剩余 {Math.max(event.capacity - event.attendees, 0)} 个名额</small>
            </> : <small>名额不限 · {event.attendees} 人已报名</small>}
            {published && isAuthed && registrationQuery.isPending ? <p role="status">正在读取报名状态…</p> : null}
            {published && isAuthed && registrationQuery.isError ? <div className="attendee-feedback">
              <p className="attendee-error" role="alert">报名状态读取失败，请重试后报名。</p>
              <button type="button" className="outline-btn" disabled={registrationQuery.isFetching} onClick={() => void registrationQuery.refetch()}>{registrationQuery.isFetching ? "正在读取…" : "重新读取报名状态"}</button>
            </div> : null}
            {registrationReady && registration ? <div className="attendee-feedback">
              <p role="status">我的报名：<span className={`attendee-status attendee-status--${registration.status}`}>{registrationLabels[registration.status]}</span></p>
              {registration.status === "rejected" ? <>
                <p>本次报名未通过审核，如有疑问请联系主办方。</p>
                {registration.reviewNote ? <div className="attendee-review-note"><b>审核说明</b><p>{registration.reviewNote}</p></div> : null}
              </> : null}
              {registration.reviewedAt ? <small>处理时间：{new Date(registration.reviewedAt).toLocaleString("zh-CN")}</small> : null}
              {registration.status === "cancelled" ? <p>报名已取消，报名开放期间可重新提交审核。</p> : null}
              <Link className="detail-link" to="/profile?tab=报名活动">查看我的报名</Link>
            </div> : null}
            {!registration || registration.status === "cancelled" ? <button type="button" className="btn primary full" disabled={!canRegister || enrollMutation.isPending} onClick={openRegistration}>
              {unavailableReason || (!registrationReady ? "报名状态待确认" : !isAuthed ? "登录后报名" : registration?.status === "cancelled" ? "重新报名" : "立即报名")}
            </button> : null}
            {registration && registration.status !== "cancelled" && unavailableReason ? <p>{unavailableReason}</p> : null}
            <div className="attendee-actions">
              {registrationReady && registration && (registration.status === "pending" || registration.status === "approved") ? <CancelRegistrationButton registrationId={registration.id} submissionVersion={registration.submissionVersion} eventTitle={event.title} canCancel={canCancel} /> : null}
              <EventCalendarButton key={eventId} eventId={eventId} published={published} />
            </div>
            {registrationReady && registration && (registration.status === "pending" || registration.status === "approved") && !canCancel ? <p>当前报名不可取消。</p> : null}
          </aside>
        </div>
      </section>
      <ResponsiveFormDialog
        open={showRegistration}
        title="活动报名"
        description={`报名人：${user?.name ?? "当前用户"}。标有“必填”的信息将用于活动审核和通知。`}
        onClose={() => setShowRegistration(false)}
        dismissible={!enrollMutation.isPending}
        onSubmit={submitRegistration}
        formClassName="admin-form-preview event-registration-form"
        testId="event-registration-dialog"
        actions={(
          <>
            <button type="button" className="outline-btn" disabled={enrollMutation.isPending} onClick={() => setShowRegistration(false)}>取消</button>
            <button className="btn primary" disabled={enrollMutation.isPending || !canRegister} aria-busy={enrollMutation.isPending}>{enrollMutation.isPending ? "正在提交…" : "提交报名"}</button>
          </>
        )}
      >
            {enrollMutation.isError ? <p className="attendee-error" role="alert">{enrollMutation.error.message || "报名失败，请稍后重试。"}</p> : null}
            {!canRegister && !enrollMutation.isPending ? <p className="attendee-error" role="alert">{unavailableReason || "报名状态已变化，请关闭后查看最新状态。"}</p> : null}
            <div className="form-grid">
              <label>联系邮箱（必填）<input required type="email" maxLength={160} value={email} onChange={(event) => setEmail(event.target.value)} placeholder="name@university.edu.cn" /></label>
              <label>学校 / 院系（必填）<input required maxLength={300} value={affiliation} onChange={(event) => setAffiliation(event.target.value)} /></label>
              <label>研究方向<input maxLength={300} value={researchInterest} onChange={(event) => setResearchInterest(event.target.value)} /></label>
            </div>
            <label>参会说明<textarea rows={4} maxLength={1200} value={attendanceNote} onChange={(event) => setAttendanceNote(event.target.value)} placeholder="可填写参会需求、问题或无障碍支持需求" /></label>
            <label className="registration-consent"><input required type="checkbox" onInvalid={(event) => { event.preventDefault(); showToast("请先勾选确认信息真实的选项"); }} /> 我确认信息真实，并同意平台将其用于本次活动审核和通知。</label>
      </ResponsiveFormDialog>
    </>
  );
}
