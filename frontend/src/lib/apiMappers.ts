import type { EventItem } from "@/mock/events";
import type { ExpertItem } from "@/mock/experts";
import type { FrontierItem, FrontierType } from "@/mock/frontier";
import type { JournalItem } from "@/mock/journals";
import type { Subject } from "@/lib/constants";
import { frontierPublishedAtInput } from "./frontierPublishedAt";

const eventTypeLabels = {
  conference: "学术会议",
  competition: "学术竞赛",
  salon: "学术沙龙",
  forum: "学术论坛",
  seminar: "学术研讨会",
  workshop: "工作坊"
} as const;

const frontierTypeLabels = {
  conference: "学术会议",
  report: "研究报告",
  news: "行业新闻",
  standard: "行业标准",
  trend: "前沿趋势"
} as const;

export const eventTypeValues = Object.fromEntries(
  Object.entries(eventTypeLabels).map(([value, label]) => [label, value])
) as Record<EventItem["type"], keyof typeof eventTypeLabels>;

export const frontierTypeValues = Object.fromEntries(
  Object.entries(frontierTypeLabels).map(([value, label]) => [label, value])
) as Record<FrontierType, keyof typeof frontierTypeLabels>;

export function mapDatabaseJournal(item: {
  id: number; name: string; englishName: string | null; issn: string | null; eissn?: string | null; subject: string;
  publisher: string | null; publicationPeriod: string | null; language: string | null;
  description: string | null; journalScope?: string | null; url?: string | null; submissionUrl?: string | null;
  authorGuidelinesUrl?: string | null; indexingInfo?: string | null; openAccessPolicy?: string | null;
  journalAccessMode?: "open_access" | "hybrid" | "subscription" | "unknown" | null;
  licenseName?: string | null; licenseUrl?: string | null; accessNote?: string | null;
  latestIssueLabel?: string | null; latestIssuePublishedAt?: Date | string | null; latestIssueUrl?: string | null;
  latestIssueContents?: unknown; metadataSourceName?: string | null; metadataSourceUrl?: string | null;
  rightsNote?: string | null;
  metadataVerifiedAt?: Date | string | null; isCore: boolean;
}): JournalItem {
  return {
    id: `db-journal-${item.id}`,
    name: item.name,
    englishName: item.englishName ?? item.name,
    issn: item.issn ?? "待官网核验",
    eissn: item.eissn ?? undefined,
    subject: item.subject as Subject,
    publisher: item.publisher ?? "未填写出版机构",
    period: item.publicationPeriod ?? "以期刊官网为准",
    language: item.language ?? "未填写",
    direction: item.description ?? `${item.subject}领域代表性期刊`,
    isCore: item.isCore,
    reviewCycle: "查看已审核用户实测",
    acceptanceNote: "结合选题契合度、方法质量和理论贡献综合判断",
    pitfallNote: "投稿前以期刊官网最新指南为准",
    officialUrl: item.url ?? undefined,
    submissionUrl: item.submissionUrl ?? undefined,
    authorGuidelinesUrl: item.authorGuidelinesUrl ?? undefined,
    scope: item.journalScope ?? undefined,
    indexingInfo: item.indexingInfo ?? undefined,
    openAccessPolicy: item.openAccessPolicy ?? undefined,
    journalAccessMode: item.journalAccessMode ?? "unknown",
    licenseName: item.licenseName ?? undefined,
    licenseUrl: item.licenseUrl ?? undefined,
    accessNote: item.accessNote ?? undefined,
    latestIssueLabel: item.latestIssueLabel ?? undefined,
    latestIssuePublishedAt: item.latestIssuePublishedAt ? new Date(item.latestIssuePublishedAt).toISOString() : undefined,
    latestIssueUrl: item.latestIssueUrl ?? undefined,
    latestIssueContents: Array.isArray(item.latestIssueContents)
      ? item.latestIssueContents.filter((entry): entry is { title: string; authors?: string; landingUrl: string; access: "open" | "restricted" | "unknown" } => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.title === "string" && typeof value.landingUrl === "string" && ["open", "restricted", "unknown"].includes(String(value.access));
      })
      : undefined,
    metadataSourceName: item.metadataSourceName ?? undefined,
    metadataSourceUrl: item.metadataSourceUrl ?? undefined,
    rightsNote: item.rightsNote ?? undefined,
    metadataVerifiedAt: item.metadataVerifiedAt ? new Date(item.metadataVerifiedAt).toISOString() : undefined
  };
}

