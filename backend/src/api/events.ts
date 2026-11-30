import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, inArray, like, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, events, registrations } from "../db/schema.js";
import { adminProcedure, publicProcedure, router } from "../trpc.js";
import { buildAuditRecord } from "../lib/audit.js";
import { eventCalendar } from "../lib/event-calendar.js";
import { notifyEventChange } from "../lib/event-notifications.js";
import { idInput, listInput } from "./shared.js";

const eventType = z.enum(["conference", "competition", "salon", "forum", "seminar", "workshop"]);
const eventStatus = z.enum(["draft", "pending", "published", "rejected", "archived"]);
const httpsUrl = z.string().trim().url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password;
}, "官方入口必须使用 HTTPS 且不得包含用户凭据");
const boundedLines = z.array(z.string().trim().min(1).max(500)).min(1).max(30);
const seminarBoundedLines = z.array(z.string().trim().min(1).max(500)).min(1).max(20);
const salonPreReadingItem = z.object({
  title: z.string().trim().min(1).max(255),
  sourceName: z.string().trim().min(1).max(160),
  officialUrl: httpsUrl,
  access: z.enum(["open", "restricted", "unknown"])
}).strict();
const salonPreReadingItems = z.array(salonPreReadingItem).min(1).max(20);
const forumSpeaker = z.object({
  name: z.string().trim().min(1).max(120),
  institution: z.string().trim().min(1).max(160),
  role: z.string().trim().min(1).max(120)
}).strict();
const forumSpeakers = z.array(forumSpeaker).min(1).max(50);
const forumSession = z.object({
  title: z.string().trim().min(1).max(255),
  kind: z.enum(["main", "sub"]),
  moderator: z.string().trim().min(1).max(160),
  startsAt: z.string().trim().min(1).max(80),
  topics: z.array(z.string().trim().min(1).max(500)).min(1).max(20)
}).strict();
const forumSessions = z.array(forumSession).min(1).max(50);
const forumResourceLink = z.object({
  title: z.string().trim().min(1).max(255),
  kind: z.enum(["material", "livestream", "replay", "outcome"]),
  officialUrl: httpsUrl,
  access: z.enum(["open", "restricted", "unknown"])
}).strict();
const forumResourceLinks = z.array(forumResourceLink).min(1).max(30);
const seminarContributor = z.object({
  name: z.string().trim().min(1).max(120),
  institution: z.string().trim().min(1).max(160),
  role: z.enum(["chair", "presenter", "discussant", "rapporteur"])
}).strict();
const seminarContributors = z.array(seminarContributor).min(1).max(40);
const seminarPreReadingItem = z.object({
  title: z.string().trim().min(1).max(255),
  sourceName: z.string().trim().min(1).max(160),
  officialLandingUrl: httpsUrl,
  access: z.enum(["open", "registered", "invited", "on_request"])
}).strict();
const seminarPreReadingItems = z.array(seminarPreReadingItem).min(1).max(30);
const seminarAgendaItem = z.object({
  title: z.string().trim().min(1).max(255),
  phase: z.enum(["framing", "presentation", "commentary", "discussion", "synthesis"]),
  lead: z.string().trim().min(1).max(160),
  startsAt: z.string().trim().datetime({ offset: true }),
  durationMinutes: z.number().int().min(5).max(480)
}).strict();
const seminarAgendaItems = z.array(seminarAgendaItem).min(2).max(40);
const seminarConsensusItem = z.object({
  kind: z.enum(["consensus", "open_question", "follow_up"]),
  statement: z.string().trim().min(1).max(1_000),
  owner: z.string().trim().min(1).max(160).optional()
}).strict();
const seminarConsensusItems = z.array(seminarConsensusItem).max(30);
const workshopBoundedLines = z.array(z.string().trim().min(1).max(1_000)).min(1).max(20);
const workshopInstructor = z.object({
  name: z.string().trim().min(1).max(120),
  institution: z.string().trim().min(1).max(160),
  role: z.enum(["instructor", "helper"]),
  expertise: z.string().trim().min(1).max(500)
}).strict();
const workshopInstructors = z.array(workshopInstructor).min(1).max(40).superRefine((items, context) => {
  if (!items.some((item) => item.role === "instructor")) {
    context.addIssue({ code: "custom", message: "工作坊至少需要一名讲师" });
  }
});
const workshopSetupItem = z.object({
  name: z.string().trim().min(1).max(255),
  kind: z.enum(["hardware", "software", "account", "dataset"]),
  requirement: z.enum(["required", "recommended", "provided"]),
  platforms: z.array(z.enum(["windows", "macos", "linux", "web", "other"])).min(1).max(5).optional(),
  setupUrl: httpsUrl.optional(),
  note: z.string().trim().min(1).max(1_000).optional()
}).strict().superRefine((item, context) => {
  if (item.requirement === "required" && ["software", "account", "dataset"].includes(item.kind) && !item.setupUrl) {
    context.addIssue({ code: "custom", path: ["setupUrl"], message: "必需的软件、账号或数据集必须提供 HTTPS 配置入口" });
  }
});
const workshopSetupItems = z.array(workshopSetupItem).min(1).max(50);
const workshopHandsOnTask = z.object({
  title: z.string().trim().min(1).max(255),
  mode: z.enum(["guided", "individual", "pair", "group"]),
  durationMinutes: z.number().int().min(5).max(480),
  expectedOutput: z.string().trim().min(1).max(1_000)
}).strict();
const workshopHandsOnTasks = z.array(workshopHandsOnTask).min(1).max(40);
const workshopMaterial = z.object({
  title: z.string().trim().min(1).max(255),
  kind: z.enum(["setup", "lesson", "dataset", "code", "slides", "template", "reference"]),
  officialUrl: httpsUrl,
  access: z.enum(["open", "registered", "institution", "on_request"])
}).strict();
const workshopMaterials = z.array(workshopMaterial).min(1).max(40);
const eventListInput = listInput.extend({
  type: z.union([eventType, z.literal("全部活动")]).optional()
});
const eventFields = z.object({
  title: z.string().trim().min(1).max(255),
  subject: z.string().trim().min(1).max(40),
  eventType,
  location: z.string().trim().min(1).max(160),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date().optional(),
  organizer: z.string().trim().min(1).max(160),
  coOrganizer: z.string().trim().max(255).optional(),
  coverImage: httpsUrl.optional(),
  officialUrl: httpsUrl,
  noticeUrl: httpsUrl,
  registrationUrl: httpsUrl,
  materialsUrl: httpsUrl.optional(),
  registrationDeadline: z.coerce.date(),
  agenda: boundedLines,
  guests: boundedLines,
  participationNotes: z.string().trim().min(1).max(8_000),
  feeInfo: z.string().trim().min(1).max(255),
  contactInfo: z.string().trim().min(1).max(255),
  changeNotice: z.string().trim().max(4_000).optional(),
  competitionTracks: boundedLines.optional(),
  eligibility: z.string().trim().max(8_000).optional(),
  teamRules: z.string().trim().max(8_000).optional(),
  competitionSchedule: boundedLines.optional(),
  submissionRequirements: z.string().trim().max(12_000).optional(),
  judgingCriteria: boundedLines.optional(),
  awards: boundedLines.optional(),
  appealProcess: z.string().trim().max(8_000).optional(),
  salonTheme: z.string().trim().max(255).optional(),
  salonFacilitators: boundedLines.optional(),
  salonCapacityNote: z.string().trim().max(500).optional(),
  salonDiscussionRules: boundedLines.optional(),
  salonPreReadingItems: salonPreReadingItems.optional(),
  salonDiscussionPrompts: boundedLines.optional(),
  salonExchangeRecordSummary: z.string().trim().max(12_000).optional(),
  salonExchangeRecordUrl: httpsUrl.optional(),
  forumTheme: z.string().trim().max(255).optional(),
  forumKeynote: z.string().trim().max(12_000).optional(),
  forumModerators: boundedLines.optional(),
  forumSpeakers: forumSpeakers.optional(),
  forumSessions: forumSessions.optional(),
  forumAudience: z.string().trim().max(8_000).optional(),
  forumCapacityNote: z.string().trim().max(500).optional(),
  forumRegistrationNotes: z.string().trim().max(8_000).optional(),
  forumInteractionRules: boundedLines.optional(),
  forumResourceLinks: forumResourceLinks.optional(),
  forumOutcomeSummary: z.string().trim().max(12_000).optional(),
  seminarResearchQuestions: seminarBoundedLines.optional(),
  seminarParticipationMode: z.enum(["open", "application", "invitation"]).optional(),
  seminarParticipantCriteria: z.string().trim().max(8_000).optional(),
  seminarContributors: seminarContributors.optional(),
  seminarPreReadingItems: seminarPreReadingItems.optional(),
  seminarAgendaItems: seminarAgendaItems.optional(),
  seminarDiscussionRules: seminarBoundedLines.optional(),
  seminarDocumentationPolicy: z.string().trim().max(8_000).optional(),
  seminarMinutesSummary: z.string().trim().max(12_000).optional(),
  seminarMinutesUrl: httpsUrl.optional(),
  seminarConsensusItems: seminarConsensusItems.optional(),
  workshopLearningObjectives: workshopBoundedLines.optional(),
  workshopAudienceLevel: z.enum(["beginner", "intermediate", "advanced", "mixed"]).optional(),
  workshopPrerequisites: z.string().trim().max(8_000).optional(),
  workshopInstructors: workshopInstructors.optional(),
  workshopSetupItems: workshopSetupItems.optional(),
  workshopHandsOnTasks: workshopHandsOnTasks.optional(),
  workshopMaterials: workshopMaterials.optional(),
  workshopExpectedOutputs: workshopBoundedLines.optional(),
  workshopOutcomeSummary: z.string().trim().max(12_000).optional(),
  workshopOutcomeUrl: httpsUrl.optional(),
  sourceName: z.string().trim().max(160).optional(),
  sourceUrl: httpsUrl.optional(),
  rightsNote: z.string().trim().max(500).optional(),
  capacity: z.number().int().min(0).optional(),
  description: z.string().trim().min(1).max(12_000),
  status: eventStatus.optional()
}).strict();

