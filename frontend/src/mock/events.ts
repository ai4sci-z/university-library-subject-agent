import { subjects, type Subject } from "@/lib/constants";

export interface EventItem {
  id: string;
  title: string;
  type: "学术会议" | "学术竞赛" | "学术沙龙" | "学术论坛" | "学术研讨会" | "工作坊";
  subject: Subject;
  location: string;
  date: string;
  startsAt?: string;
  endsAt?: string;
  capacity: number;
  attendees: number;
  status: "报名中" | "即将开始" | "已结束";
  summary: string;
  organizer?: string;
  coOrganizer?: string;
  officialUrl?: string;
  noticeUrl?: string;
  registrationUrl?: string;
  materialsUrl?: string;
  registrationDeadline?: string;
  agenda?: string[];
  guests?: string[];
  participationNotes?: string;
  feeInfo?: string;
  contactInfo?: string;
  changeNotice?: string;
  competitionTracks?: string[];
  eligibility?: string;
  teamRules?: string;
  competitionSchedule?: string[];
  submissionRequirements?: string;
  judgingCriteria?: string[];
  awards?: string[];
  appealProcess?: string;
  salonTheme?: string;
  salonFacilitators?: string[];
  salonCapacityNote?: string;
  salonDiscussionRules?: string[];
  salonPreReadingItems?: Array<{ title: string; sourceName: string; officialUrl: string; access: "open" | "restricted" | "unknown" }>;
  salonDiscussionPrompts?: string[];
  salonExchangeRecordSummary?: string;
  salonExchangeRecordUrl?: string;
  forumTheme?: string;
  forumKeynote?: string;
  forumModerators?: string[];
  forumSpeakers?: Array<{ name: string; institution: string; role: string }>;
  forumSessions?: Array<{ title: string; kind: "main" | "sub"; moderator: string; startsAt: string; topics: string[] }>;
  forumAudience?: string;
  forumCapacityNote?: string;
  forumRegistrationNotes?: string;
  forumInteractionRules?: string[];
  forumResourceLinks?: Array<{ title: string; kind: "material" | "livestream" | "replay" | "outcome"; officialUrl: string; access: "open" | "restricted" | "unknown" }>;
  forumOutcomeSummary?: string;
  seminarResearchQuestions?: string[];
  seminarParticipationMode?: "open" | "application" | "invitation";
  seminarParticipantCriteria?: string;
  seminarContributors?: Array<{ name: string; institution: string; role: "chair" | "presenter" | "discussant" | "rapporteur" }>;
  seminarPreReadingItems?: Array<{ title: string; sourceName: string; officialLandingUrl: string; access: "open" | "registered" | "invited" | "on_request" }>;
  seminarAgendaItems?: Array<{ title: string; phase: "framing" | "presentation" | "commentary" | "discussion" | "synthesis"; lead: string; startsAt: string; durationMinutes: number }>;
  seminarDiscussionRules?: string[];
  seminarDocumentationPolicy?: string;
  seminarMinutesSummary?: string;
  seminarMinutesUrl?: string;
  seminarConsensusItems?: Array<{ kind: "consensus" | "open_question" | "follow_up"; statement: string; owner?: string }>;
  workshopLearningObjectives?: string[];
  workshopAudienceLevel?: "beginner" | "intermediate" | "advanced" | "mixed";
  workshopPrerequisites?: string;
  workshopInstructors?: Array<{ name: string; institution: string; role: "instructor" | "helper"; expertise: string }>;
  workshopSetupItems?: Array<{ name: string; kind: "hardware" | "software" | "account" | "dataset"; requirement: "required" | "recommended" | "provided"; platforms?: Array<"windows" | "macos" | "linux" | "web" | "other">; setupUrl?: string; note?: string }>;
  workshopHandsOnTasks?: Array<{ title: string; mode: "guided" | "individual" | "pair" | "group"; durationMinutes: number; expectedOutput: string }>;
  workshopMaterials?: Array<{ title: string; kind: "setup" | "lesson" | "dataset" | "code" | "slides" | "template" | "reference"; officialUrl: string; access: "open" | "registered" | "institution" | "on_request" }>;
  workshopExpectedOutputs?: string[];
  workshopOutcomeSummary?: string;
  workshopOutcomeUrl?: string;
  sourceName?: string;
  sourceUrl?: string;
  rightsNote?: string;
  metadataVerifiedAt?: string;
}

const types: EventItem["type"][] = ["学术会议", "学术竞赛", "学术沙龙", "学术论坛", "学术研讨会", "工作坊"];
const topics: Record<Subject, string> = { 哲学:"技术哲学与智能社会",经济学:"数字经济与产业发展",法学:"数据法治与算法规制",教育学:"教育数字化与学习科学",文学:"数字人文与文学研究",历史学:"数字史学与文化记忆",理学:"量子科技与基础科学",工学:"智能制造与工程创新",农学:"智慧农业与粮食安全",医学:"循证医学与健康数据",管理学:"知识管理与组织创新",艺术学:"计算艺术与数字遗产",交叉学科:"生成式人工智能与科研创新" };

export const events: EventItem[] = subjects.flatMap((subject, subjectIndex) =>
  Array.from({ length: 3 }, (_, eventIndex) => {
    const serial = subjectIndex * 3 + eventIndex + 1;
    const type = types[(subjectIndex + eventIndex) % types.length];
    return {
      id: `event-${String(serial).padStart(3,"0")}`,
      title: `2026 ${topics[subject]}${type}`,
      type,
      subject,
      location: eventIndex === 0 ? "线上会议" : `${["北京", "上海", "南京", "武汉", "杭州"][(subjectIndex + eventIndex) % 5]} · 高校报告厅`,
      date: `2026-${String(8 + (eventIndex % 3)).padStart(2,"0")}-${String(5 + ((subjectIndex * 2 + eventIndex) % 24)).padStart(2,"0")}`,
      capacity: 100 + serial * 15,
      attendees: 42 + serial * 7,
      status: serial % 7 === 0 ? "即将开始" : "报名中",
      summary: `围绕${topics[subject]}设置主题报告、圆桌交流和研究方法分享，面向高校师生开放。`
    };
  })
);