export function mapDatabaseEvent(item: {
  id: number; title: string; eventType: keyof typeof eventTypeLabels; subject: string;
  location: string; startsAt: Date | string; endsAt?: Date | string | null; capacity: number;
  registrationCount?: number; isUpcoming?: boolean; status: string; description: string | null;
  organizer?: string | null; coOrganizer?: string | null; officialUrl?: string | null; noticeUrl?: string | null;
  registrationUrl?: string | null; materialsUrl?: string | null; registrationDeadline?: Date | string | null;
  agenda?: unknown; guests?: unknown; participationNotes?: string | null; feeInfo?: string | null;
  contactInfo?: string | null; changeNotice?: string | null; metadataVerifiedAt?: Date | string | null;
  competitionTracks?: unknown; eligibility?: string | null; teamRules?: string | null;
  competitionSchedule?: unknown; submissionRequirements?: string | null; judgingCriteria?: unknown;
  awards?: unknown; appealProcess?: string | null; sourceName?: string | null; sourceUrl?: string | null;
  rightsNote?: string | null;
  salonTheme?: string | null; salonFacilitators?: unknown; salonCapacityNote?: string | null;
  salonDiscussionRules?: unknown; salonPreReadingItems?: unknown; salonDiscussionPrompts?: unknown;
  salonExchangeRecordSummary?: string | null; salonExchangeRecordUrl?: string | null;
  forumTheme?: string | null; forumKeynote?: string | null; forumModerators?: unknown; forumSpeakers?: unknown;
  forumSessions?: unknown; forumAudience?: string | null; forumCapacityNote?: string | null;
  forumRegistrationNotes?: string | null; forumInteractionRules?: unknown; forumResourceLinks?: unknown;
  forumOutcomeSummary?: string | null;
  seminarResearchQuestions?: unknown; seminarParticipationMode?: string | null; seminarParticipantCriteria?: string | null;
  seminarContributors?: unknown; seminarPreReadingItems?: unknown; seminarAgendaItems?: unknown;
  seminarDiscussionRules?: unknown; seminarDocumentationPolicy?: string | null; seminarMinutesSummary?: string | null;
  seminarMinutesUrl?: string | null; seminarConsensusItems?: unknown;
  workshopLearningObjectives?: unknown; workshopAudienceLevel?: string | null; workshopPrerequisites?: string | null;
  workshopInstructors?: unknown; workshopSetupItems?: unknown; workshopHandsOnTasks?: unknown; workshopMaterials?: unknown;
  workshopExpectedOutputs?: unknown; workshopOutcomeSummary?: string | null; workshopOutcomeUrl?: string | null;
}): EventItem {
  const startsAt = new Date(item.startsAt);
  const endsAt = item.endsAt ? new Date(item.endsAt) : undefined;
  const hasEnded = item.isUpcoming === false || (endsAt ?? startsAt).getTime() <= Date.now();
  const startsSoon = startsAt.getTime() - Date.now() <= 7 * 24 * 60 * 60 * 1000;
  const capacity = Math.max(0, item.capacity);
  return {
    id: `db-event-${item.id}`,
    title: item.title,
    type: eventTypeLabels[item.eventType],
    subject: item.subject as Subject,
    location: item.location,
    date: new Date(startsAt.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10),
    startsAt: startsAt.toISOString(),
    endsAt: endsAt?.toISOString(),
    capacity,
    attendees: item.registrationCount ?? 0,
    status: hasEnded ? "已结束" : startsSoon ? "即将开始" : "报名中",
    summary: item.description ?? `${item.subject}学术活动`,
    organizer: item.organizer ?? undefined,
    coOrganizer: item.coOrganizer ?? undefined,
    officialUrl: item.officialUrl ?? undefined,
    noticeUrl: item.noticeUrl ?? undefined,
    registrationUrl: item.registrationUrl ?? undefined,
    materialsUrl: item.materialsUrl ?? undefined,
    registrationDeadline: item.registrationDeadline ? new Date(item.registrationDeadline).toISOString() : undefined,
    agenda: Array.isArray(item.agenda) ? item.agenda.filter((line): line is string => typeof line === "string") : undefined,
    guests: Array.isArray(item.guests) ? item.guests.filter((line): line is string => typeof line === "string") : undefined,
    participationNotes: item.participationNotes ?? undefined,
    feeInfo: item.feeInfo ?? undefined,
    contactInfo: item.contactInfo ?? undefined,
    changeNotice: item.changeNotice ?? undefined,
    competitionTracks: Array.isArray(item.competitionTracks) ? item.competitionTracks.filter((line): line is string => typeof line === "string") : undefined,
    eligibility: item.eligibility ?? undefined,
    teamRules: item.teamRules ?? undefined,
    competitionSchedule: Array.isArray(item.competitionSchedule) ? item.competitionSchedule.filter((line): line is string => typeof line === "string") : undefined,
    submissionRequirements: item.submissionRequirements ?? undefined,
    judgingCriteria: Array.isArray(item.judgingCriteria) ? item.judgingCriteria.filter((line): line is string => typeof line === "string") : undefined,
    awards: Array.isArray(item.awards) ? item.awards.filter((line): line is string => typeof line === "string") : undefined,
    appealProcess: item.appealProcess ?? undefined,
    salonTheme: item.salonTheme ?? undefined,
    salonFacilitators: Array.isArray(item.salonFacilitators) ? item.salonFacilitators.filter((line): line is string => typeof line === "string") : undefined,
    salonCapacityNote: item.salonCapacityNote ?? undefined,
    salonDiscussionRules: Array.isArray(item.salonDiscussionRules) ? item.salonDiscussionRules.filter((line): line is string => typeof line === "string") : undefined,
    salonPreReadingItems: Array.isArray(item.salonPreReadingItems)
      ? item.salonPreReadingItems.filter((entry): entry is { title: string; sourceName: string; officialUrl: string; access: "open" | "restricted" | "unknown" } => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.title === "string" && typeof value.sourceName === "string" && typeof value.officialUrl === "string"
          && ["open", "restricted", "unknown"].includes(String(value.access));
      })
      : undefined,
    salonDiscussionPrompts: Array.isArray(item.salonDiscussionPrompts) ? item.salonDiscussionPrompts.filter((line): line is string => typeof line === "string") : undefined,
    salonExchangeRecordSummary: item.salonExchangeRecordSummary ?? undefined,
    salonExchangeRecordUrl: item.salonExchangeRecordUrl ?? undefined,
    forumTheme: item.forumTheme ?? undefined,
    forumKeynote: item.forumKeynote ?? undefined,
    forumModerators: Array.isArray(item.forumModerators) ? item.forumModerators.filter((line): line is string => typeof line === "string") : undefined,
    forumSpeakers: Array.isArray(item.forumSpeakers)
      ? item.forumSpeakers.filter((entry): entry is { name: string; institution: string; role: string } => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.name === "string" && typeof value.institution === "string" && typeof value.role === "string";
      })
      : undefined,
    forumSessions: Array.isArray(item.forumSessions)
      ? item.forumSessions.filter((entry): entry is { title: string; kind: "main" | "sub"; moderator: string; startsAt: string; topics: string[] } => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.title === "string" && ["main", "sub"].includes(String(value.kind))
          && typeof value.moderator === "string" && typeof value.startsAt === "string"
          && Array.isArray(value.topics) && value.topics.every((topic) => typeof topic === "string");
      })
      : undefined,
    forumAudience: item.forumAudience ?? undefined,
    forumCapacityNote: item.forumCapacityNote ?? undefined,
    forumRegistrationNotes: item.forumRegistrationNotes ?? undefined,
    forumInteractionRules: Array.isArray(item.forumInteractionRules) ? item.forumInteractionRules.filter((line): line is string => typeof line === "string") : undefined,
    forumResourceLinks: Array.isArray(item.forumResourceLinks)
      ? item.forumResourceLinks.filter((entry): entry is { title: string; kind: "material" | "livestream" | "replay" | "outcome"; officialUrl: string; access: "open" | "restricted" | "unknown" } => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.title === "string" && ["material", "livestream", "replay", "outcome"].includes(String(value.kind))
          && typeof value.officialUrl === "string" && ["open", "restricted", "unknown"].includes(String(value.access));
      })
      : undefined,
    forumOutcomeSummary: item.forumOutcomeSummary ?? undefined,
    seminarResearchQuestions: Array.isArray(item.seminarResearchQuestions) ? item.seminarResearchQuestions.filter((line): line is string => typeof line === "string") : undefined,
    seminarParticipationMode: ["open", "application", "invitation"].includes(String(item.seminarParticipationMode)) ? item.seminarParticipationMode as "open" | "application" | "invitation" : undefined,
    seminarParticipantCriteria: item.seminarParticipantCriteria ?? undefined,
    seminarContributors: Array.isArray(item.seminarContributors)
      ? item.seminarContributors.filter((entry): entry is { name: string; institution: string; role: "chair" | "presenter" | "discussant" | "rapporteur" } => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.name === "string" && typeof value.institution === "string"
          && ["chair", "presenter", "discussant", "rapporteur"].includes(String(value.role));
      }) : undefined,
    seminarPreReadingItems: Array.isArray(item.seminarPreReadingItems)
      ? item.seminarPreReadingItems.filter((entry): entry is { title: string; sourceName: string; officialLandingUrl: string; access: "open" | "registered" | "invited" | "on_request" } => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.title === "string" && typeof value.sourceName === "string" && typeof value.officialLandingUrl === "string"
          && ["open", "registered", "invited", "on_request"].includes(String(value.access));
      }) : undefined,
    seminarAgendaItems: Array.isArray(item.seminarAgendaItems)
      ? item.seminarAgendaItems.filter((entry): entry is { title: string; phase: "framing" | "presentation" | "commentary" | "discussion" | "synthesis"; lead: string; startsAt: string; durationMinutes: number } => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.title === "string" && ["framing", "presentation", "commentary", "discussion", "synthesis"].includes(String(value.phase))
          && typeof value.lead === "string" && typeof value.startsAt === "string" && typeof value.durationMinutes === "number";
      }) : undefined,
    seminarDiscussionRules: Array.isArray(item.seminarDiscussionRules) ? item.seminarDiscussionRules.filter((line): line is string => typeof line === "string") : undefined,
    seminarDocumentationPolicy: item.seminarDocumentationPolicy ?? undefined,
    seminarMinutesSummary: item.seminarMinutesSummary ?? undefined,
    seminarMinutesUrl: item.seminarMinutesUrl ?? undefined,
    seminarConsensusItems: Array.isArray(item.seminarConsensusItems)
      ? item.seminarConsensusItems.filter((entry): entry is { kind: "consensus" | "open_question" | "follow_up"; statement: string; owner?: string } => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return ["consensus", "open_question", "follow_up"].includes(String(value.kind)) && typeof value.statement === "string"
          && (value.owner === undefined || typeof value.owner === "string");
      }) : undefined,
    workshopLearningObjectives: Array.isArray(item.workshopLearningObjectives) ? item.workshopLearningObjectives.filter((line): line is string => typeof line === "string") : undefined,
    workshopAudienceLevel: ["beginner", "intermediate", "advanced", "mixed"].includes(String(item.workshopAudienceLevel))
      ? item.workshopAudienceLevel as "beginner" | "intermediate" | "advanced" | "mixed" : undefined,
    workshopPrerequisites: item.workshopPrerequisites ?? undefined,
    workshopInstructors: Array.isArray(item.workshopInstructors)
      ? item.workshopInstructors.filter((entry): entry is { name: string; institution: string; role: "instructor" | "helper"; expertise: string } => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.name === "string" && typeof value.institution === "string"
          && ["instructor", "helper"].includes(String(value.role)) && typeof value.expertise === "string";
      }) : undefined,
    workshopSetupItems: Array.isArray(item.workshopSetupItems)
      ? item.workshopSetupItems.filter((entry): entry is NonNullable<EventItem["workshopSetupItems"]>[number] => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.name === "string" && ["hardware", "software", "account", "dataset"].includes(String(value.kind))
          && ["required", "recommended", "provided"].includes(String(value.requirement))
          && (value.platforms === undefined || (Array.isArray(value.platforms) && value.platforms.every((platform) => ["windows", "macos", "linux", "web", "other"].includes(String(platform)))))
          && (value.setupUrl === undefined || typeof value.setupUrl === "string") && (value.note === undefined || typeof value.note === "string");
      }) : undefined,
    workshopHandsOnTasks: Array.isArray(item.workshopHandsOnTasks)
      ? item.workshopHandsOnTasks.filter((entry): entry is NonNullable<EventItem["workshopHandsOnTasks"]>[number] => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.title === "string" && ["guided", "individual", "pair", "group"].includes(String(value.mode))
          && typeof value.durationMinutes === "number" && typeof value.expectedOutput === "string";
      }) : undefined,
    workshopMaterials: Array.isArray(item.workshopMaterials)
      ? item.workshopMaterials.filter((entry): entry is NonNullable<EventItem["workshopMaterials"]>[number] => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.title === "string" && ["setup", "lesson", "dataset", "code", "slides", "template", "reference"].includes(String(value.kind))
          && typeof value.officialUrl === "string" && ["open", "registered", "institution", "on_request"].includes(String(value.access));
      }) : undefined,
    workshopExpectedOutputs: Array.isArray(item.workshopExpectedOutputs) ? item.workshopExpectedOutputs.filter((line): line is string => typeof line === "string") : undefined,
    workshopOutcomeSummary: item.workshopOutcomeSummary ?? undefined,
    workshopOutcomeUrl: item.workshopOutcomeUrl ?? undefined,
    sourceName: item.sourceName ?? undefined,
    sourceUrl: item.sourceUrl ?? undefined,
    rightsNote: item.rightsNote ?? undefined,
    metadataVerifiedAt: item.metadataVerifiedAt ? new Date(item.metadataVerifiedAt).toISOString() : undefined
  };
}