function validateDates(value: z.infer<typeof eventFields>, context: z.RefinementCtx) {
  if (value.endsAt && value.endsAt < value.startsAt) {
    context.addIssue({ code: "custom", path: ["endsAt"], message: "结束时间不能早于开始时间" });
  }
  if (value.registrationDeadline > value.startsAt) {
    context.addIssue({ code: "custom", path: ["registrationDeadline"], message: "报名截止时间不能晚于活动开始时间" });
  }
}

function validateCompetition(value: z.infer<typeof eventFields>, context: z.RefinementCtx) {
  if (value.eventType !== "competition") return;
  const required = (field: keyof typeof value, message: string) => {
    const item = value[field];
    if (item === undefined || item === null || item === "" || (Array.isArray(item) && item.length === 0)) {
      context.addIssue({ code: "custom", path: [field], message });
    }
  };
  required("competitionTracks", "学术竞赛发布前必须填写赛道设置");
  required("eligibility", "学术竞赛发布前必须填写参赛资格");
  required("teamRules", "学术竞赛发布前必须填写组队规则");
  required("competitionSchedule", "学术竞赛发布前必须填写竞赛赛程");
  required("submissionRequirements", "学术竞赛发布前必须填写作品提交要求");
  required("judgingCriteria", "学术竞赛发布前必须填写评审标准");
  required("awards", "学术竞赛发布前必须填写奖项设置");
  required("appealProcess", "学术竞赛发布前必须填写异议与申诉流程");
  required("sourceName", "学术竞赛发布前必须填写信息来源");
  required("sourceUrl", "学术竞赛发布前必须填写来源链接");
  required("rightsNote", "学术竞赛发布前必须填写权利与访问说明");
}

