import { FormEvent, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { subjects } from "@/lib/constants";
import { AdminPagination } from "@/components/common/AdminPagination";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import {
  FRONTIER_PUBLISHED_AT_MIN as EVENT_TIME_MIN,
  FRONTIER_PUBLISHED_AT_MAX as EVENT_TIME_MAX,
  frontierPublishedAtInput as beijingDateTimeInput,
  parseFrontierPublishedAt as parseBeijingDateTime
} from "@/lib/frontierPublishedAt";

const eventTypes = [
  ["conference", "学术会议"],
  ["competition", "学术竞赛"],
  ["salon", "学术沙龙"],
  ["forum", "学术论坛"],
  ["seminar", "学术研讨会"],
  ["workshop", "工作坊"]
] as const;
const statusLabels: Record<string, string> = {
  draft: "草稿",
  pending: "待审核",
  published: "已发布",
  rejected: "已驳回",
  archived: "已归档"
};
const registrationStatusLabels: Record<string, string> = {
  pending: "待审核",
  approved: "已通过",
  rejected: "已驳回",
  cancelled: "已取消"
};

type EventType = (typeof eventTypes)[number][0];
type EventStatus = "draft" | "pending" | "published" | "rejected" | "archived";
type ManagementTab = "events" | "registrations";
const scheduleLabels = {
  startsAt: "开始时间（北京时间）",
  endsAt: "结束时间（北京时间，可选）",
  registrationDeadline: "报名截止时间（北京时间）"
} as const;
type ScheduleField = keyof typeof scheduleLabels;
type ScheduleDates = { startsAt: Date; endsAt: Date | null; registrationDeadline: Date };
const emptySchedule = { startsAt: "", endsAt: "", registrationDeadline: "" };

export function AdminEvents() {
  const { toast, toastNode } = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<ManagementTab>("events");
  // 真分页（之前写死 pageSize:100 无分页控件）；筛选或搜索变化时回到第 1 页
  const PAGE_SIZE = 30;
  const [page, setPage] = useState(1);
  const [typeFilter, setTypeFilterRaw] = useState<EventType | "all">("all");
  const setTypeFilter = (v: EventType | "all") => { setTypeFilterRaw(v); setPage(1); };
  const [keyword, setKeywordRaw] = useState("");
  // 搜索词变化后旧页码可能超出结果范围，统一回到第 1 页
  const setKeyword = (v: string) => { setKeywordRaw(v); setPage(1); };
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: number; title: string } | null>(null);
  const [pendingRegistrationReject, setPendingRegistrationReject] = useState<{
    id: number;
    submissionVersion: number;
    eventTitle: string;
  } | null>(null);
  const [registrationRejectReason, setRegistrationRejectReason] = useState("");
  const [title, setTitle] = useState("");
  const [subject, setSubject] = useState<(typeof subjects)[number]>("交叉学科");
  const [eventType, setEventType] = useState<EventType>("forum");
  const [schedule, setSchedule] = useState(emptySchedule);
  const [scheduleErrors, setScheduleErrors] = useState<Partial<Record<ScheduleField, string>>>({});
  const scheduleRefs = useRef<Partial<Record<ScheduleField, HTMLInputElement | null>>>({});
  const [location, setLocation] = useState("高校报告厅");
  const [organizer, setOrganizer] = useState("高校图书馆学科服务部");
  const [coOrganizer, setCoOrganizer] = useState("");
  const [capacity, setCapacity] = useState(200);
  const [coverImage, setCoverImage] = useState("");
  const [officialUrl, setOfficialUrl] = useState("");
  const [noticeUrl, setNoticeUrl] = useState("");
  const [registrationUrl, setRegistrationUrl] = useState("");
  const [materialsUrl, setMaterialsUrl] = useState("");
  const [agenda, setAgenda] = useState("");
  const [guests, setGuests] = useState("");
  const [participationNotes, setParticipationNotes] = useState("");
  const [feeInfo, setFeeInfo] = useState("");
  const [contactInfo, setContactInfo] = useState("");
  const [changeNotice, setChangeNotice] = useState("");
  const [competitionTracks, setCompetitionTracks] = useState("");
  const [eligibility, setEligibility] = useState("");
  const [teamRules, setTeamRules] = useState("");
  const [competitionSchedule, setCompetitionSchedule] = useState("");
  const [submissionRequirements, setSubmissionRequirements] = useState("");
  const [judgingCriteria, setJudgingCriteria] = useState("");
  const [awards, setAwards] = useState("");
  const [appealProcess, setAppealProcess] = useState("");
  const [salonTheme, setSalonTheme] = useState("");
  const [salonFacilitators, setSalonFacilitators] = useState("");
  const [salonCapacityNote, setSalonCapacityNote] = useState("");
  const [salonDiscussionRules, setSalonDiscussionRules] = useState("");
  const [salonPreReadingItems, setSalonPreReadingItems] = useState("");
  const [salonDiscussionPrompts, setSalonDiscussionPrompts] = useState("");
  const [salonExchangeRecordSummary, setSalonExchangeRecordSummary] = useState("");
  const [salonExchangeRecordUrl, setSalonExchangeRecordUrl] = useState("");
  const [forumTheme, setForumTheme] = useState("");
  const [forumKeynote, setForumKeynote] = useState("");
  const [forumModerators, setForumModerators] = useState("");
  const [forumSpeakers, setForumSpeakers] = useState("");
  const [forumSessions, setForumSessions] = useState("");
  const [forumAudience, setForumAudience] = useState("");
  const [forumCapacityNote, setForumCapacityNote] = useState("");
  const [forumRegistrationNotes, setForumRegistrationNotes] = useState("");
  const [forumInteractionRules, setForumInteractionRules] = useState("");
  const [forumResourceLinks, setForumResourceLinks] = useState("");
  const [forumOutcomeSummary, setForumOutcomeSummary] = useState("");
  const [seminarResearchQuestions, setSeminarResearchQuestions] = useState("");
  const [seminarParticipationMode, setSeminarParticipationMode] = useState<"open" | "application" | "invitation">("application");
  const [seminarParticipantCriteria, setSeminarParticipantCriteria] = useState("");
  const [seminarContributors, setSeminarContributors] = useState("");
  const [seminarPreReadingItems, setSeminarPreReadingItems] = useState("");
  const [seminarAgendaItems, setSeminarAgendaItems] = useState("");
  const [seminarDiscussionRules, setSeminarDiscussionRules] = useState("");
  const [seminarDocumentationPolicy, setSeminarDocumentationPolicy] = useState("");
  const [seminarMinutesSummary, setSeminarMinutesSummary] = useState("");
  const [seminarMinutesUrl, setSeminarMinutesUrl] = useState("");
  const [seminarConsensusItems, setSeminarConsensusItems] = useState("");
  const [workshopLearningObjectives, setWorkshopLearningObjectives] = useState("");
  const [workshopAudienceLevel, setWorkshopAudienceLevel] = useState<"beginner" | "intermediate" | "advanced" | "mixed">("beginner");
  const [workshopPrerequisites, setWorkshopPrerequisites] = useState("");
  const [workshopInstructors, setWorkshopInstructors] = useState("");
  const [workshopSetupItems, setWorkshopSetupItems] = useState("");
  const [workshopHandsOnTasks, setWorkshopHandsOnTasks] = useState("");
  const [workshopMaterials, setWorkshopMaterials] = useState("");
  const [workshopExpectedOutputs, setWorkshopExpectedOutputs] = useState("");
  const [workshopOutcomeSummary, setWorkshopOutcomeSummary] = useState("");
  const [workshopOutcomeUrl, setWorkshopOutcomeUrl] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [rightsNote, setRightsNote] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<EventStatus>("published");

  const query = useQuery({
    queryKey: ["admin-events", typeFilter, keyword, page],
    queryFn: () => api.events.adminList.query({
      keyword: keyword || undefined,
      type: typeFilter === "all" ? undefined : typeFilter,
      page,
      pageSize: PAGE_SIZE
    }),
    refetchInterval: 30_000,   // 30 秒自动对齐数据库
    enabled: canUseApi(),
    retry: 1
  });
  const registrationsQuery = useQuery({
    queryKey: ["admin-registrations"],
    queryFn: () => api.registrations.list.query(),
    // 常开加载：tab 角标数字要在切换前就真实可见，因此不再限定当前 tab
    enabled: canUseApi(),
    refetchInterval: 30_000,
    retry: 1
  });

  const rows = useMemo(() => {
    // 只展示服务端数据，不再有演示数据兜底
    return (query.data?.items ?? []).map((item) => ({
      id: Number(item.id),
      title: item.title,
      subject: item.subject,
      eventType: item.eventType,
      type: eventTypes.find(([value]) => value === item.eventType)?.[1] ?? item.eventType,
      startsAt: beijingDateTimeInput(item.startsAt),
      endsAt: beijingDateTimeInput(item.endsAt),
      status: item.status as EventStatus,
      location: item.location,
      organizer: item.organizer ?? "",
      coOrganizer: item.coOrganizer ?? "",
      capacity: item.capacity,
      registrationCount: item.registrationCount,
      coverImage: item.coverImage ?? "",
      officialUrl: item.officialUrl ?? "",
      noticeUrl: item.noticeUrl ?? "",
      registrationUrl: item.registrationUrl ?? "",
      materialsUrl: item.materialsUrl ?? "",
      registrationDeadline: beijingDateTimeInput(item.registrationDeadline),
      agenda: Array.isArray(item.agenda) ? item.agenda.filter((line): line is string => typeof line === "string").join("\n") : "",
      guests: Array.isArray(item.guests) ? item.guests.filter((line): line is string => typeof line === "string").join("\n") : "",
      participationNotes: item.participationNotes ?? "",
      feeInfo: item.feeInfo ?? "",
      contactInfo: item.contactInfo ?? "",
      changeNotice: item.changeNotice ?? "",
      competitionTracks: Array.isArray(item.competitionTracks) ? item.competitionTracks.filter((line): line is string => typeof line === "string").join("\n") : "",
      eligibility: item.eligibility ?? "",
      teamRules: item.teamRules ?? "",
      competitionSchedule: Array.isArray(item.competitionSchedule) ? item.competitionSchedule.filter((line): line is string => typeof line === "string").join("\n") : "",
      submissionRequirements: item.submissionRequirements ?? "",
      judgingCriteria: Array.isArray(item.judgingCriteria) ? item.judgingCriteria.filter((line): line is string => typeof line === "string").join("\n") : "",
      awards: Array.isArray(item.awards) ? item.awards.filter((line): line is string => typeof line === "string").join("\n") : "",
      appealProcess: item.appealProcess ?? "",
      salonTheme: item.salonTheme ?? "",
      salonFacilitators: Array.isArray(item.salonFacilitators) ? item.salonFacilitators.filter((line): line is string => typeof line === "string").join("\n") : "",
      salonCapacityNote: item.salonCapacityNote ?? "",
      salonDiscussionRules: Array.isArray(item.salonDiscussionRules) ? item.salonDiscussionRules.filter((line): line is string => typeof line === "string").join("\n") : "",
      salonPreReadingItems: Array.isArray(item.salonPreReadingItems) ? item.salonPreReadingItems.map((entry) => `${entry.title} | ${entry.sourceName} | ${entry.officialUrl} | ${entry.access}`).join("\n") : "",
      salonDiscussionPrompts: Array.isArray(item.salonDiscussionPrompts) ? item.salonDiscussionPrompts.filter((line): line is string => typeof line === "string").join("\n") : "",
      salonExchangeRecordSummary: item.salonExchangeRecordSummary ?? "",
      salonExchangeRecordUrl: item.salonExchangeRecordUrl ?? "",
      forumTheme: item.forumTheme ?? "",
      forumKeynote: item.forumKeynote ?? "",
      forumModerators: Array.isArray(item.forumModerators) ? item.forumModerators.filter((line): line is string => typeof line === "string").join("\n") : "",
      forumSpeakers: Array.isArray(item.forumSpeakers) ? item.forumSpeakers.map((entry) => `${entry.name} | ${entry.institution} | ${entry.role}`).join("\n") : "",
      forumSessions: Array.isArray(item.forumSessions) ? item.forumSessions.map((entry) => `${entry.title} | ${entry.kind} | ${entry.moderator} | ${entry.startsAt} | ${entry.topics.join("；")}`).join("\n") : "",
      forumAudience: item.forumAudience ?? "",
      forumCapacityNote: item.forumCapacityNote ?? "",
      forumRegistrationNotes: item.forumRegistrationNotes ?? "",
      forumInteractionRules: Array.isArray(item.forumInteractionRules) ? item.forumInteractionRules.filter((line): line is string => typeof line === "string").join("\n") : "",
      forumResourceLinks: Array.isArray(item.forumResourceLinks) ? item.forumResourceLinks.map((entry) => `${entry.title} | ${entry.kind} | ${entry.officialUrl} | ${entry.access}`).join("\n") : "",
      forumOutcomeSummary: item.forumOutcomeSummary ?? "",
      seminarResearchQuestions: Array.isArray(item.seminarResearchQuestions) ? item.seminarResearchQuestions.filter((line): line is string => typeof line === "string").join("\n") : "",
      seminarParticipationMode: item.seminarParticipationMode ?? "application",
      seminarParticipantCriteria: item.seminarParticipantCriteria ?? "",
      seminarContributors: Array.isArray(item.seminarContributors) ? item.seminarContributors.map((entry) => `${entry.name} | ${entry.institution} | ${entry.role}`).join("\n") : "",
      seminarPreReadingItems: Array.isArray(item.seminarPreReadingItems) ? item.seminarPreReadingItems.map((entry) => `${entry.title} | ${entry.sourceName} | ${entry.officialLandingUrl} | ${entry.access}`).join("\n") : "",
      seminarAgendaItems: Array.isArray(item.seminarAgendaItems) ? item.seminarAgendaItems.map((entry) => `${entry.title} | ${entry.phase} | ${entry.lead} | ${entry.startsAt} | ${entry.durationMinutes}`).join("\n") : "",
      seminarDiscussionRules: Array.isArray(item.seminarDiscussionRules) ? item.seminarDiscussionRules.filter((line): line is string => typeof line === "string").join("\n") : "",
      seminarDocumentationPolicy: item.seminarDocumentationPolicy ?? "",
      seminarMinutesSummary: item.seminarMinutesSummary ?? "",
      seminarMinutesUrl: item.seminarMinutesUrl ?? "",
      seminarConsensusItems: Array.isArray(item.seminarConsensusItems) ? item.seminarConsensusItems.map((entry) => `${entry.kind} | ${entry.statement} | ${entry.owner ?? ""}`).join("\n") : "",
      workshopLearningObjectives: Array.isArray(item.workshopLearningObjectives) ? item.workshopLearningObjectives.filter((line): line is string => typeof line === "string").join("\n") : "",
      workshopAudienceLevel: item.workshopAudienceLevel ?? "beginner",
      workshopPrerequisites: item.workshopPrerequisites ?? "",
      workshopInstructors: Array.isArray(item.workshopInstructors) ? item.workshopInstructors.map((entry) => `${entry.name} | ${entry.institution} | ${entry.role} | ${entry.expertise}`).join("\n") : "",
      workshopSetupItems: Array.isArray(item.workshopSetupItems) ? item.workshopSetupItems.map((entry) => `${entry.name} | ${entry.kind} | ${entry.requirement} | ${entry.platforms?.join("；") ?? ""} | ${entry.setupUrl ?? ""} | ${entry.note ?? ""}`).join("\n") : "",
      workshopHandsOnTasks: Array.isArray(item.workshopHandsOnTasks) ? item.workshopHandsOnTasks.map((entry) => `${entry.title} | ${entry.mode} | ${entry.durationMinutes} | ${entry.expectedOutput}`).join("\n") : "",
      workshopMaterials: Array.isArray(item.workshopMaterials) ? item.workshopMaterials.map((entry) => `${entry.title} | ${entry.kind} | ${entry.officialUrl} | ${entry.access}`).join("\n") : "",
      workshopExpectedOutputs: Array.isArray(item.workshopExpectedOutputs) ? item.workshopExpectedOutputs.filter((line): line is string => typeof line === "string").join("\n") : "",
      workshopOutcomeSummary: item.workshopOutcomeSummary ?? "",
      workshopOutcomeUrl: item.workshopOutcomeUrl ?? "",
      sourceName: item.sourceName ?? "",
      sourceUrl: item.sourceUrl ?? "",
      rightsNote: item.rightsNote ?? "",
      description: item.description ?? ""
    }));
  }, [query.data]);

  const resetForm = () => {
    setEditingId(null);
    setTitle("");
    setSubject("交叉学科");
    setEventType("forum");
    setSchedule(emptySchedule);
    setScheduleErrors({});
    setLocation("高校报告厅");
    setOrganizer("高校图书馆学科服务部");
    setCoOrganizer("");
    setCapacity(200);
    setCoverImage("");
    setOfficialUrl(""); setNoticeUrl(""); setRegistrationUrl(""); setMaterialsUrl("");
    setAgenda(""); setGuests(""); setParticipationNotes("");
    setFeeInfo(""); setContactInfo(""); setChangeNotice("");
    setCompetitionTracks(""); setEligibility(""); setTeamRules(""); setCompetitionSchedule("");
    setSubmissionRequirements(""); setJudgingCriteria(""); setAwards(""); setAppealProcess("");
    setSalonTheme(""); setSalonFacilitators(""); setSalonCapacityNote(""); setSalonDiscussionRules("");
    setSalonPreReadingItems(""); setSalonDiscussionPrompts(""); setSalonExchangeRecordSummary(""); setSalonExchangeRecordUrl("");
    setForumTheme(""); setForumKeynote(""); setForumModerators(""); setForumSpeakers(""); setForumSessions("");
    setForumAudience(""); setForumCapacityNote(""); setForumRegistrationNotes(""); setForumInteractionRules("");
    setForumResourceLinks(""); setForumOutcomeSummary("");
    setSeminarResearchQuestions(""); setSeminarParticipationMode("application"); setSeminarParticipantCriteria("");
    setSeminarContributors(""); setSeminarPreReadingItems(""); setSeminarAgendaItems(""); setSeminarDiscussionRules("");
    setSeminarDocumentationPolicy(""); setSeminarMinutesSummary(""); setSeminarMinutesUrl(""); setSeminarConsensusItems("");
    setWorkshopLearningObjectives(""); setWorkshopAudienceLevel("beginner"); setWorkshopPrerequisites("");
    setWorkshopInstructors(""); setWorkshopSetupItems(""); setWorkshopHandsOnTasks(""); setWorkshopMaterials("");
    setWorkshopExpectedOutputs(""); setWorkshopOutcomeSummary(""); setWorkshopOutcomeUrl("");
    setSourceName(""); setSourceUrl(""); setRightsNote("");
    setDescription("");
    setStatus("published");
  };
  const closeForm = () => {
    setShowForm(false);
    resetForm();
  };
  const payload = (dates: ScheduleDates) => ({
    title,
    subject,
    eventType,
    location,
    startsAt: dates.startsAt,
    endsAt: dates.endsAt,
    organizer,
    coOrganizer: coOrganizer || undefined,
    coverImage: coverImage || undefined,
    officialUrl,
    noticeUrl,
    registrationUrl,
    materialsUrl: materialsUrl || undefined,
    registrationDeadline: dates.registrationDeadline,
    agenda: agenda.split("\n").map((line) => line.trim()).filter(Boolean),
    guests: guests.split("\n").map((line) => line.trim()).filter(Boolean),
    participationNotes,
    feeInfo,
    contactInfo,
    changeNotice: changeNotice || undefined,
    competitionTracks: eventType === "competition" ? competitionTracks.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    eligibility: eventType === "competition" ? eligibility || undefined : undefined,
    teamRules: eventType === "competition" ? teamRules || undefined : undefined,
    competitionSchedule: eventType === "competition" ? competitionSchedule.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    submissionRequirements: eventType === "competition" ? submissionRequirements || undefined : undefined,
    judgingCriteria: eventType === "competition" ? judgingCriteria.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    awards: eventType === "competition" ? awards.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    appealProcess: eventType === "competition" ? appealProcess || undefined : undefined,
    salonTheme: eventType === "salon" ? salonTheme || undefined : undefined,
    salonFacilitators: eventType === "salon" ? salonFacilitators.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    salonCapacityNote: eventType === "salon" ? salonCapacityNote || undefined : undefined,
    salonDiscussionRules: eventType === "salon" ? salonDiscussionRules.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    salonPreReadingItems: eventType === "salon" ? salonPreReadingItems.split("\n").map((line) => {
      const [itemTitle, itemSource, itemUrl, itemAccess] = line.split("|").map((value) => value.trim());
      return { title: itemTitle, sourceName: itemSource, officialUrl: itemUrl, access: itemAccess as "open" | "restricted" | "unknown" };
    }).filter((item) => item.title && item.sourceName && item.officialUrl && ["open", "restricted", "unknown"].includes(item.access)) : undefined,
    salonDiscussionPrompts: eventType === "salon" ? salonDiscussionPrompts.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    salonExchangeRecordSummary: eventType === "salon" ? salonExchangeRecordSummary || undefined : undefined,
    salonExchangeRecordUrl: eventType === "salon" ? salonExchangeRecordUrl || undefined : undefined,
    forumTheme: eventType === "forum" ? forumTheme || undefined : undefined,
    forumKeynote: eventType === "forum" ? forumKeynote || undefined : undefined,
    forumModerators: eventType === "forum" ? forumModerators.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    forumSpeakers: eventType === "forum" ? forumSpeakers.split("\n").map((line) => {
      const [name, institution, role] = line.split("|").map((value) => value.trim());
      return { name, institution, role };
    }).filter((item) => item.name && item.institution && item.role) : undefined,
    forumSessions: eventType === "forum" ? forumSessions.split("\n").map((line) => {
      const [sessionTitle, kind, moderator, startsAt, topicText] = line.split("|").map((value) => value.trim());
      return { title: sessionTitle, kind: kind as "main" | "sub", moderator, startsAt, topics: topicText?.split(/[；;]/).map((topic) => topic.trim()).filter(Boolean) ?? [] };
    }).filter((item) => item.title && ["main", "sub"].includes(item.kind) && item.moderator && item.startsAt && item.topics.length) : undefined,
    forumAudience: eventType === "forum" ? forumAudience || undefined : undefined,
    forumCapacityNote: eventType === "forum" ? forumCapacityNote || undefined : undefined,
    forumRegistrationNotes: eventType === "forum" ? forumRegistrationNotes || undefined : undefined,
    forumInteractionRules: eventType === "forum" ? forumInteractionRules.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    forumResourceLinks: eventType === "forum" ? forumResourceLinks.split("\n").map((line) => {
      const [linkTitle, kind, itemUrl, access] = line.split("|").map((value) => value.trim());
      return { title: linkTitle, kind: kind as "material" | "livestream" | "replay" | "outcome", officialUrl: itemUrl, access: access as "open" | "restricted" | "unknown" };
    }).filter((item) => item.title && ["material", "livestream", "replay", "outcome"].includes(item.kind) && item.officialUrl && ["open", "restricted", "unknown"].includes(item.access)) : undefined,
    forumOutcomeSummary: eventType === "forum" ? forumOutcomeSummary || undefined : undefined,
    seminarResearchQuestions: eventType === "seminar" ? seminarResearchQuestions.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    seminarParticipationMode: eventType === "seminar" ? seminarParticipationMode : undefined,
    seminarParticipantCriteria: eventType === "seminar" ? seminarParticipantCriteria || undefined : undefined,
    seminarContributors: eventType === "seminar" ? seminarContributors.split("\n").map((line) => {
      const [name, institution, role] = line.split("|").map((value) => value.trim());
      return { name, institution, role: role as "chair" | "presenter" | "discussant" | "rapporteur" };
    }).filter((item) => item.name || item.institution || item.role) : undefined,
    seminarPreReadingItems: eventType === "seminar" ? seminarPreReadingItems.split("\n").map((line) => {
      const [itemTitle, itemSource, itemUrl, access] = line.split("|").map((value) => value.trim());
      return { title: itemTitle, sourceName: itemSource, officialLandingUrl: itemUrl, access: access as "open" | "registered" | "invited" | "on_request" };
    }).filter((item) => item.title || item.sourceName || item.officialLandingUrl || item.access) : undefined,
    seminarAgendaItems: eventType === "seminar" ? seminarAgendaItems.split("\n").map((line) => {
      const [itemTitle, phase, lead, startsAt, durationMinutes] = line.split("|").map((value) => value.trim());
      return { title: itemTitle, phase: phase as "framing" | "presentation" | "commentary" | "discussion" | "synthesis", lead, startsAt, durationMinutes: Number(durationMinutes) };
    }).filter((item) => item.title || item.phase || item.lead || item.startsAt) : undefined,
    seminarDiscussionRules: eventType === "seminar" ? seminarDiscussionRules.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    seminarDocumentationPolicy: eventType === "seminar" ? seminarDocumentationPolicy || undefined : undefined,
    seminarMinutesSummary: eventType === "seminar" ? (seminarMinutesSummary || (editingId ? null : undefined)) : undefined,
    seminarMinutesUrl: eventType === "seminar" ? (seminarMinutesUrl || (editingId ? null : undefined)) : undefined,
    seminarConsensusItems: eventType === "seminar" && seminarConsensusItems.trim() ? seminarConsensusItems.split("\n").map((line) => {
      const [kind, statement, owner] = line.split("|").map((value) => value.trim());
      return { kind: kind as "consensus" | "open_question" | "follow_up", statement, owner: owner || undefined };
    }).filter((item) => item.kind || item.statement || item.owner) : eventType === "seminar" && editingId ? null : undefined,
    workshopLearningObjectives: eventType === "workshop" ? workshopLearningObjectives.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    workshopAudienceLevel: eventType === "workshop" ? workshopAudienceLevel : undefined,
    workshopPrerequisites: eventType === "workshop" ? workshopPrerequisites || undefined : undefined,
    workshopInstructors: eventType === "workshop" ? workshopInstructors.split("\n").map((line) => {
      const [name, institution, role, expertise] = line.split("|").map((value) => value.trim());
      return { name, institution, role: role as "instructor" | "helper", expertise };
    }).filter((item) => item.name || item.institution || item.role || item.expertise) : undefined,
    workshopSetupItems: eventType === "workshop" ? workshopSetupItems.split("\n").map((line) => {
      const [name, kind, requirement, platformsText, setupUrl, note] = line.split("|").map((value) => value.trim());
      const platforms = platformsText ? platformsText.split(/[；;,]/).map((value) => value.trim()).filter(Boolean) as Array<"windows" | "macos" | "linux" | "web" | "other"> : undefined;
      return { name, kind: kind as "hardware" | "software" | "account" | "dataset", requirement: requirement as "required" | "recommended" | "provided", platforms, setupUrl: setupUrl || undefined, note: note || undefined };
    }).filter((item) => item.name || item.kind || item.requirement || item.platforms?.length || item.setupUrl || item.note) : undefined,
    workshopHandsOnTasks: eventType === "workshop" ? workshopHandsOnTasks.split("\n").map((line) => {
      const [taskTitle, mode, durationMinutes, expectedOutput] = line.split("|").map((value) => value.trim());
      return { title: taskTitle, mode: mode as "guided" | "individual" | "pair" | "group", durationMinutes: Number(durationMinutes), expectedOutput };
    }).filter((item) => item.title || item.mode || item.durationMinutes || item.expectedOutput) : undefined,
    workshopMaterials: eventType === "workshop" ? workshopMaterials.split("\n").map((line) => {
      const [itemTitle, kind, itemUrl, access] = line.split("|").map((value) => value.trim());
      return { title: itemTitle, kind: kind as "setup" | "lesson" | "dataset" | "code" | "slides" | "template" | "reference", officialUrl: itemUrl, access: access as "open" | "registered" | "institution" | "on_request" };
    }).filter((item) => item.title || item.kind || item.officialUrl || item.access) : undefined,
    workshopExpectedOutputs: eventType === "workshop" ? workshopExpectedOutputs.split("\n").map((line) => line.trim()).filter(Boolean) : undefined,
    workshopOutcomeSummary: eventType === "workshop" ? (workshopOutcomeSummary || (editingId ? null : undefined)) : undefined,
    workshopOutcomeUrl: eventType === "workshop" ? (workshopOutcomeUrl || (editingId ? null : undefined)) : undefined,
    sourceName: ["competition", "salon", "forum", "seminar", "workshop"].includes(eventType) ? sourceName || undefined : undefined,
    sourceUrl: ["competition", "salon", "forum", "seminar", "workshop"].includes(eventType) ? sourceUrl || undefined : undefined,
    rightsNote: ["competition", "salon", "forum", "seminar", "workshop"].includes(eventType) ? rightsNote || undefined : undefined,
    capacity,
    description: description || `${subject}学术活动`,
    status
  });

  const invalidateEventViews = () => Promise.all([
    "admin-events", "admin-overview", "admin-registrations", "events",
    "event-detail", "event-registration", "my-registrations", "my-notifications"
  ].map((key) => queryClient.invalidateQueries({ queryKey: [key] })));
  const save = useMutation({
    mutationFn: (dates: ScheduleDates) => {
      const values = payload(dates);
      if (editingId) return api.events.update.mutate({ id: editingId, ...values });
      // null 只用于编辑时显式清空可选列；创建接口不接受 null。
      const createValues = Object.fromEntries(
        Object.entries(values).filter(([, value]) => value !== null)
      ) as Parameters<typeof api.events.create.mutate>[0];
      return api.events.create.mutate(createValues);
    },
    onSuccess: async () => {
      await invalidateEventViews();
      toast(editingId ? "活动修改已保存。" : "活动已发布。");
      closeForm();
    },
    onError: (error: unknown) => toast(`保存失败：${(error as Error)?.message ?? "请检查日期、网址和必填信息"}`)
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.events.remove.mutate({ id }),
    onSuccess: async () => {
      await invalidateEventViews();
      // 删除后当前页可能被删空，回退一页避免停在空白页
      if (rows.length === 1 && page > 1) setPage(page - 1);
      toast("活动已归档，既有报名记录已保留。");
    },
    onError: () => toast("归档失败。")
  });
  const restore = useMutation({
    mutationFn: (id: number) => api.events.update.mutate({ id, status: "published" }),
    onSuccess: async () => {
      await invalidateEventViews();
      toast("活动已恢复发布。");
    },
    onError: (error: unknown) => toast(`恢复失败：${(error as Error)?.message ?? "请先补齐发布信息"}`)
  });
  const reviewRegistration = useMutation({
    mutationFn: ({ id, submissionVersion, approved, reason }: {
      id: number;
      submissionVersion: number;
      approved: boolean;
      reason?: string;
    }) => approved
      ? api.registrations.approve.mutate({ id, submissionVersion })
      : api.registrations.reject.mutate({ id, submissionVersion, reason: reason ?? "" }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["admin-registrations"] }),
        queryClient.invalidateQueries({ queryKey: ["admin-events"] }),
        queryClient.invalidateQueries({ queryKey: ["admin-overview"] })
      ]);
      toast("报名审核结果已保存。");
    },
    onError: (error: unknown) => {
      toast(`报名审核失败：${(error as Error)?.message ?? "请稍后重试"}`);
      void invalidateEventViews();
    }
  });

  function openRegistrationReject(row: { id: number; submissionVersion: number; eventTitle: string }) {
    setPendingRegistrationReject({ id: Number(row.id), submissionVersion: row.submissionVersion, eventTitle: row.eventTitle });
    setRegistrationRejectReason("");
  }

  function submitRegistrationReject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pendingRegistrationReject || reviewRegistration.isPending) return;
    const reason = registrationRejectReason.trim();
    if (!reason) return;
    reviewRegistration.mutate({ ...pendingRegistrationReject, approved: false, reason }, {
      onSuccess: () => {
        setPendingRegistrationReject(null);
        setRegistrationRejectReason("");
      }
    });
  }

  function startCreate() {
    resetForm();
    setShowForm(true);
  }
  function startEdit(row: (typeof rows)[number]) {
    setEditingId(row.id);
    setTitle(row.title);
    setSubject(row.subject as (typeof subjects)[number]);
    setEventType(row.eventType);
    setSchedule({ startsAt: row.startsAt, endsAt: row.endsAt, registrationDeadline: row.registrationDeadline });
    setScheduleErrors({});
    setLocation(row.location);
    setOrganizer(row.organizer);
    setCoOrganizer(row.coOrganizer);
    setCapacity(row.capacity);
    setCoverImage(row.coverImage);
    setOfficialUrl(row.officialUrl); setNoticeUrl(row.noticeUrl); setRegistrationUrl(row.registrationUrl);
    setMaterialsUrl(row.materialsUrl);
    setAgenda(row.agenda); setGuests(row.guests); setParticipationNotes(row.participationNotes);
    setFeeInfo(row.feeInfo); setContactInfo(row.contactInfo); setChangeNotice(row.changeNotice);
    setCompetitionTracks(row.competitionTracks); setEligibility(row.eligibility); setTeamRules(row.teamRules);
    setCompetitionSchedule(row.competitionSchedule); setSubmissionRequirements(row.submissionRequirements);
    setJudgingCriteria(row.judgingCriteria); setAwards(row.awards); setAppealProcess(row.appealProcess);
    setSalonTheme(row.salonTheme); setSalonFacilitators(row.salonFacilitators); setSalonCapacityNote(row.salonCapacityNote);
    setSalonDiscussionRules(row.salonDiscussionRules); setSalonPreReadingItems(row.salonPreReadingItems);
    setSalonDiscussionPrompts(row.salonDiscussionPrompts); setSalonExchangeRecordSummary(row.salonExchangeRecordSummary);
    setSalonExchangeRecordUrl(row.salonExchangeRecordUrl);
    setForumTheme(row.forumTheme); setForumKeynote(row.forumKeynote); setForumModerators(row.forumModerators);
    setForumSpeakers(row.forumSpeakers); setForumSessions(row.forumSessions); setForumAudience(row.forumAudience);
    setForumCapacityNote(row.forumCapacityNote); setForumRegistrationNotes(row.forumRegistrationNotes);
    setForumInteractionRules(row.forumInteractionRules); setForumResourceLinks(row.forumResourceLinks);
    setForumOutcomeSummary(row.forumOutcomeSummary);
    setSeminarResearchQuestions(row.seminarResearchQuestions); setSeminarParticipationMode(row.seminarParticipationMode as "open" | "application" | "invitation");
    setSeminarParticipantCriteria(row.seminarParticipantCriteria); setSeminarContributors(row.seminarContributors);
    setSeminarPreReadingItems(row.seminarPreReadingItems); setSeminarAgendaItems(row.seminarAgendaItems);
    setSeminarDiscussionRules(row.seminarDiscussionRules); setSeminarDocumentationPolicy(row.seminarDocumentationPolicy);
    setSeminarMinutesSummary(row.seminarMinutesSummary); setSeminarMinutesUrl(row.seminarMinutesUrl); setSeminarConsensusItems(row.seminarConsensusItems);
    setWorkshopLearningObjectives(row.workshopLearningObjectives); setWorkshopAudienceLevel(row.workshopAudienceLevel as "beginner" | "intermediate" | "advanced" | "mixed");
    setWorkshopPrerequisites(row.workshopPrerequisites); setWorkshopInstructors(row.workshopInstructors); setWorkshopSetupItems(row.workshopSetupItems);
    setWorkshopHandsOnTasks(row.workshopHandsOnTasks); setWorkshopMaterials(row.workshopMaterials); setWorkshopExpectedOutputs(row.workshopExpectedOutputs);
    setWorkshopOutcomeSummary(row.workshopOutcomeSummary); setWorkshopOutcomeUrl(row.workshopOutcomeUrl);
    setSourceName(row.sourceName); setSourceUrl(row.sourceUrl); setRightsNote(row.rightsNote);
    setDescription(row.description);
    setStatus(row.status);
    setShowForm(true);
  }
  const parsedSchedule = {
    startsAt: parseBeijingDateTime(schedule.startsAt),
    endsAt: parseBeijingDateTime(schedule.endsAt),
    registrationDeadline: parseBeijingDateTime(schedule.registrationDeadline)
  };
  const orderErrors: Partial<Record<ScheduleField, string>> = {};
  if (parsedSchedule.startsAt && parsedSchedule.endsAt && parsedSchedule.endsAt < parsedSchedule.startsAt) {
    orderErrors.endsAt = "结束时间不能早于开始时间。";
  }
  if (parsedSchedule.startsAt && parsedSchedule.registrationDeadline && parsedSchedule.registrationDeadline > parsedSchedule.startsAt) {
    orderErrors.registrationDeadline = "报名截止时间不能晚于活动开始时间。";
  }
  const visibleScheduleErrors = { ...scheduleErrors, ...orderErrors };
  function dateTimeField(field: ScheduleField) {
    const error = visibleScheduleErrors[field];
    const id = `event-${field}`;
    return <label>
      <span id={`${id}-label`}>{scheduleLabels[field]}</span>
      <input ref={(element) => { scheduleRefs.current[field] = element; }}
        required={field !== "endsAt"} type="datetime-local" step={1}
        min={EVENT_TIME_MIN} max={EVENT_TIME_MAX} style={{ minHeight: 44, paddingInline: 6 }}
        value={schedule[field]} aria-labelledby={`${id}-label`}
        aria-invalid={Boolean(error)} aria-describedby={`${id}-zone${error ? ` ${id}-error` : ""}`}
        onChange={(event) => {
          setSchedule((current) => ({ ...current, [field]: event.target.value }));
          setScheduleErrors((current) => ({ ...current, [field]: undefined }));
        }}
        onInvalid={(event) => {
          event.preventDefault();
          const missing = event.currentTarget.validity.valueMissing && !event.currentTarget.validity.badInput;
          setScheduleErrors((current) => ({ ...current, [field]: `${missing ? "请填写" : "请输入有效的"}${scheduleLabels[field]}。` }));
          event.currentTarget.focus();
        }} />
      <small id={`${id}-zone`}>Asia/Shanghai · UTC+08:00</small>
      {error ? <small id={`${id}-error`} role="alert">{error}</small> : null}
    </label>;
  }
  function submit(formEvent: FormEvent) {
    formEvent.preventDefault();
    if (save.isPending) return;
    const errors: Partial<Record<ScheduleField, string>> = {};
    const fields = Object.keys(scheduleLabels) as ScheduleField[];
    for (const field of fields) {
      if (!parsedSchedule[field] && (field !== "endsAt" || schedule[field])) {
        errors[field] = `${schedule[field] ? "请输入有效的" : "请填写"}${scheduleLabels[field]}。`;
      }
    }
    setScheduleErrors(errors);
    const invalidField = fields.find((field) => errors[field] || orderErrors[field]);
    if (invalidField) {
      scheduleRefs.current[invalidField]?.focus();
      return;
    }
    if (title.trim() && parsedSchedule.startsAt && parsedSchedule.registrationDeadline) {
      save.mutate({ startsAt: parsedSchedule.startsAt, endsAt: parsedSchedule.endsAt, registrationDeadline: parsedSchedule.registrationDeadline });
    }
  }

  // 徽标是「待办」信号：只计待审核。全量计数会让处理完的页面还挂着大数字（真实反馈）
  const registrationCount = registrationsQuery.data?.items.filter((item) => item.status === "pending").length ?? 0;

  return (
    <section>
      <div className="admin-top">
        <div><span>ACADEMIC EVENT MANAGEMENT</span><h1>学术活动管理</h1><p>发布学术活动、维护活动状态并审核用户报名。</p></div>
        <button className="btn primary" onClick={startCreate}>+ 添加活动</button>
      </div>
      {toastNode}

      <div className="admin-management-tabs" role="tablist" aria-label="学术活动管理分区">
        <button className={tab === "events" ? "active" : ""} onClick={() => setTab("events")}>活动列表</button>
        <button className={tab === "registrations" ? "active" : ""} onClick={() => setTab("registrations")}>报名管理 {registrationCount ? <em>{registrationCount}</em> : null}</button>
      </div>

      <ResponsiveFormDialog
        open={showForm}
        title={editingId ? "编辑活动" : "添加活动"}
        onClose={closeForm}
        onSubmit={submit}
        size="wide"
        actions={<>
          <button className="btn ghost" type="button" onClick={closeForm}>取消</button>
          <button className="btn primary" disabled={save.isPending}>{save.isPending ? "正在保存…" : editingId ? "保存修改" : "保存并发布"}</button>
        </>}
      >
        <div className="admin-form-preview admin-event-form">
          <div className="form-grid">
            <label>活动名称<input required value={title} onChange={(event) => setTitle(event.target.value)} /></label>
            <label>学科<select value={subject} onChange={(event) => setSubject(event.target.value as (typeof subjects)[number])}>{subjects.map((item) => <option key={item}>{item}</option>)}</select></label>
            <label>类型<select value={eventType} onChange={(event) => {
              const nextType = event.target.value as EventType;
              if (nextType !== eventType) {
                setSourceName("");
                setSourceUrl("");
                setRightsNote("");
              }
              setEventType(nextType);
            }}>{eventTypes.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label>状态<select value={status} onChange={(event) => setStatus(event.target.value as EventStatus)}><option value="draft">草稿</option><option value="pending">待审核</option><option value="published">发布</option><option value="rejected">已驳回</option><option value="archived">归档</option></select></label>
            {dateTimeField("startsAt")}
            {dateTimeField("endsAt")}
            <label>地点<input required value={location} onChange={(event) => setLocation(event.target.value)} /></label>
            <label>活动容量<input min={0} type="number" value={capacity} onChange={(event) => setCapacity(Number(event.target.value))} /></label>
            <label>主办方<input value={organizer} onChange={(event) => setOrganizer(event.target.value)} /></label>
            <label>承办 / 协办机构<input value={coOrganizer} onChange={(event) => setCoOrganizer(event.target.value)} /></label>
            <label>封面图片网址<input type="url" value={coverImage} onChange={(event) => setCoverImage(event.target.value)} placeholder="https://…" /></label>
            <label>活动官网<input required type="url" value={officialUrl} onChange={(event) => setOfficialUrl(event.target.value)} placeholder="https://…" /></label>
            <label>官方通知<input required type="url" value={noticeUrl} onChange={(event) => setNoticeUrl(event.target.value)} placeholder="https://…" /></label>
            <label>报名入口<input required type="url" value={registrationUrl} onChange={(event) => setRegistrationUrl(event.target.value)} placeholder="https://…" /></label>
            <label>材料入口<input type="url" value={materialsUrl} onChange={(event) => setMaterialsUrl(event.target.value)} placeholder="https://…（可选）" /></label>
            {dateTimeField("registrationDeadline")}
            <label>费用说明<input required value={feeInfo} onChange={(event) => setFeeInfo(event.target.value)} placeholder="例如：免费，交通住宿自理" /></label>
            <label>联系渠道<input required value={contactInfo} onChange={(event) => setContactInfo(event.target.value)} placeholder="官方邮箱或电话" /></label>
          </div>
          <label>活动介绍<textarea required rows={4} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
          <label>参与方式<textarea required rows={3} value={participationNotes} onChange={(event) => setParticipationNotes(event.target.value)} placeholder="报名资格、线上/线下方式、材料要求" /></label>
          <label>活动日程（每行一项）<textarea required rows={5} value={agenda} onChange={(event) => setAgenda(event.target.value)} placeholder="09:00 开幕与主题介绍" /></label>
          <label>嘉宾 / 评委 / 主讲人（每行一项）<textarea required rows={4} value={guests} onChange={(event) => setGuests(event.target.value)} placeholder="姓名 · 单位 · 角色" /></label>
          <label><span id="event-change-notice-label">变更或取消通知</span><textarea rows={3} value={changeNotice} onChange={(event) => setChangeNotice(event.target.value)} placeholder="无变更可留空；发生改期或取消时在此发布" aria-labelledby="event-change-notice-label" aria-describedby="event-change-notice-hint" />
            <small id="event-change-notice-hint">修改活动时间、名称、地点、通知内容或公开状态并保存后，系统将向待审核、已通过的报名者发送站内通知。</small>
          </label>
          {eventType === "competition" ? (
            <fieldset className="admin-specialized-fields">
              <legend>学术竞赛专属信息</legend>
              <p className="metadata-note">发布或恢复前须完整填写；草稿可分阶段补齐。所有入口只链接主办方官方页面，不上传或缓存未授权材料。</p>
              <div className="form-grid">
                <label>信息来源<input required={status === "published"} value={sourceName} onChange={(event) => setSourceName(event.target.value)} placeholder="主办机构或竞赛官网" /></label>
                <label>来源链接<input required={status === "published"} type="url" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} placeholder="https://…" /></label>
              </div>
              <label>赛道设置（每行一项）<textarea required={status === "published"} rows={4} value={competitionTracks} onChange={(event) => setCompetitionTracks(event.target.value)} placeholder="人文社会科学创新赛道" /></label>
              <label>参赛资格<textarea required={status === "published"} rows={3} value={eligibility} onChange={(event) => setEligibility(event.target.value)} placeholder="报名对象、年级及资格限制" /></label>
              <label>组队规则<textarea required={status === "published"} rows={3} value={teamRules} onChange={(event) => setTeamRules(event.target.value)} placeholder="个人/团队、人数上限、跨校规则" /></label>
              <label>竞赛赛程（每行一项）<textarea required={status === "published"} rows={5} value={competitionSchedule} onChange={(event) => setCompetitionSchedule(event.target.value)} placeholder="报名与资格审核：2030-08-01 至 2030-08-31" /></label>
              <label>作品提交要求<textarea required={status === "published"} rows={4} value={submissionRequirements} onChange={(event) => setSubmissionRequirements(event.target.value)} placeholder="文件格式、大小、命名、匿名与原创声明" /></label>
              <label>评审标准（每行一项）<textarea required={status === "published"} rows={4} value={judgingCriteria} onChange={(event) => setJudgingCriteria(event.target.value)} placeholder="学术价值 40%" /></label>
              <label>奖项设置（每行一项）<textarea required={status === "published"} rows={4} value={awards} onChange={(event) => setAwards(event.target.value)} placeholder="一等奖 1 项" /></label>
              <label>异议与申诉流程<textarea required={status === "published"} rows={3} value={appealProcess} onChange={(event) => setAppealProcess(event.target.value)} placeholder="公示期、受理渠道和处理时限" /></label>
              <label>权利与访问说明<textarea required={status === "published"} rows={3} value={rightsNote} onChange={(event) => setRightsNote(event.target.value)} placeholder="平台仅展示竞赛元数据并链接官方入口；参赛材料权利以主办方规则为准。" /></label>
            </fieldset>
          ) : null}
          {eventType === "salon" ? (
            <fieldset className="admin-specialized-fields">
              <legend>学术沙龙专属信息</legend>
              <p className="metadata-note">发布或恢复前须完整填写主题、引导与讨论规则。预读材料仅登记官方入口及访问条件，不上传或缓存未授权全文。</p>
              <div className="form-grid">
                <label>信息来源<input required={status === "published"} value={sourceName} onChange={(event) => setSourceName(event.target.value)} placeholder="主办机构或沙龙官网" /></label>
                <label>来源链接<input required={status === "published"} type="url" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} placeholder="https://…" /></label>
                <label>讨论主题<input required={status === "published"} value={salonTheme} onChange={(event) => setSalonTheme(event.target.value)} placeholder="生成式人工智能与科研诚信" /></label>
                <label>小规模与候补说明<input required={status === "published"} value={salonCapacityNote} onChange={(event) => setSalonCapacityNote(event.target.value)} placeholder="限 30 人，满额后进入候补" /></label>
              </div>
              <label>引导人（每行一项）<textarea required={status === "published"} rows={4} value={salonFacilitators} onChange={(event) => setSalonFacilitators(event.target.value)} placeholder="姓名 · 单位 · 引导角色" /></label>
              <label>讨论规则（每行一项）<textarea required={status === "published"} rows={4} value={salonDiscussionRules} onChange={(event) => setSalonDiscussionRules(event.target.value)} placeholder="尊重发言顺序，不录制未经同意的发言" /></label>
              <label>预读材料（每行：标题 | 来源 | HTTPS官方入口 | open/restricted/unknown）<textarea required={status === "published"} rows={5} value={salonPreReadingItems} onChange={(event) => setSalonPreReadingItems(event.target.value)} placeholder="科研诚信指南 | 高校图书馆 | https://example.edu/guide | open" /></label>
              <label>讨论问题（每行一项）<textarea required={status === "published"} rows={4} value={salonDiscussionPrompts} onChange={(event) => setSalonDiscussionPrompts(event.target.value)} placeholder="如何在研究工作流中披露生成式人工智能的使用？" /></label>
              <label>交流记录摘要<textarea rows={4} value={salonExchangeRecordSummary} onChange={(event) => setSalonExchangeRecordSummary(event.target.value)} placeholder="活动结束并获授权后填写；未形成记录可留空" /></label>
              <label>官方交流记录入口<input type="url" value={salonExchangeRecordUrl} onChange={(event) => setSalonExchangeRecordUrl(event.target.value)} placeholder="https://…（可选，仅官方或获授权记录）" /></label>
              <label>权利与访问说明<textarea required={status === "published"} rows={3} value={rightsNote} onChange={(event) => setRightsNote(event.target.value)} placeholder="平台仅展示活动元数据与官方材料入口；发言与交流记录按参与者授权范围公开。" /></label>
            </fieldset>
          ) : null}
          {eventType === "forum" ? (
            <fieldset className="admin-specialized-fields">
              <legend>学术论坛专属信息</legend>
              <p className="metadata-note">发布或恢复前须完整填写主旨、嘉宾角色、主/分论坛、参会与互动规则。材料、直播、回放和成果仅登记官方入口与访问条件。</p>
              <div className="form-grid">
                <label>信息来源<input required={status === "published"} value={sourceName} onChange={(event) => setSourceName(event.target.value)} placeholder="主办机构或论坛官网" /></label>
                <label>来源链接<input required={status === "published"} type="url" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} placeholder="https://…" /></label>
                <label>论坛主题<input required={status === "published"} value={forumTheme} onChange={(event) => setForumTheme(event.target.value)} placeholder="开放科学与大学知识基础设施" /></label>
                <label>容量与候补说明<input required={status === "published"} value={forumCapacityNote} onChange={(event) => setForumCapacityNote(event.target.value)} placeholder="主会场 300 人，分论坛按场地限额" /></label>
              </div>
              <label>论坛主旨<textarea required={status === "published"} rows={4} value={forumKeynote} onChange={(event) => setForumKeynote(event.target.value)} placeholder="说明论坛要回应的核心议题与预期价值" /></label>
              <label>主持人（每行一项）<textarea required={status === "published"} rows={3} value={forumModerators} onChange={(event) => setForumModerators(event.target.value)} placeholder="姓名 · 单位 · 主持角色" /></label>
              <label>演讲嘉宾（每行：姓名 | 单位 | 角色）<textarea required={status === "published"} rows={5} value={forumSpeakers} onChange={(event) => setForumSpeakers(event.target.value)} placeholder="张老师 | 高校图书馆 | 主旨演讲嘉宾" /></label>
              <label>主/分论坛（每行：标题 | main/sub | 主持人 | 时间 | 议题1；议题2）<textarea required={status === "published"} rows={6} value={forumSessions} onChange={(event) => setForumSessions(event.target.value)} placeholder="主论坛：开放科学基础设施 | main | 李老师 | 09:30-11:30 | 开放获取；研究数据治理" /></label>
              <label>参会对象<textarea required={status === "published"} rows={3} value={forumAudience} onChange={(event) => setForumAudience(event.target.value)} placeholder="面向高校师生、图书馆员与科研管理人员" /></label>
              <label>报名说明<textarea required={status === "published"} rows={3} value={forumRegistrationNotes} onChange={(event) => setForumRegistrationNotes(event.target.value)} placeholder="实名报名、审核方式、候补与改签规则" /></label>
              <label>提问与互动规则（每行一项）<textarea required={status === "published"} rows={4} value={forumInteractionRules} onChange={(event) => setForumInteractionRules(event.target.value)} placeholder="现场提问须由主持人确认；线上问题经审核后进入问答环节" /></label>
              <label>官方资源入口（每行：标题 | material/livestream/replay/outcome | HTTPS入口 | open/restricted/unknown）<textarea required={status === "published"} rows={5} value={forumResourceLinks} onChange={(event) => setForumResourceLinks(event.target.value)} placeholder="论坛议程 | material | https://example.edu/forum/agenda | open" /></label>
              <label>论坛成果摘要<textarea rows={4} value={forumOutcomeSummary} onChange={(event) => setForumOutcomeSummary(event.target.value)} placeholder="活动后填写经主办方确认的倡议、共识或成果摘要；没有可留空" /></label>
              <label>权利与访问说明<textarea required={status === "published"} rows={3} value={rightsNote} onChange={(event) => setRightsNote(event.target.value)} placeholder="平台仅展示论坛元数据与官方入口；演讲、直播和回放权利以主办方授权为准。" /></label>
            </fieldset>
          ) : null}
          {eventType === "seminar" ? (
            <fieldset className="admin-specialized-fields">
              <legend>学术研讨会专属信息</legend>
              <p className="metadata-note">研讨会以明确研究问题、预读材料、报告—评议—讨论—总结闭环为核心；不得用学术会议通知或论坛宣传字段替代。</p>
              <div className="form-grid">
                <label>信息来源<input required={status === "published"} value={sourceName} onChange={(event) => setSourceName(event.target.value)} placeholder="主办院系或研究机构" /></label>
                <label>来源链接<input required={status === "published"} type="url" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} placeholder="https://…" /></label>
                <label>研讨会参与方式<select required={status === "published"} value={seminarParticipationMode} onChange={(event) => setSeminarParticipationMode(event.target.value as "open" | "application" | "invitation")}><option value="open">开放参加</option><option value="application">申请审核</option><option value="invitation">定向邀请</option></select></label>
                <label>会议纪要官方入口<input type="url" value={seminarMinutesUrl} onChange={(event) => setSeminarMinutesUrl(event.target.value)} placeholder="https://…（可选）" /></label>
              </div>
              <label>研究问题（每行一项）<textarea required={status === "published"} rows={4} value={seminarResearchQuestions} onChange={(event) => setSeminarResearchQuestions(event.target.value)} placeholder="怎样建立可复核的跨学科研究证据链？" /></label>
              <label>参与者条件<textarea required={status === "published"} rows={3} value={seminarParticipantCriteria} onChange={(event) => setSeminarParticipantCriteria(event.target.value)} placeholder="说明研究方向、预读要求、申请材料与名额限制" /></label>
              <label>研讨贡献者（每行：姓名 | 单位 | chair/presenter/discussant/rapporteur）<textarea required={status === "published"} rows={5} value={seminarContributors} onChange={(event) => setSeminarContributors(event.target.value)} placeholder="李老师 | 高校研究院 | presenter" /></label>
              <label>预读材料（每行：标题 | 来源 | HTTPS官方落地页 | open/registered/invited/on_request）<textarea required={status === "published"} rows={5} value={seminarPreReadingItems} onChange={(event) => setSeminarPreReadingItems(event.target.value)} placeholder="研究数据治理白皮书 | 高校研究院 | https://example.edu/reading | open" /></label>
              <label>研讨议程（每行：标题 | framing/presentation/commentary/discussion/synthesis | 负责人 | ISO时间 | 分钟）<textarea required={status === "published"} rows={7} value={seminarAgendaItems} onChange={(event) => setSeminarAgendaItems(event.target.value)} placeholder={"问题界定 | framing | 主持人 | 2033-09-01T09:00:00+08:00 | 20\n专题报告 | presentation | 报告人 | 2033-09-01T09:20:00+08:00 | 40\n集中讨论 | discussion | 与会者 | 2033-09-01T10:00:00+08:00 | 40\n总结与后续 | synthesis | 记录人 | 2033-09-01T10:40:00+08:00 | 20"} /></label>
              <label>讨论规则（每行一项）<textarea required={status === "published"} rows={4} value={seminarDiscussionRules} onChange={(event) => setSeminarDiscussionRules(event.target.value)} placeholder="发言须回应研究问题并说明证据来源" /></label>
              <label>记录与公开政策<textarea required={status === "published"} rows={3} value={seminarDocumentationPolicy} onChange={(event) => setSeminarDocumentationPolicy(event.target.value)} placeholder="说明是否录音、纪要审核、引述授权和公开范围" /></label>
              <label>会议纪要摘要<textarea rows={4} value={seminarMinutesSummary} onChange={(event) => setSeminarMinutesSummary(event.target.value)} placeholder="活动结束并由主办方核准后填写；未形成纪要可留空" /></label>
              <label>共识与待办（每行：consensus/open_question/follow_up | 内容 | 负责人可选）<textarea rows={5} value={seminarConsensusItems} onChange={(event) => setSeminarConsensusItems(event.target.value)} placeholder="follow_up | 补充开放数据许可比较 | 王老师" /></label>
              <label>权利与访问说明<textarea required={status === "published"} rows={3} value={rightsNote} onChange={(event) => setRightsNote(event.target.value)} placeholder="平台仅展示研讨会元数据与官方入口；预读材料、发言和纪要按来源许可与参与者授权访问。" /></label>
            </fieldset>
          ) : null}
          {eventType === "workshop" ? (
            <fieldset className="admin-specialized-fields">
              <legend>工作坊专属信息</legend>
              <p className="metadata-note">工作坊以可衡量学习目标、课前准备、现场动手任务和可交付成果为核心；不得用学术会议日程或研讨会讨论记录替代。</p>
              <div className="form-grid">
                <label>信息来源<input required={status === "published"} value={sourceName} onChange={(event) => setSourceName(event.target.value)} placeholder="主办高校、图书馆或科研机构" /></label>
                <label>来源链接<input required={status === "published"} type="url" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} placeholder="https://…" /></label>
                <label>适合程度<select required={status === "published"} value={workshopAudienceLevel} onChange={(event) => setWorkshopAudienceLevel(event.target.value as "beginner" | "intermediate" | "advanced" | "mixed")}><option value="beginner">入门</option><option value="intermediate">进阶</option><option value="advanced">高级</option><option value="mixed">混合程度</option></select></label>
                <label>成果官方入口<input type="url" value={workshopOutcomeUrl} onChange={(event) => setWorkshopOutcomeUrl(event.target.value)} placeholder="https://…（可选）" /></label>
              </div>
              <label>学习目标（每行一项）<textarea required={status === "published"} rows={4} value={workshopLearningObjectives} onChange={(event) => setWorkshopLearningObjectives(event.target.value)} placeholder="能够使用指定工具完成一份可复核的数据清洗记录" /></label>
              <label>先修要求<textarea required={status === "published"} rows={3} value={workshopPrerequisites} onChange={(event) => setWorkshopPrerequisites(event.target.value)} placeholder="说明知识、账号、软件准备；如无请明确填写“无先修要求”" /></label>
              <label>讲师与助教（每行：姓名 | 单位 | instructor/helper | 专长）<textarea required={status === "published"} rows={5} value={workshopInstructors} onChange={(event) => setWorkshopInstructors(event.target.value)} placeholder="李老师 | 高校图书馆 | instructor | 研究数据管理与可复现分析" /></label>
              <label>设备与软件准备（每行：名称 | hardware/software/account/dataset | required/recommended/provided | windows；macos；linux；web；other | HTTPS配置入口可选 | 说明可选）<textarea required={status === "published"} rows={6} value={workshopSetupItems} onChange={(event) => setWorkshopSetupItems(event.target.value)} placeholder="JupyterLab | software | required | windows；macos；linux | https://example.edu/setup | 课前完成安装测试" /></label>
              <label>动手任务（每行：标题 | guided/individual/pair/group | 分钟 | 预期产出）<textarea required={status === "published"} rows={6} value={workshopHandsOnTasks} onChange={(event) => setWorkshopHandsOnTasks(event.target.value)} placeholder="清洗开放数据集 | guided | 40 | 生成带处理日志的 CSV 文件" /></label>
              <label>材料包（每行：标题 | setup/lesson/dataset/code/slides/template/reference | HTTPS官方入口 | open/registered/institution/on_request）<textarea required={status === "published"} rows={6} value={workshopMaterials} onChange={(event) => setWorkshopMaterials(event.target.value)} placeholder="课前安装指南 | setup | https://example.edu/workshop/setup | open" /></label>
              <label>学员预期成果（每行一项）<textarea required={status === "published"} rows={4} value={workshopExpectedOutputs} onChange={(event) => setWorkshopExpectedOutputs(event.target.value)} placeholder="一份可复用的分析脚本与环境说明" /></label>
              <label>实际成果摘要<textarea rows={4} value={workshopOutcomeSummary} onChange={(event) => setWorkshopOutcomeSummary(event.target.value)} placeholder="活动结束并经主办方确认后填写；未形成成果可留空" /></label>
              <label>权利与访问说明<textarea required={status === "published"} rows={3} value={rightsNote} onChange={(event) => setRightsNote(event.target.value)} placeholder="平台仅展示工作坊元数据与官方材料入口；代码、数据和课件按来源许可访问，不缓存未授权文件。" /></label>
            </fieldset>
          ) : null}
        </div>
      </ResponsiveFormDialog>

      {tab === "events" ? (
        <>
          <div className="admin-event-toolbar">
            <div className="admin-event-types">
              <button className={typeFilter === "all" ? "active" : ""} onClick={() => setTypeFilter("all")}>全部</button>
              {eventTypes.map(([value, label]) => <button key={value} className={typeFilter === value ? "active" : ""} onClick={() => setTypeFilter(value)}>{label}</button>)}
            </div>
            <input value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="搜索活动" aria-label="搜索活动" />
          </div>
          <section className="admin-table admin-event-table">
            <div className="panel-head"><h3>活动列表</h3><span>共 {query.data?.total ?? 0} 条</span></div>
            <table>
              <thead><tr><th>活动</th><th>报名</th><th>状态</th><th>图片</th><th>操作</th></tr></thead>
              <tbody>{rows.map((row) => (
                <tr key={row.id}>
                  <td><div className="admin-event-name"><b>{row.title}</b><span>{row.subject}　{row.type}</span>
                    <small>开始（北京时间）：{row.startsAt.replace("T", " ") || "未设置"}</small>
                    <small>结束（北京时间）：{row.endsAt.replace("T", " ") || "未设置"}</small>
                    <small>报名截止（北京时间）：{row.registrationDeadline.replace("T", " ") || "未设置"}</small>
                    <small>{row.location}</small></div></td>
                  <td>{row.registrationCount} / {row.capacity || "不限"}</td>
                  <td><span className={`admin-status ${row.status}`}>{statusLabels[row.status] ?? row.status}</span></td>
                  <td>{row.coverImage ? <img className="admin-event-thumb" src={row.coverImage} alt="" /> : <span className="admin-event-thumb placeholder">EVENT</span>}</td>
                  <td className="admin-ops"><button onClick={() => startEdit(row)}>编辑</button>　{row.status === "archived" ? <button disabled={restore.isPending} onClick={() => restore.mutate(row.id)}>恢复发布</button> : <button disabled={remove.isPending} onClick={() => setPendingDelete({ id: row.id, title: row.title })}>归档</button>}</td>
                </tr>
              ))}</tbody>
            </table>
            {query.isLoading ? <div className="empty-state">读取中…</div> : null}
            {query.isError ? <div className="empty-state">加载失败，请重试　<button className="btn ghost" onClick={() => query.refetch()}>重试</button></div> : null}
            {query.isSuccess && rows.length === 0 ? <div className="empty-state">没有符合当前类型或关键词的活动。</div> : null}
            <AdminPagination page={page} total={query.data?.total ?? 0} pageSize={PAGE_SIZE} onChange={setPage} />
          </section>
        </>
      ) : (
        <section className="admin-table">
          <div className="panel-head"><h3>活动报名审核</h3><span>待审核 {registrationCount} 条 · 全部 {registrationsQuery.data?.items.length ?? 0} 条</span></div>
          <table>
            <thead><tr><th>活动</th><th>报名用户</th><th>邮箱</th><th>报名说明</th><th>状态</th><th>处理说明</th><th>操作</th></tr></thead>
            <tbody>{registrationsQuery.data?.items.map((row) => (
              <tr key={row.id}>
                <td>{row.eventTitle}</td><td>{row.userName}</td><td>{row.userEmail}</td><td>{row.note || "—"}</td>
                <td><span className={`admin-status ${row.status}`}>{registrationStatusLabels[row.status] ?? row.status}</span></td>
                <td>{row.reviewNote ? <span title={row.reviewNote}>{row.reviewNote}</span> : row.reviewedAt ? "已处理" : "—"}</td>
                <td className="admin-ops">{row.status === "pending" ? (<>
                  <button disabled={reviewRegistration.isPending} onClick={() => reviewRegistration.mutate({ id: Number(row.id), submissionVersion: row.submissionVersion, approved: true })}>通过</button>
                  <button disabled={reviewRegistration.isPending} onClick={() => openRegistrationReject(row)}>驳回</button>
                </>) : <span className="admin-ops-done">已处理</span>}</td>
              </tr>
            ))}</tbody>
          </table>
          {registrationsQuery.isLoading ? <div className="empty-state">读取中…</div> : null}
          {registrationsQuery.isError ? <div className="empty-state">加载失败，请重试　<button className="btn ghost" onClick={() => registrationsQuery.refetch()}>重试</button></div> : null}
          {registrationsQuery.isSuccess && registrationsQuery.data.items.length === 0 ? <div className="empty-state">暂无报名记录。</div> : null}
        </section>
      )}
      <ResponsiveFormDialog
        open={Boolean(pendingRegistrationReject)}
        title="填写报名驳回原因"
        description={pendingRegistrationReject ? `活动：${pendingRegistrationReject.eventTitle}` : undefined}
        onClose={() => {
          if (!reviewRegistration.isPending) {
            setPendingRegistrationReject(null);
            setRegistrationRejectReason("");
          }
        }}
        dismissible={!reviewRegistration.isPending}
        onSubmit={submitRegistrationReject}
        size="compact"
        actions={<>
          <button className="btn ghost" type="button" disabled={reviewRegistration.isPending} onClick={() => {
            setPendingRegistrationReject(null);
            setRegistrationRejectReason("");
          }}>取消</button>
          <button className="btn primary" type="submit" disabled={reviewRegistration.isPending || !registrationRejectReason.trim()}>
            {reviewRegistration.isPending ? "正在保存…" : "确认驳回"}
          </button>
        </>}
      >
        <label>
          <span>驳回原因</span>
          <textarea
            required
            rows={5}
            maxLength={500}
            value={registrationRejectReason}
            onChange={(event) => setRegistrationRejectReason(event.target.value)}
            placeholder="请填写申请人可理解的处理原因"
            aria-describedby="registration-reject-reason-hint"
          />
          <small id="registration-reject-reason-hint">原因会保存到报名记录、审核日志和站内通知中。</small>
        </label>
      </ResponsiveFormDialog>
      <ConfirmDialog open={Boolean(pendingDelete)} title="归档活动" description={pendingDelete ? `确定归档「${pendingDelete.title}」吗？归档后公开页隐藏，报名与审计记录保留，可在补齐发布信息后恢复。` : undefined} confirmText="归档" onConfirm={() => { if (pendingDelete) remove.mutate(pendingDelete.id); setPendingDelete(null); }} onCancel={() => setPendingDelete(null)} />
    </section>
  );
}