export function mapDatabaseExpert(item: {
  id: number; name: string; title: string | null; institution: string | null; subject: string;
  bio?: string | null; researchAreas?: unknown; influenceScore: number; verified?: boolean;
  avatarUrl?: string | null;
  publicationsCount?: number | null; projectsCount?: number | null; consultationCount?: number | null;
  consultationAvailable?: boolean; residencyStatus?: "bound" | "claimed_pending_review" | "public_unclaimed";
  institutionHomepageUrl?: string | null; academicHomepageUrl?: string | null;
  profileSourceName?: string | null; profileSourceUrl?: string | null; rightsNote?: string | null;
  metadataVerifiedAt?: Date | string | null;
}): ExpertItem {
  const researchAreas = Array.isArray(item.researchAreas)
    ? item.researchAreas.filter((area): area is string => typeof area === "string" && Boolean(area.trim()))
    : [];
  return {
    id: `db-expert-${item.id}`,
    name: item.name,
    title: item.title?.trim() || "未提供",
    institution: item.institution?.trim() || "未提供",
    subject: item.subject as Subject,
    researchAreas,
    influence: item.influenceScore,
    papers: typeof item.publicationsCount === "number" ? item.publicationsCount : undefined,
    projects: typeof item.projectsCount === "number" ? item.projectsCount : undefined,
    consultations: typeof item.consultationCount === "number" ? item.consultationCount : undefined,
    bio: item.bio?.trim() || undefined,
    avatarUrl: item.avatarUrl ?? undefined,
    verified: item.verified === true,
    residencyStatus: item.residencyStatus ?? "public_unclaimed",
    consultationAvailable: item.consultationAvailable === true,
    institutionHomepageUrl: item.institutionHomepageUrl ?? undefined,
    academicHomepageUrl: item.academicHomepageUrl ?? undefined,
    profileSourceName: item.profileSourceName ?? undefined,
    profileSourceUrl: item.profileSourceUrl ?? undefined,
    rightsNote: item.rightsNote ?? undefined,
    metadataVerifiedAt: item.metadataVerifiedAt ? new Date(item.metadataVerifiedAt).toISOString() : undefined
  };
}