function validateSalon(value: z.infer<typeof eventFields>, context: z.RefinementCtx) {
  if (value.eventType !== "salon") return;
  const required = (field: keyof typeof value, message: string) => {
    const item = value[field];
    if (item === undefined || item === null || item === "" || (Array.isArray(item) && item.length === 0)) {
      context.addIssue({ code: "custom", path: [field], message });
    }
  };
  required("salonTheme", "学术沙龙发布前必须填写讨论主题");
  required("salonFacilitators", "学术沙龙发布前必须填写引导人");
  required("salonCapacityNote", "学术沙龙发布前必须说明小规模交流与候补规则");
  required("salonDiscussionRules", "学术沙龙发布前必须填写讨论规则");
  required("salonPreReadingItems", "学术沙龙发布前必须提供至少一条预读材料");
  required("salonDiscussionPrompts", "学术沙龙发布前必须提供至少一个讨论问题");
  required("sourceName", "学术沙龙发布前必须填写信息来源");
  required("sourceUrl", "学术沙龙发布前必须填写来源链接");
  required("rightsNote", "学术沙龙发布前必须填写权利与访问说明");
}

function validateForum(value: z.infer<typeof eventFields>, context: z.RefinementCtx) {
  if (value.eventType !== "forum") return;
  const required = (field: keyof typeof value, message: string) => {
    const item = value[field];
    if (item === undefined || item === null || item === "" || (Array.isArray(item) && item.length === 0)) {
      context.addIssue({ code: "custom", path: [field], message });
    }
  };
  required("forumTheme", "学术论坛发布前必须填写论坛主题");
  required("forumKeynote", "学术论坛发布前必须填写论坛主旨");
  required("forumModerators", "学术论坛发布前必须填写主持人");
  required("forumSpeakers", "学术论坛发布前必须填写演讲嘉宾及角色");
  required("forumSessions", "学术论坛发布前必须填写主论坛或分论坛安排");
  required("forumAudience", "学术论坛发布前必须填写参会对象");
  required("forumCapacityNote", "学术论坛发布前必须填写容量与候补说明");
  required("forumRegistrationNotes", "学术论坛发布前必须填写报名说明");
  required("forumInteractionRules", "学术论坛发布前必须填写提问互动规则");
  required("forumResourceLinks", "学术论坛发布前必须提供至少一条官方材料、直播、回放或成果入口");
  required("sourceName", "学术论坛发布前必须填写信息来源");
  required("sourceUrl", "学术论坛发布前必须填写来源链接");
  required("rightsNote", "学术论坛发布前必须填写权利与访问说明");
}

function validateSeminar(value: z.infer<typeof eventFields>, context: z.RefinementCtx) {
  if (value.eventType !== "seminar") return;
  const required = (field: keyof typeof value, message: string) => {
    const item = value[field];
    if (item === undefined || item === null || item === "" || (Array.isArray(item) && item.length === 0)) {
      context.addIssue({ code: "custom", path: [field], message });
    }
  };
  required("seminarResearchQuestions", "学术研讨会发布前必须填写研究问题");
  required("seminarParticipationMode", "学术研讨会发布前必须选择参与方式");
  required("seminarParticipantCriteria", "学术研讨会发布前必须填写参与对象与遴选规则");
  required("seminarContributors", "学术研讨会发布前必须填写主持、报告、评议或记录角色");
  required("seminarPreReadingItems", "学术研讨会发布前必须提供至少一条预读材料");
  required("seminarAgendaItems", "学术研讨会发布前必须填写结构化研讨流程");
  required("seminarDiscussionRules", "学术研讨会发布前必须填写讨论与引用规则");
  required("seminarDocumentationPolicy", "学术研讨会发布前必须填写纪要记录与公开方案");
  required("sourceName", "学术研讨会发布前必须填写信息来源");
  required("sourceUrl", "学术研讨会发布前必须填写来源链接");
  required("rightsNote", "学术研讨会发布前必须填写权利与访问说明");
  if (value.seminarAgendaItems && !value.seminarAgendaItems.some((item) => item.phase === "discussion")) {
    context.addIssue({ code: "custom", path: ["seminarAgendaItems"], message: "学术研讨会流程必须包含讨论阶段" });
  }
  if (value.seminarAgendaItems && !value.seminarAgendaItems.some((item) => item.phase === "synthesis")) {
    context.addIssue({ code: "custom", path: ["seminarAgendaItems"], message: "学术研讨会流程必须包含总结阶段" });
  }
}

function validateWorkshop(value: z.infer<typeof eventFields>, context: z.RefinementCtx) {
  if (value.eventType !== "workshop") return;
  const required = (field: keyof typeof value, message: string) => {
    const item = value[field];
    if (item === undefined || item === null || item === "" || (Array.isArray(item) && item.length === 0)) {
      context.addIssue({ code: "custom", path: [field], message });
    }
  };
  required("workshopLearningObjectives", "工作坊发布前必须填写可衡量的学习目标");
  required("workshopAudienceLevel", "工作坊发布前必须选择适合程度");
  required("workshopPrerequisites", "工作坊发布前必须填写先修要求；如无请明确填写无先修要求");
  required("workshopInstructors", "工作坊发布前必须填写讲师与助教");
  required("workshopSetupItems", "工作坊发布前必须填写设备、软件、账号或数据准备");
  required("workshopHandsOnTasks", "工作坊发布前必须填写动手任务与预期产出");
  required("workshopMaterials", "工作坊发布前必须提供至少一条官方材料入口");
  required("workshopExpectedOutputs", "工作坊发布前必须填写学员预期成果");
  required("sourceName", "工作坊发布前必须填写信息来源");
  required("sourceUrl", "工作坊发布前必须填写来源链接");
  required("rightsNote", "工作坊发布前必须填写权利与访问说明");
}