export function mapDatabaseFrontier(item: {
  id: number; subject: string; newsType: keyof typeof frontierTypeLabels; title: string;
  sourceName: string | null; sourceUrl?: string | null; author?: string | null;
  publishedAt: Date | string | null; summary: string; body?: string | null; highlights?: unknown;
  officialDocumentUrl?: string | null; documentNumber?: string | null; versionLabel?: string | null;
  issuingBody?: string | null; effectiveAt?: Date | string | null; methodology?: string | null;
  dataSources?: unknown; relatedEventTitle?: string | null; relatedEventUrl?: string | null;
  correctionNotice?: string | null; evidenceSources?: unknown; rightsNote?: string | null;
  metadataVerifiedAt?: Date | string | null;
}): FrontierItem {
  return {
    id: `db-frontier-${item.id}`,
    subject: item.subject as Subject,
    type: frontierTypeLabels[item.newsType],
    title: item.title,
    source: item.sourceName ?? "学科前沿编辑部",
    date: frontierPublishedAtInput(item.publishedAt).slice(0, 10) || "待更新",
    summary: item.summary,
    highlights: Array.isArray(item.highlights) ? item.highlights.filter((line): line is string => typeof line === "string") : [],
    sourceUrl: item.sourceUrl ?? undefined,
    author: item.author ?? undefined,
    body: item.body ?? undefined,
    officialDocumentUrl: item.officialDocumentUrl ?? undefined,
    documentNumber: item.documentNumber ?? undefined,
    versionLabel: item.versionLabel ?? undefined,
    issuingBody: item.issuingBody ?? undefined,
    effectiveAt: item.effectiveAt ? new Date(item.effectiveAt).toISOString().slice(0, 10) : undefined,
    methodology: item.methodology ?? undefined,
    dataSources: Array.isArray(item.dataSources) ? item.dataSources.filter((line): line is string => typeof line === "string") : undefined,
    relatedEventTitle: item.relatedEventTitle ?? undefined,
    relatedEventUrl: item.relatedEventUrl ?? undefined,
    correctionNotice: item.correctionNotice ?? undefined,
    evidenceSources: Array.isArray(item.evidenceSources) ? item.evidenceSources.filter((line): line is string => typeof line === "string") : undefined,
    rightsNote: item.rightsNote ?? undefined,
    metadataVerifiedAt: item.metadataVerifiedAt ? new Date(item.metadataVerifiedAt).toISOString() : undefined
  };
}