const eventInput = eventFields.superRefine(validateDates);
const publishedEventInput = eventFields.superRefine((value, context) => {
  validateDates(value, context);
  validateCompetition(value, context);
  validateSalon(value, context);
  validateForum(value, context);
  validateSeminar(value, context);
  validateWorkshop(value, context);
});
const createEventInput = eventFields.superRefine((value, context) => {
  validateDates(value, context);
  if ((value.status ?? "published") === "published") {
    validateCompetition(value, context);
    validateSalon(value, context);
    validateForum(value, context);
    validateSeminar(value, context);
    validateWorkshop(value, context);
  }
});
const eventUpdateInput = idInput.extend({
  ...eventFields.partial().shape,
  endsAt: z.coerce.date().nullable().optional(),
  coOrganizer: eventFields.shape.coOrganizer.unwrap().nullable().optional(),
  coverImage: eventFields.shape.coverImage.unwrap().nullable().optional(),
  materialsUrl: eventFields.shape.materialsUrl.unwrap().nullable().optional(),
  changeNotice: eventFields.shape.changeNotice.unwrap().nullable().optional(),
  competitionTracks: boundedLines.nullable().optional(),
  eligibility: eventFields.shape.eligibility.unwrap().nullable().optional(),
  teamRules: eventFields.shape.teamRules.unwrap().nullable().optional(),
  competitionSchedule: boundedLines.nullable().optional(),
  submissionRequirements: eventFields.shape.submissionRequirements.unwrap().nullable().optional(),
  judgingCriteria: boundedLines.nullable().optional(),
  awards: boundedLines.nullable().optional(),
  appealProcess: eventFields.shape.appealProcess.unwrap().nullable().optional(),
  salonTheme: eventFields.shape.salonTheme.unwrap().nullable().optional(),
  salonFacilitators: boundedLines.nullable().optional(),
  salonCapacityNote: eventFields.shape.salonCapacityNote.unwrap().nullable().optional(),
  salonDiscussionRules: boundedLines.nullable().optional(),
  salonPreReadingItems: salonPreReadingItems.nullable().optional(),
  salonDiscussionPrompts: boundedLines.nullable().optional(),
  salonExchangeRecordSummary: eventFields.shape.salonExchangeRecordSummary.unwrap().nullable().optional(),
  salonExchangeRecordUrl: eventFields.shape.salonExchangeRecordUrl.unwrap().nullable().optional(),
  forumTheme: eventFields.shape.forumTheme.unwrap().nullable().optional(),
  forumKeynote: eventFields.shape.forumKeynote.unwrap().nullable().optional(),
  forumModerators: boundedLines.nullable().optional(),
  forumSpeakers: forumSpeakers.nullable().optional(),
  forumSessions: forumSessions.nullable().optional(),
  forumAudience: eventFields.shape.forumAudience.unwrap().nullable().optional(),
  forumCapacityNote: eventFields.shape.forumCapacityNote.unwrap().nullable().optional(),
  forumRegistrationNotes: eventFields.shape.forumRegistrationNotes.unwrap().nullable().optional(),
  forumInteractionRules: boundedLines.nullable().optional(),
  forumResourceLinks: forumResourceLinks.nullable().optional(),
  forumOutcomeSummary: eventFields.shape.forumOutcomeSummary.unwrap().nullable().optional(),
  seminarResearchQuestions: seminarBoundedLines.nullable().optional(),
  seminarParticipationMode: eventFields.shape.seminarParticipationMode.unwrap().nullable().optional(),
  seminarParticipantCriteria: eventFields.shape.seminarParticipantCriteria.unwrap().nullable().optional(),
  seminarContributors: seminarContributors.nullable().optional(),
  seminarPreReadingItems: seminarPreReadingItems.nullable().optional(),
  seminarAgendaItems: seminarAgendaItems.nullable().optional(),
  seminarDiscussionRules: seminarBoundedLines.nullable().optional(),
  seminarDocumentationPolicy: eventFields.shape.seminarDocumentationPolicy.unwrap().nullable().optional(),
  seminarMinutesSummary: eventFields.shape.seminarMinutesSummary.unwrap().nullable().optional(),
  seminarMinutesUrl: eventFields.shape.seminarMinutesUrl.unwrap().nullable().optional(),
  seminarConsensusItems: seminarConsensusItems.nullable().optional(),
  workshopLearningObjectives: workshopBoundedLines.nullable().optional(),
  workshopAudienceLevel: eventFields.shape.workshopAudienceLevel.unwrap().nullable().optional(),
  workshopPrerequisites: eventFields.shape.workshopPrerequisites.unwrap().nullable().optional(),
  workshopInstructors: workshopInstructors.nullable().optional(),
  workshopSetupItems: workshopSetupItems.nullable().optional(),
  workshopHandsOnTasks: workshopHandsOnTasks.nullable().optional(),
  workshopMaterials: workshopMaterials.nullable().optional(),
  workshopExpectedOutputs: workshopBoundedLines.nullable().optional(),
  workshopOutcomeSummary: eventFields.shape.workshopOutcomeSummary.unwrap().nullable().optional(),
  workshopOutcomeUrl: eventFields.shape.workshopOutcomeUrl.unwrap().nullable().optional(),
  sourceName: eventFields.shape.sourceName.unwrap().nullable().optional(),
  sourceUrl: eventFields.shape.sourceUrl.unwrap().nullable().optional(),
  rightsNote: eventFields.shape.rightsNote.unwrap().nullable().optional()
});
const eventFieldNames = Object.keys(eventFields.shape) as Array<keyof typeof eventFields.shape>;

function eventCandidate(value: Record<string, unknown>, forcePublished = false) {
  const candidate = Object.fromEntries(eventFieldNames.map((field) => [field, value[field] ?? undefined]));
  if (forcePublished) candidate.status = "published";
  return candidate;
}

function irrelevantTypeFields(nextType: z.infer<typeof eventType>) {
  return {
    ...(nextType === "competition" ? {} : {
      competitionTracks: null,
      eligibility: null,
      teamRules: null,
      competitionSchedule: null,
      submissionRequirements: null,
      judgingCriteria: null,
      awards: null,
      appealProcess: null
    }),
    ...(nextType === "salon" ? {} : {
      salonTheme: null,
      salonFacilitators: null,
      salonCapacityNote: null,
      salonDiscussionRules: null,
      salonPreReadingItems: null,
      salonDiscussionPrompts: null,
      salonExchangeRecordSummary: null,
      salonExchangeRecordUrl: null
    }),
    ...(nextType === "forum" ? {} : {
      forumTheme: null,
      forumKeynote: null,
      forumModerators: null,
      forumSpeakers: null,
      forumSessions: null,
      forumAudience: null,
      forumCapacityNote: null,
      forumRegistrationNotes: null,
      forumInteractionRules: null,
      forumResourceLinks: null,
      forumOutcomeSummary: null
    }),
    ...(nextType === "seminar" ? {} : {
      seminarResearchQuestions: null,
      seminarParticipationMode: null,
      seminarParticipantCriteria: null,
      seminarContributors: null,
      seminarPreReadingItems: null,
      seminarAgendaItems: null,
      seminarDiscussionRules: null,
      seminarDocumentationPolicy: null,
      seminarMinutesSummary: null,
      seminarMinutesUrl: null,
      seminarConsensusItems: null
    }),
    ...(nextType === "workshop" ? {} : {
      workshopLearningObjectives: null,
      workshopAudienceLevel: null,
      workshopPrerequisites: null,
      workshopInstructors: null,
      workshopSetupItems: null,
      workshopHandsOnTasks: null,
      workshopMaterials: null,
      workshopExpectedOutputs: null,
      workshopOutcomeSummary: null,
      workshopOutcomeUrl: null
    })
  };
}

function publicEventRow<T extends Record<string, unknown>>(row: T) {
  const type = eventType.parse(row.eventType);
  return { ...row, ...irrelevantTypeFields(type) };
}

const publicColumns = {
  id: events.id,
  title: events.title,
  eventType: events.eventType,
  subject: events.subject,
  location: events.location,
  startsAt: events.startsAt,
  endsAt: events.endsAt,
  organizer: events.organizer,
  coOrganizer: events.coOrganizer,
  coverImage: events.coverImage,
  officialUrl: events.officialUrl,
  noticeUrl: events.noticeUrl,
  registrationUrl: events.registrationUrl,
  materialsUrl: events.materialsUrl,
  registrationDeadline: events.registrationDeadline,
  agenda: events.agenda,
  guests: events.guests,
  participationNotes: events.participationNotes,
  feeInfo: events.feeInfo,
  contactInfo: events.contactInfo,
  changeNotice: events.changeNotice,
  competitionTracks: events.competitionTracks,
  eligibility: events.eligibility,
  teamRules: events.teamRules,
  competitionSchedule: events.competitionSchedule,
  submissionRequirements: events.submissionRequirements,
  judgingCriteria: events.judgingCriteria,
  awards: events.awards,
  appealProcess: events.appealProcess,
  salonTheme: events.salonTheme,
  salonFacilitators: events.salonFacilitators,
  salonCapacityNote: events.salonCapacityNote,
  salonDiscussionRules: events.salonDiscussionRules,
  salonPreReadingItems: events.salonPreReadingItems,
  salonDiscussionPrompts: events.salonDiscussionPrompts,
  salonExchangeRecordSummary: events.salonExchangeRecordSummary,
  salonExchangeRecordUrl: events.salonExchangeRecordUrl,
  forumTheme: events.forumTheme,
  forumKeynote: events.forumKeynote,
  forumModerators: events.forumModerators,
  forumSpeakers: events.forumSpeakers,
  forumSessions: events.forumSessions,
  forumAudience: events.forumAudience,
  forumCapacityNote: events.forumCapacityNote,
  forumRegistrationNotes: events.forumRegistrationNotes,
  forumInteractionRules: events.forumInteractionRules,
  forumResourceLinks: events.forumResourceLinks,
  forumOutcomeSummary: events.forumOutcomeSummary,
  seminarResearchQuestions: events.seminarResearchQuestions,
  seminarParticipationMode: events.seminarParticipationMode,
  seminarParticipantCriteria: events.seminarParticipantCriteria,
  seminarContributors: events.seminarContributors,
  seminarPreReadingItems: events.seminarPreReadingItems,
  seminarAgendaItems: events.seminarAgendaItems,
  seminarDiscussionRules: events.seminarDiscussionRules,
  seminarDocumentationPolicy: events.seminarDocumentationPolicy,
  seminarMinutesSummary: events.seminarMinutesSummary,
  seminarMinutesUrl: events.seminarMinutesUrl,
  seminarConsensusItems: events.seminarConsensusItems,
  workshopLearningObjectives: events.workshopLearningObjectives,
  workshopAudienceLevel: events.workshopAudienceLevel,
  workshopPrerequisites: events.workshopPrerequisites,
  workshopInstructors: events.workshopInstructors,
  workshopSetupItems: events.workshopSetupItems,
  workshopHandsOnTasks: events.workshopHandsOnTasks,
  workshopMaterials: events.workshopMaterials,
  workshopExpectedOutputs: events.workshopExpectedOutputs,
  workshopOutcomeSummary: events.workshopOutcomeSummary,
  workshopOutcomeUrl: events.workshopOutcomeUrl,
  sourceName: events.sourceName,
  sourceUrl: events.sourceUrl,
  rightsNote: events.rightsNote,
  metadataVerifiedAt: events.metadataVerifiedAt,
  isUpcoming: events.isUpcoming,
  capacity: events.capacity,
  description: events.description,
  status: events.status
};

async function loadEvents(input: z.infer<typeof eventListInput>, publicOnly: boolean) {
  const conditions: SQL[] = publicOnly ? [eq(events.status, "published")] : [];
  if (input.subject && input.subject !== "全部学科") conditions.push(eq(events.subject, input.subject));
  if (input.type && input.type !== "全部活动") conditions.push(eq(events.eventType, input.type));
  if (input.keyword) conditions.push(like(events.title, `%${input.keyword}%`));
  const where = conditions.length ? and(...conditions) : undefined;
  const [items, totalRows] = await Promise.all([
    publicOnly
      ? db.select(publicColumns).from(events).where(where).orderBy(desc(events.startsAt)).limit(input.pageSize).offset((input.page - 1) * input.pageSize)
      : db.select().from(events).where(where).orderBy(desc(events.startsAt)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
    db.select({ value: count() }).from(events).where(where)
  ]);
  const registrationRows = items.length
    ? await db.select({ eventId: registrations.eventId, value: count() }).from(registrations)
        .where(and(inArray(registrations.eventId, items.map((item) => Number(item.id))), inArray(registrations.status, ["pending", "approved"])))
        .groupBy(registrations.eventId)
    : [];
  const registrationCounts = new Map(registrationRows.map((row) => [row.eventId, row.value]));
  return {
    items: items.map((item) => ({
      ...(publicOnly ? publicEventRow(item) : item),
      registrationCount: registrationCounts.get(Number(item.id)) ?? 0
    })),
    page: input.page,
    pageSize: input.pageSize,
    total: totalRows[0]?.value ?? 0
  };
}

export const eventsRouter = router({
  list: publicProcedure.input(eventListInput).query(({ input }) => loadEvents(input, true)),
  adminList: adminProcedure.input(eventListInput).query(({ input }) => loadEvents(input, false)),
  calendar: publicProcedure.input(idInput.strict()).query(async ({ input }) => db.transaction(async (tx) => {
    const [event] = await tx.select().from(events).where(and(eq(events.id, input.id), eq(events.status, "published")))
      .for("share").limit(1);
    if (!event) throw new TRPCError({ code: "NOT_FOUND", message: "活动不存在" });
    const [revision] = await tx.select({ sequence: auditLogs.id, modifiedAt: auditLogs.createdAt }).from(auditLogs)
      .where(and(eq(auditLogs.targetType, "event"), eq(auditLogs.targetId, String(input.id)), eq(auditLogs.outcome, "success")))
      .orderBy(desc(auditLogs.id)).limit(1);
    return eventCalendar(event, revision ?? { sequence: 0, modifiedAt: event.createdAt });
  })),
  byId: publicProcedure.input(idInput).query(async ({ input }) => {
    const [item] = await db.select(publicColumns).from(events).where(and(eq(events.id, input.id), eq(events.status, "published"))).limit(1);
    if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "活动不存在" });
    const [registrationTotal] = await db.select({ value: count() }).from(registrations)
      .where(and(eq(registrations.eventId, input.id), inArray(registrations.status, ["pending", "approved"])));
    return { ...publicEventRow(item), registrationCount: registrationTotal?.value ?? 0 };
  }),
  create: adminProcedure.input(createEventInput).mutation(async ({ input, ctx }) => db.transaction(async (tx) => {
    const status = input.status ?? "published" as const;
    const canonical = { ...input, ...irrelevantTypeFields(input.eventType) };
    const complete = publishedEventInput.safeParse(eventCandidate(canonical, true));
    const value = { ...canonical, status, metadataVerifiedAt: complete.success ? new Date() : null };
    const [result] = await tx.insert(events).values(value);
    const id = Number(result.insertId);
    const [actualAfter] = await tx.select().from(events).where(eq(events.id, id)).limit(1);
    if (!actualAfter) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "活动写入后读取失败" });
    await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "event.create", targetType: "event", targetId: id, after: actualAfter }));
    return { ok: true, id };
  })),
  update: adminProcedure.input(eventUpdateInput).mutation(async ({ input, ctx }) => {
    const { id, ...changes } = input;
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(events).where(eq(events.id, id)).for("update").limit(1);
      if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "活动不存在" });
      const nextType = (changes.eventType ?? before.eventType) as z.infer<typeof eventType>;
      const switchingType = changes.eventType !== undefined && changes.eventType !== before.eventType;
      // 来源、官方落地页和权利说明属于“该类型本次核验”的证据，任何类型切换
      // 都不能沿用另一类型的历史值。草稿切换也立即清空未重新提交的值，避免
      // 先切草稿、再点发布时绕过来源重核验。
      const sourceReset = switchingType
        ? {
            sourceName: changes.sourceName ?? null,
            sourceUrl: changes.sourceUrl ?? null,
            rightsNote: changes.rightsNote ?? null
          }
        : {};
      const cleanup = { ...irrelevantTypeFields(nextType), ...sourceReset };
      const merged = { ...before, ...changes, ...cleanup };
      const normalized = eventInput.safeParse(eventCandidate(merged));
      const complete = publishedEventInput.safeParse(eventCandidate(merged, true));
      const nextStatus = changes.status ?? before.status;
      const publishing = before.status !== "published" && nextStatus === "published";
      const switchingPublishedType = switchingType && nextStatus === "published";
      const requiresFreshSource = (["competition", "salon", "forum", "seminar", "workshop"] as const)
        .includes(nextType as "competition" | "salon" | "forum" | "seminar" | "workshop");
      if (switchingPublishedType && requiresFreshSource
        && (!changes.sourceName || !changes.sourceUrl || !changes.rightsNote)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "切换活动类型时必须重新提交信息来源、来源链接与权利说明"
        });
      }
      // 旧核验时间只证明记录符合当时的合同。0040/0041 新增类型专属字段后，
      // 旧沙龙/竞赛即使 metadataVerifiedAt 非空也必须按“当前合同是否完整”
      // 判定，才能分阶段补齐；一旦当前合同完整，就不允许后续编辑退化。
      const wasComplete = publishedEventInput.safeParse(eventCandidate({
        ...before,
        ...irrelevantTypeFields(eventType.parse(before.eventType))
      }, true)).success;
      const mustRemainComplete = wasComplete;
      if ((publishing || switchingPublishedType || mustRemainComplete) && !complete.success) {
        publishedEventInput.parse(eventCandidate(merged, true));
      }

      // 旧数据未必有完整日期契约，但只要本次合并后两端日期都存在，
      // 仍必须阻断新的倒序；不能以“存量渐进修复”为由放宽新输入。
      const startsAt = merged.startsAt instanceof Date ? merged.startsAt : new Date(String(merged.startsAt));
      const endsAt = merged.endsAt ? (merged.endsAt instanceof Date ? merged.endsAt : new Date(String(merged.endsAt))) : null;
      const registrationDeadline = merged.registrationDeadline
        ? (merged.registrationDeadline instanceof Date ? merged.registrationDeadline : new Date(String(merged.registrationDeadline)))
        : null;
      if (endsAt && Number.isFinite(endsAt.getTime()) && endsAt < startsAt) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "结束时间不能早于开始时间" });
      }
      if (registrationDeadline && Number.isFinite(registrationDeadline.getTime()) && registrationDeadline > startsAt) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "报名截止时间不能晚于活动开始时间" });
      }

      // 0035/0040 以前的活动可能连官网、通知、日程等基础详情都没有。
      // 允许这些 metadataVerifiedAt 为空的存量记录逐项补齐；只有完整
      // 通过当前发布契约后才标记已核验。新发布、恢复、类型切换
      // 以及已核验记录始终执行完整校验，不能借兼容逻辑退化。
      const updateValues = complete.success
        ? {
            ...normalized.data,
            ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value === null)),
            ...cleanup,
            metadataVerifiedAt: new Date()
          }
        : { ...changes, ...cleanup, metadataVerifiedAt: null };
      await tx.update(events).set(updateValues).where(eq(events.id, id));
      const [actualAfter] = await tx.select().from(events).where(eq(events.id, id)).limit(1);
      if (!actualAfter) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "活动更新后读取失败" });
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "event.update", targetType: "event", targetId: id, before, after: actualAfter }));
      await notifyEventChange(tx, before, actualAfter);
      return { ok: true, id };
    });
  }),
  remove: adminProcedure.input(idInput).mutation(async ({ input, ctx }) => db.transaction(async (tx) => {
    const [before] = await tx.select().from(events).where(eq(events.id, input.id)).for("update").limit(1);
    if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "活动不存在" });
    if (before.status === "archived") {
      throw new TRPCError({ code: "CONFLICT", message: "活动已归档，请勿重复操作" });
    }
    await tx.update(events).set({ status: "archived" }).where(eq(events.id, input.id));
    const [actualAfter] = await tx.select().from(events).where(eq(events.id, input.id)).limit(1);
    if (!actualAfter) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "活动归档后读取失败" });
    await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "event.archive", targetType: "event", targetId: input.id, before, after: actualAfter }));
    await notifyEventChange(tx, before, actualAfter);
    return { ok: true, id: input.id };
  }))
});
