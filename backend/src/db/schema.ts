import {
  bigint,
  boolean,
  check,
  datetime,
  decimal,
  foreignKey,
  index,
  int,
  json,
  mediumtext,
  mysqlEnum,
  mysqlTable,
  primaryKey,
  serial,
  text,
  timestamp,
  tinyint,
  uniqueIndex,
  varchar
} from "drizzle-orm/mysql-core";
import type { AnyMySqlColumn } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";

export const roleEnum = mysqlEnum("role", ["user", "admin", "expert"]);
export const resourceTypeEnum = mysqlEnum("resource_type", ["paper", "textbook", "reference", "video", "news", "frontier"]);
export const resourceRightsStatusEnum = mysqlEnum("resource_rights_status", ["unknown", "official_link_only", "open_access"]);
export const eventTypeEnum = mysqlEnum("event_type", ["conference", "competition", "salon", "forum", "seminar", "workshop"]);
export const frontierCategoryEnum = mysqlEnum("frontier_category", ["conference", "report", "news", "standard", "trend"]);
export const databaseTypeEnum = mysqlEnum("database_type", ["database", "journal", "repository", "platform"]);
export const accessTypeEnum = mysqlEnum("access_type", ["campus", "public", "subscription"]);
export const journalAccessModeEnum = mysqlEnum("journal_access_mode", ["open_access", "hybrid", "subscription", "unknown"]);
export const feedbackTypeEnum = mysqlEnum("feedback_type", ["suggestion", "bug", "complaint", "praise"]);
const publishStatus = () => mysqlEnum("status", ["draft", "pending", "published", "rejected", "archived"]);
const reviewStatus = () => mysqlEnum("status", ["pending", "approved", "rejected"]);
const expertApplicationStatus = () => mysqlEnum("status", ["pending", "reviewing", "approved", "rejected"]);
const registrationStatus = () => mysqlEnum("status", ["pending", "approved", "rejected", "cancelled"]);
const feedbackStatus = () => mysqlEnum("status", ["pending", "processing", "resolved", "closed"]);

export const users = mysqlTable("users", {
  id: serial("id").primaryKey(),
  unionId: varchar("union_id", { length: 160 }).unique(),
  name: varchar("name", { length: 80 }).notNull(),
  email: varchar("email", { length: 160 }).notNull().unique(),
  role: roleEnum.notNull().default("user"),
  avatarUrl: varchar("avatar_url", { length: 500 }),
  lastSignInAt: datetime("last_sign_in_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
});

export const localUsers = mysqlTable("local_users", {
  id: serial("id").primaryKey(),
  userId: int("user_id").notNull(),
  username: varchar("username", { length: 80 }).notNull().unique(),
  displayName: varchar("display_name", { length: 80 }).notNull(),
  email: varchar("email", { length: 160 }).notNull().unique(),
  role: roleEnum.notNull().default("user"),
  passwordHash: varchar("password_hash", { length: 255 }).notNull(),
  // 单设备登录：每次登录 +1 并写进 JWT。凡 JWT 里的版本与库中不一致，
  // 说明这个令牌是「被后来的登录顶掉的旧设备」发出的，一律拒绝——微信式互踢。
  sessionVersion: int("session_version").notNull().default(1),
  lastLoginAt: datetime("last_login_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  // ===== 分层认证安全（0010）=====
  // 默认 active：存量账号一律保持可登录，绝不能因为上线新流程把老用户锁在门外。
  // 新注册流程若开启邮箱激活，由业务代码显式写入 pending_verification。
  status: mysqlEnum("status", ["pending_verification", "active", "temporarily_locked", "disabled"])
    .notNull()
    .default("active"),
  emailVerifiedAt: datetime("email_verified_at"),
  // 连续失败计数 + 锁定截止时间：防爆破的最小状态机，成功登录后清零。
  failedLoginCount: int("failed_login_count").notNull().default(0),
  lastFailedLoginAt: datetime("last_failed_login_at"),
  lockedUntil: datetime("locked_until"),
  passwordChangedAt: datetime("password_changed_at"),
  mustChangePassword: boolean("must_change_password").notNull().default(false)
}, (table) => [
  index("local_users_user_id_idx").on(table.userId)
]);

// ================= 认证安全（0010）=================
// 一次性令牌：邮箱激活、找回密码、异地登录二次验证共用一张表。
// **只存哈希**——库被拖走也无法反推出可用链接；attempts 用于限制同一令牌的暴力试错。
export const authVerificationTokens = mysqlTable("auth_verification_tokens", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("user_id").notNull(),
  purpose: mysqlEnum("purpose", ["verify_email", "reset_password", "risky_login"]).notNull(),
  tokenHash: varchar("token_hash", { length: 64 }).notNull(),
  expiresAt: datetime("expires_at").notNull(),
  consumedAt: datetime("consumed_at"),
  attempts: int("attempts").notNull().default(0),
  createdIpHash: varchar("created_ip_hash", { length: 64 }),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("auth_verification_tokens_token_hash_uidx").on(table.tokenHash),
  index("auth_verification_tokens_user_purpose_idx").on(table.userId, table.purpose)
]);

// 安全事件流水：登录成功/失败、锁定、解锁、改密、异常地点…全部落一条。
// userId 可空——攻击者拿不存在的账号撞库时也要留痕。
// ip/ua 只存哈希与摘要，避免把可直接定位到人的原始串长期留库。
export const authSecurityEvents = mysqlTable("auth_security_events", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("user_id"),
  eventType: varchar("event_type", { length: 48 }).notNull(),
  outcome: varchar("outcome", { length: 24 }).notNull(),
  riskLevel: varchar("risk_level", { length: 16 }).notNull().default("low"),
  reasonCodes: json("reason_codes"),
  ipHash: varchar("ip_hash", { length: 64 }),
  userAgentSummary: varchar("user_agent_summary", { length: 255 }),
  requestId: varchar("request_id", { length: 64 }),
  metadata: json("metadata"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  index("auth_security_events_user_time_idx").on(table.userId, table.createdAt),
  index("auth_security_events_type_time_idx").on(table.eventType, table.createdAt)
]);

// ================= 审计（0010）=================
// 管理端与专家台的每一次写操作留痕：谁、在什么角色下、对哪条记录、改前改后各是什么。
// actorId 可空以容纳系统/定时任务发起的变更。
export const auditLogs = mysqlTable("audit_logs", {
  id: int("id").autoincrement().primaryKey(),
  actorId: int("actor_id"),
  actorRole: varchar("actor_role", { length: 24 }),
  action: varchar("action", { length: 64 }).notNull(),
  targetType: varchar("target_type", { length: 48 }).notNull(),
  targetId: varchar("target_id", { length: 191 }),
  beforeValue: json("before_value"),
  afterValue: json("after_value"),
  ipHash: varchar("ip_hash", { length: 64 }),
  requestId: varchar("request_id", { length: 64 }),
  outcome: varchar("outcome", { length: 24 }).notNull().default("success"),
  reason: varchar("reason", { length: 500 }),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  index("audit_logs_actor_time_idx").on(table.actorId, table.createdAt),
  index("audit_logs_target_idx").on(table.targetType, table.targetId)
]);

export const userProfiles = mysqlTable("user_profiles", {
  id: serial("id").primaryKey(),
  userId: int("user_id").notNull(),
  school: varchar("school", { length: 160 }),
  college: varchar("college", { length: 160 }),
  major: varchar("major", { length: 160 }),
  year: varchar("year", { length: 80 }),
  identity: mysqlEnum("identity", ["student", "teacher", "researcher", "other"]),
  phone: varchar("phone", { length: 40 }),
  researchField: varchar("research_field", { length: 255 }),
  advisor: varchar("advisor", { length: 120 }),
  bio: text("bio")
}, (table) => [
  index("user_profiles_user_id_idx").on(table.userId)
]);

export const resources = mysqlTable("resources", {
  id: serial("id").primaryKey(),
  title: varchar("title", { length: 255 }).notNull(),
  resourceType: resourceTypeEnum.notNull(),
  subject: varchar("subject", { length: 40 }).notNull(),
  author: varchar("author", { length: 160 }),
  description: text("description"),
  url: varchar("url", { length: 500 }),
  coverImage: varchar("cover_image", { length: 500 }),
  tags: json("tags"),
  sourceName: varchar("source_name", { length: 160 }),
  doi: varchar("doi", { length: 160 }),
  isbn: varchar("isbn", { length: 40 }),
  publisher: varchar("publisher", { length: 200 }),
  edition: varchar("edition", { length: 80 }),
  educationalLevel: varchar("educational_level", { length: 120 }),
  tableOfContents: text("table_of_contents"),
  catalogUrl: varchar("catalog_url", { length: 500 }),
  courseDurationMinutes: int("course_duration_minutes"),
  courseLanguage: varchar("course_language", { length: 40 }),
  courseLevel: varchar("course_level", { length: 80 }),
  courseSyllabus: text("course_syllabus"),
  courseAccessMode: varchar("course_access_mode", { length: 40 }),
  publicationYear: int("publication_year"),
  citations: int("citations").default(0).notNull(),
  isFeatured: boolean("is_featured").default(false).notNull(),
  status: publishStatus().notNull().default("pending"),
  rightsStatus: resourceRightsStatusEnum.notNull().default("unknown"),
  verifiedAt: datetime("verified_at"),
  metadata: json("metadata"),
  // 外部学术元数据同步的幂等身份与快照血缘；允许为空以兼容人工维护资源。
  externalProvider: varchar("external_provider", { length: 64 }),
  externalRecordId: varchar("external_record_id", { length: 255 }),
  externalSnapshotHash: varchar("external_snapshot_hash", { length: 64 }),
  externalRetrievedAt: datetime("external_retrieved_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  index("resources_subject_type_idx").on(table.subject, table.resourceType),
  index("resources_status_idx").on(table.status),
  uniqueIndex("resources_external_identity_uidx").on(table.externalProvider, table.externalRecordId)
]);

export const userPublications = mysqlTable("user_publications", {
  id: serial("id").primaryKey(),
  userId: int("user_id").notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  publicationType: varchar("publication_type", { length: 80 }).notNull(),
  subject: varchar("subject", { length: 40 }),
  authors: varchar("authors", { length: 500 }),
  journal: varchar("journal", { length: 255 }),
  publicationYear: int("publication_year"),
  doi: varchar("doi", { length: 160 }),
  url: varchar("url", { length: 500 }),
  description: text("description"),
  // 审核人员给提交者的可追踪处理说明；不能只依赖站内通知，通知可能被清理或未送达。
  adminNotes: text("admin_notes"),
  status: reviewStatus().notNull().default("pending"),
  publishedResourceId: int("published_resource_id"),
  submittedAt: timestamp("submitted_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("user_publications_published_resource_uidx").on(table.publishedResourceId)
]);

export const resourceReports = mysqlTable("resource_reports", {
  id: serial("id").primaryKey(),
  resourceId: int("resource_id").notNull(),
  reporterId: int("reporter_id").notNull(),
  reason: varchar("reason", { length: 255 }).notNull(),
  description: text("description"),
  adminReply: text("admin_reply"),
  status: feedbackStatus().notNull().default("pending"),
  createdAt: timestamp("created_at").defaultNow().notNull()
});

export const resourceFavorites = mysqlTable("resource_favorites", {
  id: serial("id").primaryKey(),
  userId: int("user_id").notNull(),
  resourceId: int("resource_id").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("resource_favorites_user_resource_uidx").on(table.userId, table.resourceId),
  index("resource_favorites_user_id_idx").on(table.userId)
]);

// 用户对公开资源的个人标注；不写入资源公共内容，也不与其他用户共享。
export const userResourceAnnotations = mysqlTable("user_resource_annotations", {
  id: serial("id").primaryKey(),
  userId: int("user_id").notNull(),
  resourceId: int("resource_id").notNull(),
  content: text("content").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  index("user_resource_annotations_user_time_idx").on(table.userId, table.updatedAt),
  index("user_resource_annotations_resource_idx").on(table.resourceId)
]);

export const experts = mysqlTable("experts", {
  id: serial("id").primaryKey(),
  userId: int("user_id"),
  name: varchar("name", { length: 80 }).notNull(),
  title: varchar("title", { length: 120 }).notNull(),
  institution: varchar("institution", { length: 160 }).notNull(),
  subject: varchar("subject", { length: 40 }).notNull(),
  bio: text("bio"),
  researchAreas: json("research_areas"),
  avatarUrl: varchar("avatar_url", { length: 500 }),
  institutionHomepageUrl: varchar("institution_homepage_url", { length: 500 }),
  academicHomepageUrl: varchar("academic_homepage_url", { length: 500 }),
  profileSourceName: varchar("profile_source_name", { length: 160 }),
  profileSourceUrl: varchar("profile_source_url", { length: 500 }),
  rightsNote: varchar("rights_note", { length: 500 }),
  metadataVerifiedAt: datetime("metadata_verified_at"),
  email: varchar("email", { length: 160 }),
  phone: varchar("phone", { length: 40 }),
  office: varchar("office", { length: 160 }),
  publications: json("publications"),
  projects: json("projects"),
  influenceScore: int("influence_score").default(0).notNull(),
  verified: boolean("verified").default(false).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  index("experts_subject_active_idx").on(table.subject, table.isActive)
]);

export const expertApplications = mysqlTable("expert_applications", {
  id: serial("id").primaryKey(),
  userId: int("user_id").notNull(),
  name: varchar("name", { length: 80 }).notNull(),
  title: varchar("title", { length: 120 }).notNull(),
  institution: varchar("institution", { length: 160 }).notNull(),
  subject: varchar("subject", { length: 40 }).notNull(),
  bio: text("bio"),
  researchAreas: json("research_areas"),
  email: varchar("email", { length: 160 }).notNull(),
  phone: varchar("phone", { length: 40 }),
  publications: json("publications"),
  degrees: json("degrees"),
  adminNotes: text("admin_notes"),
  status: expertApplicationStatus().notNull().default("pending"),
  reviewedBy: int("reviewed_by"),
  createdAt: timestamp("created_at").defaultNow().notNull()
});

export const events = mysqlTable("events", {
  id: serial("id").primaryKey(),
  title: varchar("title", { length: 255 }).notNull(),
  eventType: eventTypeEnum.notNull(),
  subject: varchar("subject", { length: 40 }).notNull(),
  location: varchar("location", { length: 160 }).notNull(),
  startsAt: datetime("starts_at").notNull(),
  endsAt: datetime("ends_at"),
  organizer: varchar("organizer", { length: 160 }),
  coOrganizer: varchar("co_organizer", { length: 255 }),
  coverImage: varchar("cover_image", { length: 500 }),
  officialUrl: varchar("official_url", { length: 500 }),
  noticeUrl: varchar("notice_url", { length: 500 }),
  registrationUrl: varchar("registration_url", { length: 500 }),
  materialsUrl: varchar("materials_url", { length: 500 }),
  registrationDeadline: datetime("registration_deadline"),
  agenda: json("agenda"),
  guests: json("guests"),
  participationNotes: text("participation_notes"),
  feeInfo: varchar("fee_info", { length: 255 }),
  contactInfo: varchar("contact_info", { length: 255 }),
  changeNotice: text("change_notice"),
  competitionTracks: json("competition_tracks").$type<string[]>(),
  eligibility: text("eligibility"),
  teamRules: text("team_rules"),
  competitionSchedule: json("competition_schedule").$type<string[]>(),
  submissionRequirements: text("submission_requirements"),
  judgingCriteria: json("judging_criteria").$type<string[]>(),
  awards: json("awards").$type<string[]>(),
  appealProcess: text("appeal_process"),
  salonTheme: varchar("salon_theme", { length: 255 }),
  salonFacilitators: json("salon_facilitators").$type<string[]>(),
  salonCapacityNote: varchar("salon_capacity_note", { length: 500 }),
  salonDiscussionRules: json("salon_discussion_rules").$type<string[]>(),
  salonPreReadingItems: json("salon_pre_reading_items").$type<Array<{
    title: string;
    sourceName: string;
    officialUrl: string;
    access: "open" | "restricted" | "unknown";
  }>>(),
  salonDiscussionPrompts: json("salon_discussion_prompts").$type<string[]>(),
  salonExchangeRecordSummary: text("salon_exchange_record_summary"),
  salonExchangeRecordUrl: varchar("salon_exchange_record_url", { length: 500 }),
  forumTheme: varchar("forum_theme", { length: 255 }),
  forumKeynote: text("forum_keynote"),
  forumModerators: json("forum_moderators").$type<string[]>(),
  forumSpeakers: json("forum_speakers").$type<Array<{
    name: string;
    institution: string;
    role: string;
  }>>(),
  forumSessions: json("forum_sessions").$type<Array<{
    title: string;
    kind: "main" | "sub";
    moderator: string;
    startsAt: string;
    topics: string[];
  }>>(),
  forumAudience: text("forum_audience"),
  forumCapacityNote: varchar("forum_capacity_note", { length: 500 }),
  forumRegistrationNotes: text("forum_registration_notes"),
  forumInteractionRules: json("forum_interaction_rules").$type<string[]>(),
  forumResourceLinks: json("forum_resource_links").$type<Array<{
    title: string;
    kind: "material" | "livestream" | "replay" | "outcome";
    officialUrl: string;
    access: "open" | "restricted" | "unknown";
  }>>(),
  forumOutcomeSummary: text("forum_outcome_summary"),
  seminarResearchQuestions: json("seminar_research_questions").$type<string[]>(),
  seminarParticipationMode: varchar("seminar_participation_mode", { length: 24 }),
  seminarParticipantCriteria: text("seminar_participant_criteria"),
  seminarContributors: json("seminar_contributors").$type<Array<{
    name: string;
    institution: string;
    role: "chair" | "presenter" | "discussant" | "rapporteur";
  }>>(),
  seminarPreReadingItems: json("seminar_pre_reading_items").$type<Array<{
    title: string;
    sourceName: string;
    officialLandingUrl: string;
    access: "open" | "registered" | "invited" | "on_request";
  }>>(),
  seminarAgendaItems: json("seminar_agenda_items").$type<Array<{
    title: string;
    phase: "framing" | "presentation" | "commentary" | "discussion" | "synthesis";
    lead: string;
    startsAt: string;
    durationMinutes: number;
  }>>(),
  seminarDiscussionRules: json("seminar_discussion_rules").$type<string[]>(),
  seminarDocumentationPolicy: text("seminar_documentation_policy"),
  seminarMinutesSummary: text("seminar_minutes_summary"),
  seminarMinutesUrl: varchar("seminar_minutes_url", { length: 500 }),
  seminarConsensusItems: json("seminar_consensus_items").$type<Array<{
    kind: "consensus" | "open_question" | "follow_up";
    statement: string;
    owner?: string;
  }>>(),
  workshopLearningObjectives: json("workshop_learning_objectives").$type<string[]>(),
  workshopAudienceLevel: varchar("workshop_audience_level", { length: 24 }),
  workshopPrerequisites: text("workshop_prerequisites"),
  workshopInstructors: json("workshop_instructors").$type<Array<{
    name: string;
    institution: string;
    role: "instructor" | "helper";
    expertise: string;
  }>>(),
  workshopSetupItems: json("workshop_setup_items").$type<Array<{
    name: string;
    kind: "hardware" | "software" | "account" | "dataset";
    requirement: "required" | "recommended" | "provided";
    platforms?: Array<"windows" | "macos" | "linux" | "web" | "other">;
    setupUrl?: string;
    note?: string;
  }>>(),
  workshopHandsOnTasks: json("workshop_hands_on_tasks").$type<Array<{
    title: string;
    mode: "guided" | "individual" | "pair" | "group";
    durationMinutes: number;
    expectedOutput: string;
  }>>(),
  workshopMaterials: json("workshop_materials").$type<Array<{
    title: string;
    kind: "setup" | "lesson" | "dataset" | "code" | "slides" | "template" | "reference";
    officialUrl: string;
    access: "open" | "registered" | "institution" | "on_request";
  }>>(),
  workshopExpectedOutputs: json("workshop_expected_outputs").$type<string[]>(),
  workshopOutcomeSummary: text("workshop_outcome_summary"),
  workshopOutcomeUrl: varchar("workshop_outcome_url", { length: 500 }),
  sourceName: varchar("source_name", { length: 160 }),
  sourceUrl: varchar("source_url", { length: 500 }),
  rightsNote: varchar("rights_note", { length: 500 }),
  metadataVerifiedAt: datetime("metadata_verified_at"),
  isUpcoming: boolean("is_upcoming").default(true).notNull(),
  capacity: int("capacity").default(0).notNull(),
  status: publishStatus().notNull().default("published"),
  description: text("description"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  index("events_subject_type_idx").on(table.subject, table.eventType),
  index("events_starts_at_idx").on(table.startsAt)
]);

export const registrations = mysqlTable("registrations", {
  id: serial("id").primaryKey(),
  eventId: int("event_id").notNull(),
  userId: int("user_id").notNull(),
  userName: varchar("user_name", { length: 80 }).notNull(),
  userEmail: varchar("user_email", { length: 160 }).notNull(),
  status: registrationStatus().notNull().default("pending"),
  note: text("note"),
  reviewNote: text("review_note"),
  reviewedAt: datetime("reviewed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("registrations_event_user_uidx").on(table.eventId, table.userId)
]);

export const frontierNews = mysqlTable("frontier_news", {
  id: serial("id").primaryKey(),
  title: varchar("title", { length: 255 }).notNull(),
  newsType: frontierCategoryEnum.notNull(),
  subject: varchar("subject", { length: 40 }).notNull(),
  sourceName: varchar("source_name", { length: 160 }),
  sourceUrl: varchar("source_url", { length: 500 }),
  author: varchar("author", { length: 255 }),
  coverImage: varchar("cover_image", { length: 500 }),
  summary: text("summary").notNull(),
  body: mediumtext("body"),
  highlights: json("highlights").$type<string[]>(),
  officialDocumentUrl: varchar("official_document_url", { length: 500 }),
  documentNumber: varchar("document_number", { length: 120 }),
  versionLabel: varchar("version_label", { length: 120 }),
  issuingBody: varchar("issuing_body", { length: 255 }),
  effectiveAt: datetime("effective_at"),
  methodology: text("methodology"),
  dataSources: json("data_sources").$type<string[]>(),
  relatedEventTitle: varchar("related_event_title", { length: 255 }),
  relatedEventUrl: varchar("related_event_url", { length: 500 }),
  correctionNotice: text("correction_notice"),
  evidenceSources: json("evidence_sources").$type<string[]>(),
  rightsNote: varchar("rights_note", { length: 500 }),
  metadataVerifiedAt: datetime("metadata_verified_at"),
  status: publishStatus().notNull().default("published"),
  hot: boolean("hot").default(false).notNull(),
  publishedAt: datetime("published_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  index("frontier_subject_type_idx").on(table.subject, table.newsType),
  index("frontier_published_at_idx").on(table.publishedAt)
]);

export const subjectDatabases = mysqlTable("subject_databases", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 160 }).notNull(),
  englishName: varchar("english_name", { length: 255 }),
  subject: varchar("subject", { length: 40 }).notNull(),
  issn: varchar("issn", { length: 40 }),
  eissn: varchar("eissn", { length: 40 }),
  cn: varchar("cn", { length: 40 }),
  publisher: varchar("publisher", { length: 160 }),
  publicationPeriod: varchar("publication_period", { length: 80 }),
  language: varchar("language", { length: 40 }),
  journalScope: text("journal_scope"),
  authorGuidelinesUrl: varchar("author_guidelines_url", { length: 500 }),
  indexingInfo: varchar("indexing_info", { length: 500 }),
  openAccessPolicy: varchar("open_access_policy", { length: 255 }),
  journalAccessMode: journalAccessModeEnum.default("unknown"),
  licenseName: varchar("license_name", { length: 160 }),
  licenseUrl: varchar("license_url", { length: 500 }),
  accessNote: varchar("access_note", { length: 500 }),
  latestIssueLabel: varchar("latest_issue_label", { length: 160 }),
  latestIssuePublishedAt: datetime("latest_issue_published_at"),
  latestIssueUrl: varchar("latest_issue_url", { length: 500 }),
  latestIssueContents: json("latest_issue_contents").$type<Array<{ title: string; authors?: string; landingUrl: string; access: "open" | "restricted" | "unknown" }>>(),
  metadataSourceName: varchar("metadata_source_name", { length: 160 }),
  metadataSourceUrl: varchar("metadata_source_url", { length: 500 }),
  rightsNote: varchar("rights_note", { length: 500 }),
  metadataVerifiedAt: datetime("metadata_verified_at"),
  databaseType: databaseTypeEnum.notNull(),
  description: text("description"),
  url: varchar("url", { length: 500 }),
  submissionUrl: varchar("submission_url", { length: 500 }),
  logoUrl: varchar("logo_url", { length: 500 }),
  accessType: accessTypeEnum.notNull().default("public"),
  isCore: boolean("is_core").default(false).notNull(),
  sortOrder: int("sort_order").default(0).notNull(),
  status: publishStatus().notNull().default("published"),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  index("subject_databases_subject_type_idx").on(table.subject, table.databaseType)
]);

export const faqs = mysqlTable("faqs", {
  id: serial("id").primaryKey(),
  category: varchar("category", { length: 80 }).notNull(),
  subject: varchar("subject", { length: 40 }),
  question: varchar("question", { length: 255 }).notNull(),
  answer: text("answer").notNull(),
  summary: varchar("summary", { length: 500 }),
  steps: json("steps").$type<string[]>(),
  sourceName: varchar("source_name", { length: 160 }),
  sourceUrl: varchar("source_url", { length: 500 }),
  relatedQuestions: json("related_questions").$type<string[]>(),
  rightsNote: varchar("rights_note", { length: 500 }),
  reviewedAt: datetime("reviewed_at"),
  viewCount: int("view_count").default(0).notNull(),
  sortOrder: int("sort_order").default(0).notNull(),
  published: boolean("published").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  index("faqs_category_published_sort_idx").on(table.category, table.published, table.sortOrder)
]);

export const feedbacks = mysqlTable("feedbacks", {
  id: serial("id").primaryKey(),
  userId: int("user_id"),
  feedbackType: feedbackTypeEnum.notNull().default("suggestion"),
  title: varchar("title", { length: 160 }),
  content: text("content").notNull(),
  adminReply: text("admin_reply"),
  status: feedbackStatus().notNull().default("pending"),
  createdAt: timestamp("created_at").defaultNow().notNull()
});

export const journalReviews = mysqlTable("journal_reviews", {
  id: serial("id").primaryKey(),
  databaseId: int("database_id"),
  journalName: varchar("journal_name", { length: 255 }).notNull(),
  userId: int("user_id").notNull(),
  userName: varchar("user_name", { length: 80 }).notNull(),
  reviewCycle: varchar("review_cycle", { length: 80 }),
  acceptanceExperience: text("acceptance_experience"),
  pitfalls: text("pitfalls"),
  rating: int("rating").default(5).notNull(),
  status: reviewStatus().notNull().default("pending"),
  adminNotes: text("admin_notes"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  index("journal_reviews_database_status_idx").on(table.databaseId, table.status)
]);

export const userReviews = mysqlTable("user_reviews", {
  id: serial("id").primaryKey(),
  userId: int("user_id").notNull(),
  userName: varchar("user_name", { length: 80 }).notNull(),
  rating: int("rating").notNull(),
  content: text("content").notNull(),
  likes: int("likes").default(0).notNull(),
  isFeatured: boolean("is_featured").default(false).notNull(),
  status: publishStatus().notNull().default("pending"),
  createdAt: timestamp("created_at").defaultNow().notNull()
});

export const chatMessages = mysqlTable("chat_messages", {
  id: serial("id").primaryKey(),
  userId: int("user_id"),
  sessionId: varchar("session_id", { length: 120 }).notNull(),
  // 同一次提问在断网、刷新、服务重启后的稳定幂等键。用户与助手消息共用它，
  // 使恢复请求可以取回最终答案而不会重复扣额度、重复写入历史。
  requestId: varchar("request_id", { length: 64 }),
  role: varchar("role", { length: 40 }).notNull(),
  content: text("content").notNull(),
  citations: json("citations"),
  deliveryStatus: varchar("delivery_status", { length: 20 }).notNull().default("completed"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("chat_messages_user_request_role_uidx").on(table.userId, table.requestId, table.role),
  index("chat_messages_user_session_time_idx").on(table.userId, table.sessionId, table.createdAt)
]);

// 智能问答运行台账：每次模型调用记一条，供管理端监控延迟、成败、召回来源与用量。
// 这是「大模型业务系统」中台层的可观测性底座——没有它，线上出问题只能靠猜。
export const llmCallLogs = mysqlTable("llm_call_logs", {
  id: serial("id").primaryKey(),
  userId: int("user_id"),
  sessionId: varchar("session_id", { length: 120 }).notNull(),
  feature: varchar("feature", { length: 40 }).notNull(),
  mode: varchar("mode", { length: 20 }).notNull(),
  subject: varchar("subject", { length: 60 }),
  question: varchar("question", { length: 500 }).notNull(),
  status: varchar("status", { length: 20 }).notNull(),        // success / failed / rejected
  failReason: varchar("fail_reason", { length: 200 }),
  latencyMs: int("latency_ms").notNull(),
  firstTokenMs: int("first_token_ms"),
  answerChars: int("answer_chars").notNull().default(0),
  knowledgeHits: int("knowledge_hits").notNull().default(0),
  webHits: int("web_hits").notNull().default(0),
  toolsUsed: varchar("tools_used", { length: 200 }),
  modelName: varchar("model_name", { length: 120 }),
  promptVersion: varchar("prompt_version", { length: 40 }),
  providerRequestId: varchar("provider_request_id", { length: 120 }),
  finishReason: varchar("finish_reason", { length: 40 }),
  errorCategory: varchar("error_category", { length: 40 }),
  inputTokens: int("input_tokens"),
  outputTokens: int("output_tokens"),
  reasoningTokens: int("reasoning_tokens"),
  cacheReadTokens: int("cache_read_tokens"),
  cacheWriteTokens: int("cache_write_tokens"),
  usageSource: varchar("usage_source", { length: 20 }),
  estimatedCostMicros: int("estimated_cost_micros"),
  pricingSnapshot: json("pricing_snapshot"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  index("llm_call_logs_created_model_idx").on(table.createdAt, table.modelName),
  index("llm_call_logs_status_created_idx").on(table.status, table.createdAt)
]);

// 熔断历史必须持久化：进程重启会清空内存状态，但故障发生、打开、半开和恢复的证据不能消失。
// 仅记录模型名和错误分类，不记录 endpoint、prompt、响应正文或任何密钥。
export const llmCircuitEvents = mysqlTable("llm_circuit_events", {
  id: serial("id").primaryKey(),
  modelName: varchar("model_name", { length: 120 }).notNull(),
  eventType: varchar("event_type", { length: 24 }).notNull(),
  consecutiveFailures: int("consecutive_failures").notNull().default(0),
  reasonCategory: varchar("reason_category", { length: 40 }),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  index("llm_circuit_events_model_time_idx").on(table.modelName, table.createdAt),
  index("llm_circuit_events_type_time_idx").on(table.eventType, table.createdAt)
]);

// ================= 可恢复 Agent Loop（0012）=================
// Agent 的目标、结构化动作与经过裁剪的工具结果会持久化；模型思维链永不入库。
// 租约字段让多个后端实例用 CAS 抢占同一任务，进程崩溃后可由其他实例继续。
export const agentRuns = mysqlTable("agent_runs", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  userId: int("user_id").notNull(),
  sessionId: varchar("session_id", { length: 120 }).notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }),
  goal: text("goal").notNull(),
  subject: varchar("subject", { length: 60 }),
  status: mysqlEnum("status", ["pending", "running", "waiting", "waiting_for_user", "paused", "completed", "partial", "failed", "cancelled"])
    .notNull()
    .default("pending"),
  phase: varchar("phase", { length: 32 }).notNull().default("planning"),
  state: json("state").notNull(),
  answer: text("answer"),
  currentStep: int("current_step").notNull().default(0),
  maxSteps: int("max_steps").notNull().default(6),
  toolCallCount: int("tool_call_count").notNull().default(0),
  maxToolCalls: int("max_tool_calls").notNull().default(4),
  terminationReason: varchar("termination_reason", { length: 48 }),
  errorCategory: varchar("error_category", { length: 48 }),
  leaseOwner: varchar("lease_owner", { length: 64 }),
  leaseExpiresAt: datetime("lease_expires_at"),
  pauseRequestedAt: datetime("pause_requested_at"),
  pauseRequestedBy: int("pause_requested_by"),
  pauseReason: varchar("pause_reason", { length: 500 }),
  cancelRequestedAt: datetime("cancel_requested_at"),
  cancelRequestedBy: int("cancel_requested_by"),
  cancelReason: varchar("cancel_reason", { length: 500 }),
  nextAttemptAt: datetime("next_attempt_at"),
  activeWallTimeMs: int("active_wall_time_ms").notNull().default(0),
  version: int("version").notNull().default(0),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("agent_runs_public_id_uidx").on(table.publicId),
  uniqueIndex("agent_runs_user_request_uidx").on(table.userId, table.requestKey),
  index("agent_runs_user_session_time_idx").on(table.userId, table.sessionId, table.createdAt),
  index("agent_runs_status_lease_idx").on(table.status, table.leaseExpiresAt)
]);

export const agentRunSteps = mysqlTable("agent_run_steps", {
  id: int("id").autoincrement().primaryKey(),
  runId: int("run_id").notNull(),
  ordinal: int("ordinal").notNull(),
  attempt: int("attempt").notNull().default(1),
  kind: varchar("kind", { length: 24 }).notNull(),
  status: mysqlEnum("status", ["running", "completed", "failed", "cancelled"]).notNull(),
  actionName: varchar("action_name", { length: 80 }),
  actionHash: varchar("action_hash", { length: 64 }),
  args: json("args"),
  result: json("result"),
  newInfoHash: varchar("new_info_hash", { length: 64 }),
  latencyMs: int("latency_ms"),
  errorCategory: varchar("error_category", { length: 48 }),
  startedAt: datetime("started_at").notNull(),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("agent_run_steps_run_ordinal_attempt_uidx").on(table.runId, table.ordinal, table.attempt),
  index("agent_run_steps_run_id_idx").on(table.runId, table.id),
  index("agent_run_steps_action_hash_idx").on(table.runId, table.actionHash)
]);

// 事件是客户端恢复游标；自增 id 可直接作为 afterId，不要求同一 run 内连续。
// delta 必须由上层合并后写入，禁止逐 token 写 MySQL。
export const agentRunEvents = mysqlTable("agent_run_events", {
  id: int("id").autoincrement().primaryKey(),
  runId: int("run_id").notNull(),
  eventType: mysqlEnum("event_type", ["status", "delta", "replace", "done", "error"]).notNull(),
  payload: json("payload").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  index("agent_run_events_run_cursor_idx").on(table.runId, table.id)
]);

export const partners = mysqlTable("partners", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 160 }).notNull(),
  partnerType: varchar("partner_type", { length: 80 }),
  description: text("description"),
  logoUrl: varchar("logo_url", { length: 500 }),
  websiteUrl: varchar("website_url", { length: 500 }),
  subject: varchar("subject", { length: 40 }),
  address: varchar("address", { length: 255 }),
  contact: varchar("contact", { length: 160 }),
  sortOrder: int("sort_order").default(0).notNull(),
  visible: boolean("visible").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
});

export const friendLinks = mysqlTable("friend_links", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 160 }).notNull(),
  url: varchar("url", { length: 500 }).notNull(),
  description: text("description"),
  sortOrder: int("sort_order").default(0).notNull(),
  visible: boolean("visible").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
});

export const siteSettings = mysqlTable("site_settings", {
  id: serial("id").primaryKey(),
  settingKey: varchar("setting_key", { length: 120 }).notNull().unique(),
  settingValue: json("setting_value").notNull(),
  description: text("description"),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
});

export const notifications = mysqlTable("notifications", {
  id: serial("id").primaryKey(),
  userId: int("user_id"),
  title: varchar("title", { length: 160 }).notNull(),
  content: text("content").notNull(),
  notificationType: varchar("notification_type", { length: 80 }).default("system").notNull(),
  read: boolean("read").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
});

// LLM 每日配额原子计数：并发提问时"先数消息再放行"会被同时到达的请求一起穿透，
// 这张表用「条件自增的受影响行数」做原子判定，多实例部署同样正确。
export const llmDailyQuota = mysqlTable("llm_daily_quota", {
  userId: int("user_id").notNull(),
  day: varchar("day", { length: 10 }).notNull(),
  used: int("used").notNull().default(0)
}, (table) => [primaryKey({ columns: [table.userId, table.day] })]);

// AI 阶段表：为知识库与 RAG 数据接入预留的正式结构。
// 甲方提供数据源后，采集入库流程只需写入这两张表，无需再改结构。
export const knowledgeDocuments = mysqlTable("knowledge_documents", {
  id: serial("id").primaryKey(),
  title: varchar("title", { length: 255 }).notNull(),
  subject: varchar("subject", { length: 40 }),
  sourceType: mysqlEnum("source_type", ["manual", "library", "database", "crawler", "api"]).default("manual").notNull(),
  sourceUrl: varchar("source_url", { length: 500 }),
  license: varchar("license", { length: 120 }),
  ingestStatus: mysqlEnum("ingest_status", ["pending", "processing", "ready", "failed"]).default("pending").notNull(),
  checksum: varchar("checksum", { length: 64 }),
  errorMessage: varchar("error_message", { length: 500 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  index("knowledge_documents_subject_idx").on(table.subject),
  index("knowledge_documents_status_idx").on(table.ingestStatus)
]);

export const knowledgeChunks = mysqlTable("knowledge_chunks", {
  id: serial("id").primaryKey(),
  documentId: int("document_id").notNull(),
  chunkIndex: int("chunk_index").notNull(),
  content: text("content").notNull(),
  embedding: json("embedding"),
  embeddingModel: varchar("embedding_model", { length: 120 }),
  tokenCount: int("token_count"),
  metadata: json("metadata"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("knowledge_chunks_document_chunk_uidx").on(table.documentId, table.chunkIndex),
  index("knowledge_chunks_document_idx").on(table.documentId)
]);

// 功能补充表：用户评价点赞去重（一人一赞由唯一索引保证）。
export const reviewLikes = mysqlTable("review_likes", {
  id: serial("id").primaryKey(),
  reviewId: int("review_id").notNull(),
  userId: int("user_id").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("review_likes_review_user_uidx").on(table.reviewId, table.userId),
  index("review_likes_review_idx").on(table.reviewId)
]);

// 功能补充表：个人中心「浏览记录」。同一用户重看同一条目时刷新时间而不重复记录。
export const browseRecords = mysqlTable("browse_records", {
  id: serial("id").primaryKey(),
  userId: int("user_id").notNull(),
  module: varchar("module", { length: 20 }).notNull(),
  itemId: varchar("item_id", { length: 60 }).notNull(),
  title: varchar("title", { length: 200 }).notNull(),
  subject: varchar("subject", { length: 40 }),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("browse_records_user_item_uidx").on(table.userId, table.module, table.itemId),
  index("browse_records_user_time_idx").on(table.userId, table.createdAt)
]);

// ================= 知识图谱物化表 =================
// 业务库没有外键，实体间关系全靠字符串推断（作者名匹配专家、researchAreas JSON 展开、
// organizer 切分…）。在线推断又慢又难索引，因此用构建脚本把「隐式关系」一次性物化成
// 下面两张表，线上接口只对它们做逐跳 BFS（全部走索引）。数据变更后重跑构建即可。
// 构建入口：backend/scripts/build-graph.ts（也可由管理端「重建图谱」触发）。
export const graphNodes = mysqlTable("graph_nodes", {
  id: int("id").autoincrement().primaryKey(),
  // subject | expert | journal | resource | event | news | area | institution
  nodeType: varchar("node_type", { length: 20 }).notNull(),
  entityId: varchar("entity_id", { length: 191 }).notNull(),   // 业务主键或（方向/机构的）名称
  label: varchar("label", { length: 255 }).notNull(),
  normalizedLabel: varchar("normalized_label", { length: 255 }).default("").notNull(),  // 规范化后的检索键
  subject: varchar("subject", { length: 40 }),
  summary: varchar("summary", { length: 500 }),
  degree: int("degree").default(0).notNull(),                  // 构建时统计的连接数，节点大小与过滤都用它
  weightedDegree: int("weighted_degree").default(0).notNull(), // 边权求和，力导向距离与排序用
  weight: int("weight").default(0).notNull(),                  // 影响力/引用等排序权重
  year: int("year"),                                           // 时间切片（有年份语义的实体）
  graphVersion: int("graph_version").default(1).notNull(),     // 版本化构建：只查 active 版本
  sourceType: varchar("source_type", { length: 30 }).default("db_row").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  communityId: int("community_id"),                            // 社区发现结果，对应 graph_communities.community_id（同版本内）
  meta: json("meta")                                           // 悬停详情卡所需字段
}, (table) => [
  uniqueIndex("graph_nodes_ver_type_entity_uidx").on(table.graphVersion, table.nodeType, table.entityId),
  index("graph_nodes_degree_idx").on(table.degree)
]);

// 边**双向存储**（A→B 与 B→A 各一条）：BFS 查询简化为 src_id IN (...) 的单索引扫描，
// 避免 (src IN … OR dst IN …) 迫使 MySQL 走不稳定的 index_merge。规模翻倍后仍仅数万行。
export const graphEdges = mysqlTable("graph_edges", {
  id: int("id").autoincrement().primaryKey(),
  srcId: int("src_id").notNull(),
  dstId: int("dst_id").notNull(),
  // belongs_to | researches | affiliated_with | authored_by | tagged | hosted_by
  edgeType: varchar("edge_type", { length: 24 }).notNull(),
  weight: int("weight").default(1).notNull(),
  directed: tinyint("directed").default(0).notNull(),
  // 证据与置信度：推断关系不许冒充事实。db_field=确定性字段关联（置信度 1.00），
  // field_match=字符串匹配推断（如资源作者名匹配专家，须记录匹配依据原文）
  confidence: decimal("confidence", { precision: 3, scale: 2 }).default("1.00").notNull(),
  evidenceType: varchar("evidence_type", { length: 30 }).default("db_field").notNull(),
  evidenceId: varchar("evidence_id", { length: 191 }),
  evidenceText: varchar("evidence_text", { length: 500 }),
  graphVersion: int("graph_version").default(1).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  index("graph_edges_src_idx").on(table.srcId),
  index("graph_edges_ver_src_idx").on(table.graphVersion, table.srcId),
  uniqueIndex("graph_edges_ver_pair_uidx").on(table.graphVersion, table.srcId, table.dstId, table.edgeType)
]);

// 构建版本台账：building → active（原子切换，旧版本转 retired）/ failed。
// 防并发构建、防半成品被读到、留存每次构建的统计与错误。
export const graphBuilds = mysqlTable("graph_builds", {
  id: int("id").autoincrement().primaryKey(),
  version: int("version").notNull(),
  status: varchar("status", { length: 16 }).default("building").notNull(),
  nodeCount: int("node_count").default(0).notNull(),
  edgeCount: int("edge_count").default(0).notNull(),
  stats: json("stats"),
  error: text("error"),
  triggeredBy: int("triggered_by"),
  startedAt: timestamp("started_at").defaultNow().notNull(),
  finishedAt: timestamp("finished_at")
}, (table) => [uniqueIndex("graph_builds_version_uidx").on(table.version)]);

// 图谱二期：社区发现结果。构建脚本跑完聚类后把每个社区落一行，
// 前端「按社区着色/折叠」与摘要卡片直接读这张表，不在线算。
// level 支持多层级社区（0 为最粗粒度），同一版本内 community_id 唯一。
export const graphCommunities = mysqlTable("graph_communities", {
  id: int("id").autoincrement().primaryKey(),
  graphVersion: int("graph_version").default(1).notNull(),
  communityId: int("community_id").notNull(),
  level: int("level").default(0).notNull(),
  label: varchar("label", { length: 255 }).notNull(),
  summary: varchar("summary", { length: 500 }),
  size: int("size").default(0).notNull(),
  importance: decimal("importance", { precision: 10, scale: 4 }).default("0.0000").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("graph_communities_ver_community_uidx").on(table.graphVersion, table.communityId)
]);

// ================= 科研项目工作区（0014）=================
// 聊天只是入口；论文项目、成员权限、来源与不可变快照才是科研智能体的权威状态。
// 第一阶段只开放 owner 自用，但成员表从一开始就建立，避免后续把 ACL 再塞回消息 JSON。
export const researchProjects = mysqlTable("research_projects", {
  id: int("id").autoincrement().primaryKey(),
  ownerId: bigint("owner_id", { mode: "number", unsigned: true }).notNull().references(() => users.id, { onDelete: "restrict" }),
  title: varchar("title", { length: 255 }).notNull(),
  description: text("description"),
  status: varchar("status", { length: 20 }).default("active").notNull(),
  version: int("version").default(1).notNull(),
  archivedAt: datetime("archived_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  index("research_projects_owner_status_idx").on(table.ownerId, table.status),
  index("research_projects_updated_idx").on(table.updatedAt)
]);

export const projectMembers = mysqlTable("project_members", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull().references(() => researchProjects.id, { onDelete: "cascade" }),
  userId: bigint("user_id", { mode: "number", unsigned: true }).notNull().references(() => users.id, { onDelete: "restrict" }),
  role: varchar("role", { length: 20 }).default("viewer").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("project_members_project_user_uidx").on(table.projectId, table.userId),
  index("project_members_user_idx").on(table.userId)
]);

// 来源记录保存稳定书目身份；原始 API 返回永远写入 source_snapshots，不覆盖旧快照。
// 解析块、摘要、向量和记忆只能引用 snapshot，且必须能由 snapshot 重建。
export const researchSources = mysqlTable("research_sources", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  canonicalType: varchar("canonical_type", { length: 24 }).notNull(),
  canonicalKey: varchar("canonical_key", { length: 191 }).notNull(),
  title: varchar("title", { length: 500 }).notNull(),
  sourceType: varchar("source_type", { length: 40 }).default("article").notNull(),
  provider: varchar("provider", { length: 40 }).notNull(),
  externalId: varchar("external_id", { length: 191 }),
  doi: varchar("doi", { length: 191 }),
  url: varchar("url", { length: 500 }),
  authors: json("authors"),
  publicationYear: int("publication_year"),
  license: varchar("license", { length: 120 }),
  metadata: json("metadata"),
  createdBy: int("created_by").notNull(),
  archivedAt: datetime("archived_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_sources_project_canonical_uidx").on(table.projectId, table.canonicalKey),
  uniqueIndex("research_sources_project_id_uidx").on(table.projectId, table.id),
  index("research_sources_project_updated_idx").on(table.projectId, table.updatedAt),
  index("research_sources_provider_external_idx").on(table.provider, table.externalId)
]);

// ================= 超大语料摄取与内容寻址底座（0018）=================
// corpus 是项目内长期研究语料的稳定身份；原文件只保存到私有对象存储，数据库仅保存
// content-addressed 对象身份和不可变血缘。parser/version/config hash 共同决定所有派生数据，
// 因而升级解析器时可以精确失效并重建 block/chunk/embedding，而不改写原始对象。
export const researchCorpora = mysqlTable("research_corpora", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  status: mysqlEnum("status", ["active", "archived"]).default("active").notNull(),
  version: int("version").default(1).notNull(),
  createdBy: int("created_by").notNull(),
  archivedAt: datetime("archived_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_corpora_public_id_uidx").on(table.publicId),
  uniqueIndex("research_corpora_project_id_uidx").on(table.projectId, table.id),
  index("research_corpora_project_status_idx").on(table.projectId, table.status),
  foreignKey({
    name: "research_corpora_project_fk",
    columns: [table.projectId],
    foreignColumns: [researchProjects.id]
  }).onDelete("restrict")
]);

export const researchSourceObjects = mysqlTable("research_source_objects", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  sha256: varchar("sha256", { length: 64 }).notNull(),
  byteSize: bigint("byte_size", { mode: "number", unsigned: true }).notNull(),
  storageProvider: varchar("storage_provider", { length: 32 }).notNull(),
  storageBucket: varchar("storage_bucket", { length: 191 }).notNull(),
  storageKey: varchar("storage_key", { length: 768 }).notNull(),
  objectVersion: varchar("object_version", { length: 191 }),
  etag: varchar("etag", { length: 191 }),
  originalFilename: varchar("original_filename", { length: 500 }).notNull(),
  mediaType: varchar("media_type", { length: 191 }).notNull(),
  detectedFormat: varchar("detected_format", { length: 40 }).notNull(),
  license: varchar("license", { length: 120 }),
  encryptionKeyVersion: varchar("encryption_key_version", { length: 80 }),
  metadata: json("metadata"),
  createdBy: int("created_by").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  revokedAt: datetime("revoked_at"),
  deletedAt: datetime("deleted_at")
}, (table) => [
  uniqueIndex("research_source_objects_public_id_uidx").on(table.publicId),
  uniqueIndex("research_source_objects_project_sha_uidx").on(table.projectId, table.sha256),
  uniqueIndex("research_source_objects_project_id_uidx").on(table.projectId, table.id),
  index("research_source_objects_project_created_idx").on(table.projectId, table.createdAt),
  foreignKey({
    name: "research_source_objects_project_fk",
    columns: [table.projectId],
    foreignColumns: [researchProjects.id]
  }).onDelete("restrict")
]);

export const researchParserVersions = mysqlTable("research_parser_versions", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  parserName: varchar("parser_name", { length: 120 }).notNull(),
  parserVersion: varchar("parser_version", { length: 80 }).notNull(),
  artifactDigest: varchar("artifact_digest", { length: 191 }).notNull(),
  configHash: varchar("config_hash", { length: 64 }).notNull(),
  supportedFormats: json("supported_formats").notNull(),
  capabilities: json("capabilities"),
  status: mysqlEnum("status", ["active", "deprecated", "disabled"]).default("active").notNull(),
  createdBy: int("created_by").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_parser_versions_public_id_uidx").on(table.publicId),
  uniqueIndex("research_parser_versions_identity_uidx").on(table.projectId, table.parserName, table.parserVersion, table.configHash),
  uniqueIndex("research_parser_versions_project_id_uidx").on(table.projectId, table.id),
  foreignKey({
    name: "research_parser_versions_project_fk",
    columns: [table.projectId],
    foreignColumns: [researchProjects.id]
  }).onDelete("restrict")
]);

export const sourceSnapshots = mysqlTable("source_snapshots", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  sourceId: int("source_id").notNull(),
  objectId: int("object_id"),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  snapshotType: varchar("snapshot_type", { length: 32 }).default("metadata").notNull(),
  provider: varchar("provider", { length: 40 }).notNull(),
  sourceUrl: varchar("source_url", { length: 500 }),
  license: varchar("license", { length: 120 }),
  rawPayload: json("raw_payload").notNull(),
  retrievedAt: datetime("retrieved_at").notNull(),
  parserVersion: varchar("parser_version", { length: 80 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("source_snapshots_source_hash_uidx").on(table.sourceId, table.contentHash),
  uniqueIndex("source_snapshots_project_id_uidx").on(table.projectId, table.id),
  index("source_snapshots_source_time_idx").on(table.sourceId, table.retrievedAt),
  index("source_snapshots_object_idx").on(table.objectId),
  foreignKey({
    name: "source_snapshots_project_source_fk",
    columns: [table.projectId, table.sourceId],
    foreignColumns: [researchSources.projectId, researchSources.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "source_snapshots_project_object_fk",
    columns: [table.projectId, table.objectId],
    foreignColumns: [researchSourceObjects.projectId, researchSourceObjects.id]
  }).onDelete("restrict")
]);

// corpus_source 冻结 corpus、对象与 source snapshot 的对应关系。新解析作业只从这里取输入；
// metadata-only 的历史 snapshot 无需回填 object_id，因此 0018 对旧数据完全 additive。
export const researchCorpusSources = mysqlTable("research_corpus_sources", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  corpusId: int("corpus_id").notNull(),
  sourceId: int("source_id").notNull(),
  snapshotId: int("snapshot_id").notNull(),
  objectId: int("object_id").notNull(),
  editionLabel: varchar("edition_label", { length: 255 }),
  ordinal: int("ordinal").default(0).notNull(),
  status: mysqlEnum("status", ["pending", "ingesting", "ready", "failed", "revoked"]).default("pending").notNull(),
  version: int("version").default(1).notNull(),
  createdBy: int("created_by").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
  revokedAt: datetime("revoked_at")
}, (table) => [
  uniqueIndex("research_corpus_sources_public_id_uidx").on(table.publicId),
  uniqueIndex("research_corpus_sources_corpus_object_uidx").on(table.corpusId, table.objectId),
  uniqueIndex("research_corpus_sources_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_corpus_sources_lineage_id_uidx").on(table.projectId, table.corpusId, table.id),
  index("research_corpus_sources_corpus_status_idx").on(table.corpusId, table.status),
  foreignKey({
    name: "research_corpus_sources_corpus_fk",
    columns: [table.projectId, table.corpusId],
    foreignColumns: [researchCorpora.projectId, researchCorpora.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_corpus_sources_source_fk",
    columns: [table.projectId, table.sourceId],
    foreignColumns: [researchSources.projectId, researchSources.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_corpus_sources_snapshot_fk",
    columns: [table.projectId, table.snapshotId],
    foreignColumns: [sourceSnapshots.projectId, sourceSnapshots.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_corpus_sources_object_fk",
    columns: [table.projectId, table.objectId],
    foreignColumns: [researchSourceObjects.projectId, researchSourceObjects.id]
  }).onDelete("restrict")
]);

export const researchIngestionJobs = mysqlTable("research_ingestion_jobs", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  corpusId: int("corpus_id").notNull(),
  corpusSourceId: int("corpus_source_id").notNull(),
  snapshotId: int("snapshot_id").notNull(),
  parserVersionId: int("parser_version_id").notNull(),
  status: mysqlEnum("status", ["queued", "running", "paused", "completed", "failed", "cancelled"]).default("queued").notNull(),
  phase: mysqlEnum("phase", ["verify", "parse", "chunk", "embed", "index", "finalize"]).default("verify").notNull(),
  version: int("version").default(1).notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  inputHash: varchar("input_hash", { length: 64 }).notNull(),
  attempt: int("attempt").default(0).notNull(),
  maxAttempts: int("max_attempts").default(5).notNull(),
  priority: int("priority").default(0).notNull(),
  checkpointVersion: int("checkpoint_version").default(0).notNull(),
  checkpoint: json("checkpoint"),
  processedBytes: bigint("processed_bytes", { mode: "number", unsigned: true }).default(0).notNull(),
  processedBlocks: int("processed_blocks").default(0).notNull(),
  processedChunks: int("processed_chunks").default(0).notNull(),
  leaseOwner: varchar("lease_owner", { length: 191 }),
  leaseExpiresAt: datetime("lease_expires_at"),
  heartbeatAt: datetime("heartbeat_at"),
  pauseRequestedAt: datetime("pause_requested_at"),
  pauseRequestedBy: int("pause_requested_by"),
  pauseReason: varchar("pause_reason", { length: 500 }),
  cancelRequestedAt: datetime("cancel_requested_at"),
  cancelRequestedBy: int("cancel_requested_by"),
  cancelReason: varchar("cancel_reason", { length: 500 }),
  nextAttemptAt: datetime("next_attempt_at"),
  errorCode: varchar("error_code", { length: 80 }),
  errorMessage: text("error_message"),
  deadLetteredAt: datetime("dead_lettered_at"),
  createdBy: int("created_by").notNull(),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_ingestion_jobs_public_id_uidx").on(table.publicId),
  uniqueIndex("research_ingestion_jobs_source_request_uidx").on(table.corpusSourceId, table.requestKey),
  uniqueIndex("research_ingestion_jobs_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_ingestion_jobs_lineage_id_uidx").on(table.projectId, table.corpusSourceId, table.snapshotId, table.id),
  uniqueIndex("research_ingestion_jobs_summary_lineage_uidx").on(
    table.projectId, table.corpusSourceId, table.snapshotId, table.id, table.parserVersionId
  ),
  index("research_ingestion_jobs_claim_idx").on(table.status, table.nextAttemptAt, table.priority, table.createdAt),
  index("research_ingestion_jobs_lease_idx").on(table.status, table.leaseExpiresAt),
  foreignKey({
    name: "research_ingestion_jobs_corpus_source_fk",
    columns: [table.projectId, table.corpusId, table.corpusSourceId],
    foreignColumns: [researchCorpusSources.projectId, researchCorpusSources.corpusId, researchCorpusSources.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_ingestion_jobs_snapshot_fk",
    columns: [table.projectId, table.snapshotId],
    foreignColumns: [sourceSnapshots.projectId, sourceSnapshots.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_ingestion_jobs_parser_fk",
    columns: [table.projectId, table.parserVersionId],
    foreignColumns: [researchParserVersions.projectId, researchParserVersions.id]
  }).onDelete("restrict")
]);

export const researchIndexJobs = mysqlTable("research_index_jobs", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  corpusId: int("corpus_id").notNull(),
  ingestionJobId: int("ingestion_job_id").notNull(),
  createdBy: int("created_by").notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  configHash: varchar("config_hash", { length: 64 }).notNull(),
  activeKey: varchar("active_key", { length: 100 }),
  status: mysqlEnum("status", ["queued", "running", "completed", "failed", "cancelled"]).default("queued").notNull(),
  version: int("version").default(1).notNull(),
  attempt: int("attempt").default(0).notNull(),
  cursorChunkId: int("cursor_chunk_id").default(0).notNull(),
  totalChunks: int("total_chunks").default(0).notNull(),
  processedChunks: int("processed_chunks").default(0).notNull(),
  embeddedChunks: int("embedded_chunks").default(0).notNull(),
  reusedChunks: int("reused_chunks").default(0).notNull(),
  failedChunks: int("failed_chunks").default(0).notNull(),
  leaseOwner: varchar("lease_owner", { length: 80 }),
  leaseExpiresAt: datetime("lease_expires_at"),
  errorCode: varchar("error_code", { length: 80 }),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_index_jobs_public_uidx").on(table.publicId),
  uniqueIndex("research_index_jobs_request_uidx").on(table.ingestionJobId, table.createdBy, table.requestKey),
  uniqueIndex("research_index_jobs_active_uidx").on(table.activeKey),
  index("research_index_jobs_claim_idx").on(table.status, table.leaseExpiresAt, table.id),
  index("research_index_jobs_corpus_idx").on(table.projectId, table.corpusId, table.id),
  foreignKey({ name: "research_index_jobs_ingestion_fk", columns: [table.projectId, table.ingestionJobId],
    foreignColumns: [researchIngestionJobs.projectId, researchIngestionJobs.id] }).onDelete("restrict"),
  foreignKey({ name: "research_index_jobs_corpus_fk", columns: [table.projectId, table.corpusId],
    foreignColumns: [researchCorpora.projectId, researchCorpora.id] }).onDelete("restrict")
]);

export const researchParsedBlocks = mysqlTable("research_parsed_blocks", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  corpusSourceId: int("corpus_source_id").notNull(),
  snapshotId: int("snapshot_id").notNull(),
  ingestionJobId: int("ingestion_job_id").notNull(),
  parserVersionId: int("parser_version_id").notNull(),
  parentBlockId: int("parent_block_id"),
  blockKind: mysqlEnum("block_kind", ["heading", "paragraph", "list", "table", "image", "caption", "footnote", "page_break"]).notNull(),
  ordinal: int("ordinal").notNull(),
  pageStart: int("page_start"),
  pageEnd: int("page_end"),
  sectionPath: json("section_path"),
  bbox: json("bbox"),
  relations: json("relations"),
  content: mediumtext("content").notNull(),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  confidence: decimal("confidence", { precision: 6, scale: 5 }),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_parsed_blocks_public_id_uidx").on(table.publicId),
  uniqueIndex("research_parsed_blocks_job_ordinal_uidx").on(table.ingestionJobId, table.ordinal),
  uniqueIndex("research_parsed_blocks_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_parsed_blocks_lineage_id_uidx").on(table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.id),
  index("research_parsed_blocks_snapshot_page_idx").on(table.snapshotId, table.pageStart, table.ordinal),
  foreignKey({
    name: "research_parsed_blocks_job_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId],
    foreignColumns: [researchIngestionJobs.projectId, researchIngestionJobs.corpusSourceId, researchIngestionJobs.snapshotId, researchIngestionJobs.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_parsed_blocks_parser_fk",
    columns: [table.projectId, table.parserVersionId],
    foreignColumns: [researchParserVersions.projectId, researchParserVersions.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_parsed_blocks_parent_fk",
    columns: [table.projectId, table.parentBlockId],
    foreignColumns: [table.projectId, table.id]
  }).onDelete("restrict")
]);

export const researchSourceChunks = mysqlTable("research_source_chunks", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  corpusSourceId: int("corpus_source_id").notNull(),
  snapshotId: int("snapshot_id").notNull(),
  ingestionJobId: int("ingestion_job_id").notNull(),
  parserVersionId: int("parser_version_id").notNull(),
  parsedBlockId: int("parsed_block_id"),
  chunkKey: varchar("chunk_key", { length: 64 }).notNull(),
  ordinal: int("ordinal").notNull(),
  strategy: varchar("strategy", { length: 80 }).notNull(),
  strategyVersion: varchar("strategy_version", { length: 80 }).notNull(),
  startOffset: int("start_offset"),
  endOffset: int("end_offset"),
  pageStart: int("page_start"),
  pageEnd: int("page_end"),
  sectionPath: json("section_path"),
  tokenCount: int("token_count"),
  content: mediumtext("content").notNull(),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  status: mysqlEnum("status", ["active", "invalidated"]).default("active").notNull(),
  invalidatedAt: datetime("invalidated_at"),
  invalidationReason: varchar("invalidation_reason", { length: 500 }),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_source_chunks_public_id_uidx").on(table.publicId),
  uniqueIndex("research_source_chunks_job_key_uidx").on(table.ingestionJobId, table.chunkKey),
  uniqueIndex("research_source_chunks_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_source_chunks_lineage_id_uidx").on(table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.id),
  index("research_source_chunks_snapshot_order_idx").on(table.snapshotId, table.ordinal),
  index("research_source_chunks_content_hash_idx").on(table.contentHash),
  foreignKey({
    name: "research_source_chunks_job_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId],
    foreignColumns: [researchIngestionJobs.projectId, researchIngestionJobs.corpusSourceId, researchIngestionJobs.snapshotId, researchIngestionJobs.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_source_chunks_parser_fk",
    columns: [table.projectId, table.parserVersionId],
    foreignColumns: [researchParserVersions.projectId, researchParserVersions.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_source_chunks_block_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.parsedBlockId],
    foreignColumns: [researchParsedBlocks.projectId, researchParsedBlocks.corpusSourceId, researchParsedBlocks.snapshotId, researchParsedBlocks.ingestionJobId, researchParsedBlocks.id]
  }).onDelete("restrict")
]);

export const researchChunkEmbeddings = mysqlTable("research_chunk_embeddings", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  corpusSourceId: int("corpus_source_id").notNull(),
  snapshotId: int("snapshot_id").notNull(),
  ingestionJobId: int("ingestion_job_id").notNull(),
  chunkId: int("chunk_id").notNull(),
  provider: varchar("provider", { length: 80 }).notNull(),
  model: varchar("model", { length: 191 }).notNull(),
  modelVersion: varchar("model_version", { length: 80 }).notNull(),
  dimensions: int("dimensions").notNull(),
  spaceHash: varchar("space_hash", { length: 64 }),
  inputHash: varchar("input_hash", { length: 64 }).notNull(),
  embedding: json("embedding"),
  status: mysqlEnum("status", ["pending", "ready", "failed", "invalidated"]).default("pending").notNull(),
  errorCode: varchar("error_code", { length: 80 }),
  errorMessage: text("error_message"),
  invalidatedAt: datetime("invalidated_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_chunk_embeddings_public_id_uidx").on(table.publicId),
  uniqueIndex("research_chunk_embeddings_chunk_model_uidx").on(table.chunkId, table.provider, table.model, table.modelVersion),
  index("research_chunk_embeddings_status_idx").on(table.status, table.createdAt),
  foreignKey({
    name: "research_chunk_embeddings_chunk_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.chunkId],
    foreignColumns: [researchSourceChunks.projectId, researchSourceChunks.corpusSourceId, researchSourceChunks.snapshotId, researchSourceChunks.ingestionJobId, researchSourceChunks.id]
  }).onDelete("restrict")
]);

// ================= 当前解析代、分层摘要与查询上下文包（0025）=================
// corpus source 的状态只能说明“至少有一次摄取成功”，不能区分多个 completed parser job。
// head 单独冻结当前可查询解析代；检索、摘要和 context packet 必须同时命中这条精确血缘。
export const researchCorpusSourceHeads = mysqlTable("research_corpus_source_heads", {
  projectId: int("project_id").notNull(),
  corpusSourceId: int("corpus_source_id").notNull(),
  snapshotId: int("snapshot_id").notNull(),
  ingestionJobId: int("ingestion_job_id").notNull(),
  generation: int("generation").default(1).notNull(),
  activatedAt: datetime("activated_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  primaryKey({ name: "research_corpus_source_heads_pk", columns: [table.projectId, table.corpusSourceId] }),
  uniqueIndex("research_corpus_source_heads_job_uidx").on(table.ingestionJobId),
  index("research_corpus_source_heads_snapshot_idx").on(table.projectId, table.snapshotId),
  foreignKey({
    name: "research_corpus_source_heads_source_fk",
    columns: [table.projectId, table.corpusSourceId],
    foreignColumns: [researchCorpusSources.projectId, researchCorpusSources.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_corpus_source_heads_job_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId],
    foreignColumns: [
      researchIngestionJobs.projectId,
      researchIngestionJobs.corpusSourceId,
      researchIngestionJobs.snapshotId,
      researchIngestionJobs.id
    ]
  }).onDelete("restrict"),
  check("research_corpus_source_heads_generation_chk", sql`${table.generation} > 0`)
]);

export const researchSummaryJobs = mysqlTable("research_summary_jobs", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  corpusId: int("corpus_id").notNull(),
  corpusSourceId: int("corpus_source_id").notNull(),
  snapshotId: int("snapshot_id").notNull(),
  ingestionJobId: int("ingestion_job_id").notNull(),
  parserVersionId: int("parser_version_id").notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  inputHash: varchar("input_hash", { length: 64 }).notNull(),
  status: mysqlEnum("status", ["queued", "running", "completed", "failed", "cancelled"]).default("queued").notNull(),
  phase: mysqlEnum("phase", ["chunk", "section", "document", "finalize"]).default("chunk").notNull(),
  version: int("version").default(1).notNull(),
  attempt: int("attempt").default(0).notNull(),
  maxAttempts: int("max_attempts").default(3).notNull(),
  checkpointVersion: int("checkpoint_version").default(0).notNull(),
  checkpoint: json("checkpoint"),
  leaseOwner: varchar("lease_owner", { length: 191 }),
  leaseExpiresAt: datetime("lease_expires_at"),
  heartbeatAt: datetime("heartbeat_at"),
  nextAttemptAt: datetime("next_attempt_at"),
  modelAlias: varchar("model_alias", { length: 191 }).notNull(),
  modelMode: varchar("model_mode", { length: 32 }).notNull(),
  promptVersion: varchar("prompt_version", { length: 80 }).notNull(),
  schemaContractVersion: varchar("schema_contract_version", { length: 80 }).notNull(),
  skillVersion: varchar("skill_version", { length: 80 }).notNull(),
  errorCode: varchar("error_code", { length: 80 }),
  errorMessage: text("error_message"),
  createdBy: int("created_by").notNull(),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_summary_jobs_public_id_uidx").on(table.publicId),
  uniqueIndex("research_summary_jobs_source_request_uidx").on(table.corpusSourceId, table.requestKey),
  uniqueIndex("research_summary_jobs_generation_input_uidx").on(table.ingestionJobId, table.inputHash),
  uniqueIndex("research_summary_jobs_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_summary_jobs_lineage_id_uidx").on(
    table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.id
  ),
  index("research_summary_jobs_claim_idx").on(table.status, table.nextAttemptAt, table.createdAt),
  index("research_summary_jobs_lease_idx").on(table.status, table.leaseExpiresAt),
  foreignKey({
    name: "research_summary_jobs_source_fk",
    columns: [table.projectId, table.corpusId, table.corpusSourceId],
    foreignColumns: [researchCorpusSources.projectId, researchCorpusSources.corpusId, researchCorpusSources.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_summary_jobs_ingestion_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.parserVersionId],
    foreignColumns: [
      researchIngestionJobs.projectId,
      researchIngestionJobs.corpusSourceId,
      researchIngestionJobs.snapshotId,
      researchIngestionJobs.id,
      researchIngestionJobs.parserVersionId
    ]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_summary_jobs_parser_fk",
    columns: [table.projectId, table.parserVersionId],
    foreignColumns: [researchParserVersions.projectId, researchParserVersions.id]
  }).onDelete("restrict"),
  check("research_summary_jobs_attempt_chk", sql`${table.attempt} >= 0 and ${table.maxAttempts} > 0`)
]);

// ready 节点有完整正文/hash；building 节点永远不进入查询。节点不设 updated_at，
// ready 后业务层只能转 invalidated，不能原地改写摘要正文或 provenance。
export const researchSummaryNodes = mysqlTable("research_summary_nodes", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  corpusSourceId: int("corpus_source_id").notNull(),
  snapshotId: int("snapshot_id").notNull(),
  ingestionJobId: int("ingestion_job_id").notNull(),
  summaryJobId: int("summary_job_id").notNull(),
  level: mysqlEnum("level", ["chunk", "section", "document"]).notNull(),
  nodeKey: varchar("node_key", { length: 64 }).notNull(),
  ordinal: int("ordinal").notNull(),
  sectionPath: json("section_path"),
  inputHash: varchar("input_hash", { length: 64 }).notNull(),
  outputHash: varchar("output_hash", { length: 64 }),
  summaryText: mediumtext("summary_text"),
  status: mysqlEnum("status", ["building", "ready", "invalidated", "failed"]).default("building").notNull(),
  coverage: decimal("coverage", { precision: 6, scale: 5 }),
  qualityMetrics: json("quality_metrics"),
  inputTokenCount: int("input_token_count"),
  outputTokenCount: int("output_token_count"),
  reusedFromNodeId: int("reused_from_node_id"),
  invalidatedAt: datetime("invalidated_at"),
  invalidationReason: varchar("invalidation_reason", { length: 500 }),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_summary_nodes_public_id_uidx").on(table.publicId),
  uniqueIndex("research_summary_nodes_job_key_uidx").on(table.summaryJobId, table.nodeKey),
  uniqueIndex("research_summary_nodes_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_summary_nodes_source_id_uidx").on(table.projectId, table.corpusSourceId, table.id),
  uniqueIndex("research_summary_nodes_lineage_id_uidx").on(
    table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.id
  ),
  index("research_summary_nodes_live_tree_idx").on(
    table.projectId, table.corpusSourceId, table.ingestionJobId, table.status, table.level, table.ordinal
  ),
  index("research_summary_nodes_input_hash_idx").on(table.projectId, table.inputHash, table.status),
  foreignKey({
    name: "research_summary_nodes_job_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.summaryJobId],
    foreignColumns: [
      researchSummaryJobs.projectId,
      researchSummaryJobs.corpusSourceId,
      researchSummaryJobs.snapshotId,
      researchSummaryJobs.ingestionJobId,
      researchSummaryJobs.id
    ]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_summary_nodes_reused_fk",
    columns: [table.projectId, table.corpusSourceId, table.reusedFromNodeId],
    foreignColumns: [table.projectId, table.corpusSourceId, table.id]
  }).onDelete("restrict"),
  check("research_summary_nodes_ready_shape_chk", sql`
    (${table.status} <> 'ready' or (${table.summaryText} is not null and ${table.outputHash} is not null))
  `),
  check("research_summary_nodes_coverage_chk", sql`${table.coverage} is null or (${table.coverage} >= 0 and ${table.coverage} <= 1)`),
  check("research_summary_nodes_tokens_chk", sql`
    (${table.inputTokenCount} is null or ${table.inputTokenCount} >= 0)
    and (${table.outputTokenCount} is null or ${table.outputTokenCount} >= 0)
  `)
]);

export const researchSummaryInputs = mysqlTable("research_summary_inputs", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  corpusSourceId: int("corpus_source_id").notNull(),
  snapshotId: int("snapshot_id").notNull(),
  ingestionJobId: int("ingestion_job_id").notNull(),
  summaryNodeId: int("summary_node_id").notNull(),
  ordinal: int("ordinal").notNull(),
  inputKind: mysqlEnum("input_kind", ["chunk", "summary"]).notNull(),
  inputChunkId: int("input_chunk_id"),
  childSummaryNodeId: int("child_summary_node_id"),
  inputHash: varchar("input_hash", { length: 64 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_summary_inputs_node_ordinal_uidx").on(table.summaryNodeId, table.ordinal),
  index("research_summary_inputs_chunk_idx").on(table.projectId, table.inputChunkId),
  index("research_summary_inputs_child_idx").on(table.projectId, table.childSummaryNodeId),
  foreignKey({
    name: "research_summary_inputs_node_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.summaryNodeId],
    foreignColumns: [
      researchSummaryNodes.projectId,
      researchSummaryNodes.corpusSourceId,
      researchSummaryNodes.snapshotId,
      researchSummaryNodes.ingestionJobId,
      researchSummaryNodes.id
    ]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_summary_inputs_chunk_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.inputChunkId],
    foreignColumns: [
      researchSourceChunks.projectId,
      researchSourceChunks.corpusSourceId,
      researchSourceChunks.snapshotId,
      researchSourceChunks.ingestionJobId,
      researchSourceChunks.id
    ]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_summary_inputs_child_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.childSummaryNodeId],
    foreignColumns: [
      researchSummaryNodes.projectId,
      researchSummaryNodes.corpusSourceId,
      researchSummaryNodes.snapshotId,
      researchSummaryNodes.ingestionJobId,
      researchSummaryNodes.id
    ]
  }).onDelete("restrict"),
  check("research_summary_inputs_xor_chk", sql`
    ((${table.inputKind} = 'chunk' and ${table.inputChunkId} is not null and ${table.childSummaryNodeId} is null)
    or (${table.inputKind} = 'summary' and ${table.inputChunkId} is null and ${table.childSummaryNodeId} is not null))
  `)
]);

export const researchSummaryEvidenceAnchors = mysqlTable("research_summary_evidence_anchors", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  corpusSourceId: int("corpus_source_id").notNull(),
  snapshotId: int("snapshot_id").notNull(),
  ingestionJobId: int("ingestion_job_id").notNull(),
  summaryNodeId: int("summary_node_id").notNull(),
  chunkId: int("chunk_id").notNull(),
  anchorKey: varchar("anchor_key", { length: 64 }).notNull(),
  ordinal: int("ordinal").notNull(),
  quoteStart: int("quote_start").notNull(),
  quoteEnd: int("quote_end").notNull(),
  quoteHash: varchar("quote_hash", { length: 64 }).notNull(),
  claimHint: varchar("claim_hint", { length: 500 }),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_summary_anchors_node_key_uidx").on(table.summaryNodeId, table.anchorKey),
  uniqueIndex("research_summary_anchors_node_ordinal_uidx").on(table.summaryNodeId, table.ordinal),
  index("research_summary_anchors_chunk_idx").on(table.projectId, table.chunkId),
  foreignKey({
    name: "research_summary_anchors_node_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.summaryNodeId],
    foreignColumns: [
      researchSummaryNodes.projectId,
      researchSummaryNodes.corpusSourceId,
      researchSummaryNodes.snapshotId,
      researchSummaryNodes.ingestionJobId,
      researchSummaryNodes.id
    ]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_summary_anchors_chunk_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.chunkId],
    foreignColumns: [
      researchSourceChunks.projectId,
      researchSourceChunks.corpusSourceId,
      researchSourceChunks.snapshotId,
      researchSourceChunks.ingestionJobId,
      researchSourceChunks.id
    ]
  }).onDelete("restrict"),
  check("research_summary_anchors_range_chk", sql`${table.quoteStart} >= 0 and ${table.quoteEnd} > ${table.quoteStart}`)
]);

export const researchContextPackets = mysqlTable("research_context_packets", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  planId: int("plan_id").notNull(),
  planVersionId: int("plan_version_id").notNull(),
  planContentHash: varchar("plan_content_hash", { length: 64 }).notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  corpusScope: json("corpus_scope").notNull(),
  queryText: text("query_text").notNull(),
  queryHash: varchar("query_hash", { length: 64 }).notNull(),
  policyVersion: varchar("policy_version", { length: 80 }).notNull(),
  tokenizerVersion: varchar("tokenizer_version", { length: 80 }).notNull(),
  maxTokens: int("max_tokens").notNull(),
  usedTokens: int("used_tokens").default(0).notNull(),
  candidateCount: int("candidate_count").default(0).notNull(),
  selectedCount: int("selected_count").default(0).notNull(),
  eligibleSourceCount: int("eligible_source_count").default(0).notNull(),
  selectedSourceCount: int("selected_source_count").default(0).notNull(),
  packetHash: varchar("packet_hash", { length: 64 }),
  status: mysqlEnum("status", ["building", "ready", "invalidated", "failed"]).default("building").notNull(),
  version: int("version").default(1).notNull(),
  errorCode: varchar("error_code", { length: 80 }),
  errorMessage: text("error_message"),
  invalidatedAt: datetime("invalidated_at"),
  invalidationReason: varchar("invalidation_reason", { length: 500 }),
  createdBy: int("created_by").notNull(),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_context_packets_public_id_uidx").on(table.publicId),
  uniqueIndex("research_context_packets_request_uidx").on(table.projectId, table.createdBy, table.requestKey),
  uniqueIndex("research_context_packets_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_context_packets_exact_hash_uidx").on(table.projectId, table.id, table.packetHash),
  index("research_context_packets_plan_status_idx").on(table.projectId, table.planVersionId, table.status, table.createdAt),
  index("research_context_packets_query_idx").on(table.projectId, table.queryHash, table.status),
  foreignKey({
    name: "research_context_packets_plan_version_fk",
    columns: [table.projectId, table.planId, table.planVersionId, table.planContentHash],
    foreignColumns: [
      researchPlanVersions.projectId,
      researchPlanVersions.planId,
      researchPlanVersions.id,
      researchPlanVersions.contentHash
    ]
  }).onDelete("restrict"),
  check("research_context_packets_budget_chk", sql`
    ${table.maxTokens} > 0 and ${table.usedTokens} >= 0 and ${table.usedTokens} <= ${table.maxTokens}
  `),
  check("research_context_packets_counts_chk", sql`
    ${table.candidateCount} >= 0 and ${table.selectedCount} >= 0
    and ${table.selectedCount} <= ${table.candidateCount}
    and ${table.eligibleSourceCount} >= 0 and ${table.selectedSourceCount} >= 0
    and ${table.selectedSourceCount} <= ${table.eligibleSourceCount}
  `),
  check("research_context_packets_ready_shape_chk", sql`
    (${table.status} <> 'ready' or (${table.packetHash} is not null and ${table.completedAt} is not null))
  `)
]);

export const researchContextPacketItems = mysqlTable("research_context_packet_items", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  packetId: int("packet_id").notNull(),
  corpusSourceId: int("corpus_source_id").notNull(),
  snapshotId: int("snapshot_id").notNull(),
  ingestionJobId: int("ingestion_job_id").notNull(),
  ordinal: int("ordinal").notNull(),
  itemKind: mysqlEnum("item_kind", ["chunk", "summary"]).notNull(),
  chunkId: int("chunk_id"),
  summaryNodeId: int("summary_node_id"),
  decision: mysqlEnum("decision", ["selected", "rejected"]).notNull(),
  reason: mysqlEnum("reason", [
    "selected_direct", "selected_ancestor", "rejected_duplicate", "rejected_budget",
    "rejected_source_cap", "rejected_low_score", "rejected_invalid"
  ]).notNull(),
  keywordScore: decimal("keyword_score", { precision: 14, scale: 10 }),
  vectorScore: decimal("vector_score", { precision: 14, scale: 10 }),
  rrfScore: decimal("rrf_score", { precision: 14, scale: 10 }),
  mmrScore: decimal("mmr_score", { precision: 14, scale: 10 }),
  estimatedTokens: int("estimated_tokens").notNull(),
  itemHash: varchar("item_hash", { length: 64 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_context_packet_items_order_uidx").on(table.packetId, table.ordinal),
  index("research_context_packet_items_chunk_idx").on(table.projectId, table.chunkId),
  index("research_context_packet_items_summary_idx").on(table.projectId, table.summaryNodeId),
  index("research_context_packet_items_decision_idx").on(table.packetId, table.decision, table.ordinal),
  foreignKey({
    name: "research_context_packet_items_packet_fk",
    columns: [table.projectId, table.packetId],
    foreignColumns: [researchContextPackets.projectId, researchContextPackets.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_context_packet_items_chunk_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.chunkId],
    foreignColumns: [
      researchSourceChunks.projectId,
      researchSourceChunks.corpusSourceId,
      researchSourceChunks.snapshotId,
      researchSourceChunks.ingestionJobId,
      researchSourceChunks.id
    ]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_context_packet_items_summary_fk",
    columns: [table.projectId, table.corpusSourceId, table.snapshotId, table.ingestionJobId, table.summaryNodeId],
    foreignColumns: [
      researchSummaryNodes.projectId,
      researchSummaryNodes.corpusSourceId,
      researchSummaryNodes.snapshotId,
      researchSummaryNodes.ingestionJobId,
      researchSummaryNodes.id
    ]
  }).onDelete("restrict"),
  check("research_context_packet_items_xor_chk", sql`
    ((${table.itemKind} = 'chunk' and ${table.chunkId} is not null and ${table.summaryNodeId} is null)
    or (${table.itemKind} = 'summary' and ${table.chunkId} is null and ${table.summaryNodeId} is not null))
  `),
  check("research_context_packet_items_reason_chk", sql`
    ((${table.decision} = 'selected' and ${table.reason} in ('selected_direct', 'selected_ancestor'))
    or (${table.decision} = 'rejected' and ${table.reason} like 'rejected_%'))
  `),
  check("research_context_packet_items_tokens_chk", sql`${table.estimatedTokens} >= 0`)
]);

// ================= 论文 Artifact 、不可变版本与主张证据（0015）=================
// manuscript 是稳定产物身份；revision 是不可变提交；section 是某次 revision 的完整章节快照。
// 主张必须绑定具体 revision/section，证据必须绑定 source_snapshot，禁止用可变当前文本代替追溯链。
export const researchManuscripts = mysqlTable("research_manuscripts", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  status: varchar("status", { length: 20 }).default("active").notNull(),
  currentRevisionId: int("current_revision_id"),
  version: int("version").default(1).notNull(),
  createdBy: int("created_by").notNull(),
  archivedAt: datetime("archived_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_manuscripts_project_id_uidx").on(table.projectId, table.id),
  index("research_manuscripts_project_status_idx").on(table.projectId, table.status),
  index("research_manuscripts_project_updated_idx").on(table.projectId, table.updatedAt),
  foreignKey({
    name: "research_manuscripts_project_fk",
    columns: [table.projectId],
    foreignColumns: [researchProjects.id]
  }).onDelete("restrict")
]);

export const manuscriptRevisions = mysqlTable("manuscript_revisions", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  parentRevisionId: int("parent_revision_id"),
  revisionNo: int("revision_no").notNull(),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 64 }).notNull(),
  changeSummary: varchar("change_summary", { length: 500 }),
  createdBy: int("created_by").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("manuscript_revisions_lineage_id_uidx").on(table.projectId, table.manuscriptId, table.id),
  uniqueIndex("manuscript_revisions_lineage_hash_uidx").on(
    table.projectId, table.manuscriptId, table.id, table.contentHash
  ),
  uniqueIndex("manuscript_revisions_manuscript_no_uidx").on(table.manuscriptId, table.revisionNo),
  index("manuscript_revisions_manuscript_hash_idx").on(table.manuscriptId, table.contentHash),
  uniqueIndex("manuscript_revisions_manuscript_idempotency_uidx").on(table.manuscriptId, table.idempotencyKey),
  index("manuscript_revisions_parent_idx").on(table.parentRevisionId),
  foreignKey({
    name: "manuscript_revisions_project_manuscript_fk",
    columns: [table.projectId, table.manuscriptId],
    foreignColumns: [researchManuscripts.projectId, researchManuscripts.id]
  }).onDelete("restrict")
]);

export const manuscriptSections = mysqlTable("manuscript_sections", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  revisionId: int("revision_id").notNull(),
  sectionKey: varchar("section_key", { length: 64 }).notNull(),
  heading: varchar("heading", { length: 255 }).notNull(),
  level: int("level").default(1).notNull(),
  sortOrder: int("sort_order").default(0).notNull(),
  content: mediumtext("content").notNull(),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("manuscript_sections_lineage_id_uidx").on(table.projectId, table.manuscriptId, table.revisionId, table.id),
  uniqueIndex("manuscript_sections_revision_key_uidx").on(table.revisionId, table.sectionKey),
  index("manuscript_sections_manuscript_revision_idx").on(table.manuscriptId, table.revisionId),
  foreignKey({
    name: "manuscript_sections_revision_fk",
    columns: [table.projectId, table.manuscriptId, table.revisionId],
    foreignColumns: [manuscriptRevisions.projectId, manuscriptRevisions.manuscriptId, manuscriptRevisions.id]
  }).onDelete("restrict")
]);

export const researchClaims = mysqlTable("research_claims", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  revisionId: int("revision_id").notNull(),
  sectionId: int("section_id").notNull(),
  claimText: text("claim_text").notNull(),
  claimHash: varchar("claim_hash", { length: 64 }).notNull(),
  status: varchar("status", { length: 20 }).default("unsupported").notNull(),
  createdBy: int("created_by").notNull(),
  archivedAt: datetime("archived_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_claims_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_claims_revision_hash_uidx").on(table.revisionId, table.claimHash),
  index("research_claims_manuscript_status_idx").on(table.manuscriptId, table.status),
  index("research_claims_section_idx").on(table.sectionId),
  foreignKey({
    name: "research_claims_section_lineage_fk",
    columns: [table.projectId, table.manuscriptId, table.revisionId, table.sectionId],
    foreignColumns: [manuscriptSections.projectId, manuscriptSections.manuscriptId, manuscriptSections.revisionId, manuscriptSections.id]
  }).onDelete("restrict")
]);

// evidence_region 是从不可变全文 snapshot 派生出的精确证据区域。它保存当时的
// 定位和内容 hash，但只把 chunk 的 public_id 当作可撤销来源身份：来源撤销会删除
// chunk 正文，却不会级联删除已建立的学术台账。打开原文时服务端必须重新校验
// corpus source、ingestion job、chunk status 和 content hash，不能直接回显这里的摘录。
export const evidenceRegions = mysqlTable("evidence_regions", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  sourceSnapshotId: int("source_snapshot_id").notNull(),
  corpusSourceId: int("corpus_source_id").notNull(),
  parserVersionId: int("parser_version_id").notNull(),
  originChunkPublicId: varchar("origin_chunk_public_id", { length: 36 }).notNull(),
  chunkKey: varchar("chunk_key", { length: 64 }).notNull(),
  regionKey: varchar("region_key", { length: 64 }).notNull(),
  locatorKind: varchar("locator_kind", { length: 24 }).default("text_chunk").notNull(),
  chunkOrdinal: int("chunk_ordinal").notNull(),
  pageStart: int("page_start"),
  pageEnd: int("page_end"),
  startOffset: int("start_offset"),
  endOffset: int("end_offset"),
  sectionPath: json("section_path"),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  locatorHash: varchar("locator_hash", { length: 64 }).notNull(),
  originProjectId: int("origin_project_id"),
  originCorpusSourceId: int("origin_corpus_source_id"),
  originSnapshotId: int("origin_snapshot_id"),
  originIngestionJobId: int("origin_ingestion_job_id"),
  originChunkId: int("origin_chunk_id"),
  createdBy: int("created_by").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("evidence_regions_public_id_uidx").on(table.publicId),
  uniqueIndex("evidence_regions_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("evidence_regions_project_key_uidx").on(table.projectId, table.regionKey),
  index("evidence_regions_snapshot_idx").on(table.sourceSnapshotId),
  index("evidence_regions_origin_chunk_idx").on(table.originChunkPublicId),
  foreignKey({
    name: "evidence_regions_project_snapshot_fk",
    columns: [table.projectId, table.sourceSnapshotId],
    foreignColumns: [sourceSnapshots.projectId, sourceSnapshots.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "evidence_regions_project_corpus_source_fk",
    columns: [table.projectId, table.corpusSourceId],
    foreignColumns: [researchCorpusSources.projectId, researchCorpusSources.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "evidence_regions_project_parser_fk",
    columns: [table.projectId, table.parserVersionId],
    foreignColumns: [researchParserVersions.projectId, researchParserVersions.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "evidence_regions_live_chunk_fk",
    columns: [
      table.originProjectId,
      table.originCorpusSourceId,
      table.originSnapshotId,
      table.originIngestionJobId,
      table.originChunkId
    ],
    foreignColumns: [
      researchSourceChunks.projectId,
      researchSourceChunks.corpusSourceId,
      researchSourceChunks.snapshotId,
      researchSourceChunks.ingestionJobId,
      researchSourceChunks.id
    ]
  }).onDelete("set null")
]);

export const claimEvidence = mysqlTable("claim_evidence", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  claimId: int("claim_id").notNull(),
  sourceSnapshotId: int("source_snapshot_id").notNull(),
  evidenceRegionId: int("evidence_region_id"),
  evidenceKey: varchar("evidence_key", { length: 64 }).notNull(),
  evidenceKind: varchar("evidence_kind", { length: 24 }).notNull(),
  supportType: varchar("support_type", { length: 20 }).notNull(),
  locator: varchar("locator", { length: 500 }).notNull(),
  excerpt: text("excerpt"),
  createdBy: int("created_by").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("claim_evidence_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("claim_evidence_claim_key_uidx").on(table.claimId, table.evidenceKey),
  index("claim_evidence_snapshot_idx").on(table.sourceSnapshotId),
  index("claim_evidence_region_idx").on(table.evidenceRegionId),
  foreignKey({
    name: "claim_evidence_project_claim_fk",
    columns: [table.projectId, table.claimId],
    foreignColumns: [researchClaims.projectId, researchClaims.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "claim_evidence_project_snapshot_fk",
    columns: [table.projectId, table.sourceSnapshotId],
    foreignColumns: [sourceSnapshots.projectId, sourceSnapshots.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "claim_evidence_project_region_fk",
    columns: [table.projectId, table.evidenceRegionId],
    foreignColumns: [evidenceRegions.projectId, evidenceRegions.id]
  }).onDelete("restrict"),
  check("claim_evidence_kind_region_chk", sql`
    ((${table.evidenceKind} = 'fulltext' and ${table.evidenceRegionId} is not null)
    or (${table.evidenceKind} <> 'fulltext' and ${table.evidenceRegionId} is null))
  `)
]);

// ================= 文稿提案、人工决策与科研 Agent 版本绑定（0016）=================
// proposal 是可拒绝的候选版本，不是已确认正文。只有 owner/editor 明确接受后，
// 才会从 proposal section 快照创建新的 immutable manuscript revision。
export const manuscriptProposals = mysqlTable("manuscript_proposals", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  baseRevisionId: int("base_revision_id").notNull(),
  sourceRevisionId: int("source_revision_id"),
  agentRunId: int("agent_run_id"),
  proposalKind: varchar("proposal_kind", { length: 20 }).default("manual").notNull(),
  status: varchar("status", { length: 20 }).default("pending").notNull(),
  version: int("version").default(1).notNull(),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  decisionKey: varchar("decision_key", { length: 64 }),
  title: varchar("title", { length: 255 }).notNull(),
  summary: varchar("summary", { length: 500 }),
  reviewNote: varchar("review_note", { length: 500 }),
  acceptedRevisionId: int("accepted_revision_id"),
  createdBy: int("created_by").notNull(),
  reviewedBy: int("reviewed_by"),
  resolvedAt: datetime("resolved_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("manuscript_proposals_lineage_id_uidx").on(table.projectId, table.manuscriptId, table.id),
  uniqueIndex("manuscript_proposals_request_uidx").on(table.manuscriptId, table.requestKey),
  uniqueIndex("manuscript_proposals_decision_uidx").on(table.manuscriptId, table.decisionKey),
  index("manuscript_proposals_status_time_idx").on(table.manuscriptId, table.status, table.createdAt),
  uniqueIndex("manuscript_proposals_agent_run_uidx").on(table.agentRunId),
  foreignKey({
    name: "manuscript_proposals_base_revision_fk",
    columns: [table.projectId, table.manuscriptId, table.baseRevisionId],
    foreignColumns: [manuscriptRevisions.projectId, manuscriptRevisions.manuscriptId, manuscriptRevisions.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "manuscript_proposals_source_revision_fk",
    columns: [table.projectId, table.manuscriptId, table.sourceRevisionId],
    foreignColumns: [manuscriptRevisions.projectId, manuscriptRevisions.manuscriptId, manuscriptRevisions.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "manuscript_proposals_agent_run_fk",
    columns: [table.agentRunId],
    foreignColumns: [agentRuns.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "manuscript_proposals_accepted_revision_fk",
    columns: [table.projectId, table.manuscriptId, table.acceptedRevisionId],
    foreignColumns: [manuscriptRevisions.projectId, manuscriptRevisions.manuscriptId, manuscriptRevisions.id]
  }).onDelete("restrict"),
  check("manuscript_proposals_kind_ck", sql`
    ${table.proposalKind} in ('manual', 'agent', 'restore', 'word_import')
  `)
]);

export const manuscriptProposalSections = mysqlTable("manuscript_proposal_sections", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  proposalId: int("proposal_id").notNull(),
  sectionKey: varchar("section_key", { length: 64 }).notNull(),
  heading: varchar("heading", { length: 255 }).notNull(),
  level: int("level").default(1).notNull(),
  sortOrder: int("sort_order").default(0).notNull(),
  content: mediumtext("content").notNull(),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("manuscript_proposal_sections_key_uidx").on(table.proposalId, table.sectionKey),
  index("manuscript_proposal_sections_order_idx").on(table.proposalId, table.sortOrder),
  foreignKey({
    name: "manuscript_proposal_sections_proposal_fk",
    columns: [table.projectId, table.manuscriptId, table.proposalId],
    foreignColumns: [manuscriptProposals.projectId, manuscriptProposals.manuscriptId, manuscriptProposals.id]
  }).onDelete("restrict")
]);

// ================= Word Artifact、导入/导出作业与不可变版本（0026）=================
// 导出只读取 immutable manuscript revision；导入只产生待人工接受的 proposal，绝不
// 直接移动 manuscript.currentRevisionId。对象键和 gate 结果只能由服务端 worker 写入。
export const researchWordArtifacts = mysqlTable("research_word_artifacts", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  status: mysqlEnum("status", ["active", "archived"]).default("active").notNull(),
  version: int("version").default(1).notNull(),
  createdBy: int("created_by").notNull(),
  archivedAt: datetime("archived_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_word_artifacts_public_id_uidx").on(table.publicId),
  uniqueIndex("research_word_artifacts_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_word_artifacts_manuscript_uidx").on(table.projectId, table.manuscriptId),
  foreignKey({
    name: "research_word_artifacts_manuscript_fk",
    columns: [table.projectId, table.manuscriptId],
    foreignColumns: [researchManuscripts.projectId, researchManuscripts.id]
  }).onDelete("restrict")
]);

export const researchWordJobs = mysqlTable("research_word_jobs", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  revisionId: int("revision_id").notNull(),
  revisionContentHash: varchar("revision_content_hash", { length: 64 }).notNull(),
  artifactId: int("artifact_id").notNull(),
  direction: mysqlEnum("direction", ["export", "import"]).notNull(),
  sourceKind: mysqlEnum("source_kind", ["manuscript_revision", "uploaded_docx"]).notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  inputHash: varchar("input_hash", { length: 64 }).notNull(),
  status: mysqlEnum("status", [
    "queued", "running", "packaging", "reopening", "rendering", "completed", "failed", "cancelled"
  ]).default("queued").notNull(),
  phase: mysqlEnum("phase", ["prepare", "package", "reopen", "render", "persist", "proposal"]).default("prepare").notNull(),
  version: int("version").default(1).notNull(),
  attempt: int("attempt").default(0).notNull(),
  maxAttempts: int("max_attempts").default(2).notNull(),
  leaseOwner: varchar("lease_owner", { length: 191 }),
  leaseExpiresAt: datetime("lease_expires_at"),
  heartbeatAt: datetime("heartbeat_at"),
  nextAttemptAt: datetime("next_attempt_at"),
  generatorVersion: varchar("generator_version", { length: 80 }).notNull(),
  presetVersion: varchar("preset_version", { length: 80 }).notNull(),
  schemaVersion: varchar("schema_version", { length: 80 }).notNull(),
  equationPolicy: varchar("equation_policy", { length: 80 }).notNull(),
  toolchainVersion: varchar("toolchain_version", { length: 191 }).notNull(),
  inputStorageProvider: varchar("input_storage_provider", { length: 32 }),
  inputStorageBucket: varchar("input_storage_bucket", { length: 191 }),
  inputStorageKey: varchar("input_storage_key", { length: 768 }),
  inputObjectSha256: varchar("input_object_sha256", { length: 64 }),
  inputByteSize: bigint("input_byte_size", { mode: "number", unsigned: true }),
  inputMimeType: varchar("input_mime_type", { length: 191 }),
  inputFilename: varchar("input_filename", { length: 255 }),
  outputProposalId: int("output_proposal_id"),
  packageGateStatus: mysqlEnum("package_gate_status", ["passed", "failed"]),
  packageGateResultHash: varchar("package_gate_result_hash", { length: 64 }),
  reopenGateStatus: mysqlEnum("reopen_gate_status", ["passed", "failed"]),
  reopenGateResultHash: varchar("reopen_gate_result_hash", { length: 64 }),
  renderGateStatus: mysqlEnum("render_gate_status", ["passed", "failed"]),
  renderGateResultHash: varchar("render_gate_result_hash", { length: 64 }),
  errorCode: varchar("error_code", { length: 80 }),
  errorMessage: varchar("error_message", { length: 500 }),
  createdBy: int("created_by").notNull(),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_word_jobs_public_id_uidx").on(table.publicId),
  uniqueIndex("research_word_jobs_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_word_jobs_artifact_id_uidx").on(table.projectId, table.manuscriptId, table.artifactId, table.id),
  uniqueIndex("research_word_jobs_request_uidx").on(
    table.projectId, table.manuscriptId, table.createdBy, table.requestKey
  ),
  index("research_word_jobs_claim_idx").on(table.status, table.nextAttemptAt, table.createdAt),
  index("research_word_jobs_revision_idx").on(table.projectId, table.manuscriptId, table.revisionId),
  foreignKey({
    name: "research_word_jobs_revision_fk",
    columns: [table.projectId, table.manuscriptId, table.revisionId, table.revisionContentHash],
    foreignColumns: [
      manuscriptRevisions.projectId, manuscriptRevisions.manuscriptId,
      manuscriptRevisions.id, manuscriptRevisions.contentHash
    ]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_word_jobs_artifact_fk",
    columns: [table.projectId, table.manuscriptId, table.artifactId],
    foreignColumns: [researchWordArtifacts.projectId, researchWordArtifacts.manuscriptId, researchWordArtifacts.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_word_jobs_output_proposal_fk",
    columns: [table.projectId, table.manuscriptId, table.outputProposalId],
    foreignColumns: [manuscriptProposals.projectId, manuscriptProposals.manuscriptId, manuscriptProposals.id]
  }).onDelete("restrict"),
  check("research_word_jobs_attempt_chk", sql`
    ${table.attempt} >= 0 and ${table.maxAttempts} between 1 and 5 and ${table.attempt} <= ${table.maxAttempts}
  `),
  check("research_word_jobs_direction_chk", sql`
    ((${table.direction} = 'export' and ${table.sourceKind} = 'manuscript_revision'
      and ${table.inputStorageProvider} is null and ${table.inputStorageBucket} is null
      and ${table.inputStorageKey} is null and ${table.inputObjectSha256} is null
      and ${table.inputByteSize} is null and ${table.inputMimeType} is null and ${table.inputFilename} is null)
    or (${table.direction} = 'import' and ${table.sourceKind} = 'uploaded_docx'
      and ${table.inputStorageProvider} is not null and ${table.inputStorageBucket} is not null
      and ${table.inputStorageKey} is not null and ${table.inputObjectSha256} is not null
      and ${table.inputByteSize} is not null and ${table.inputMimeType} = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      and ${table.inputFilename} is not null))
  `),
  check("research_word_jobs_proposal_direction_chk", sql`
    (${table.outputProposalId} is null or ${table.direction} = 'import')
  `),
  check("research_word_jobs_completed_gate_chk", sql`
    (${table.status} <> 'completed' or (
      ${table.packageGateStatus} = 'passed' and ${table.packageGateResultHash} is not null
      and ${table.reopenGateStatus} = 'passed' and ${table.reopenGateResultHash} is not null
      and ${table.renderGateStatus} = 'passed' and ${table.renderGateResultHash} is not null
    ))
  `)
]);

export const researchWordArtifactVersions = mysqlTable("research_word_artifact_versions", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  revisionId: int("revision_id").notNull(),
  revisionContentHash: varchar("revision_content_hash", { length: 64 }).notNull(),
  artifactId: int("artifact_id").notNull(),
  exportJobId: int("export_job_id").notNull(),
  versionNo: int("version_no").notNull(),
  objectSha256: varchar("object_sha256", { length: 64 }).notNull(),
  byteSize: bigint("byte_size", { mode: "number", unsigned: true }).notNull(),
  mimeType: varchar("mime_type", { length: 191 }).notNull(),
  storageProvider: varchar("storage_provider", { length: 32 }).notNull(),
  storageBucket: varchar("storage_bucket", { length: 191 }).notNull(),
  storageKey: varchar("storage_key", { length: 768 }).notNull(),
  objectVersion: varchar("object_version", { length: 191 }),
  etag: varchar("etag", { length: 191 }),
  filename: varchar("filename", { length: 255 }).notNull(),
  generatorVersion: varchar("generator_version", { length: 80 }).notNull(),
  presetVersion: varchar("preset_version", { length: 80 }).notNull(),
  schemaVersion: varchar("schema_version", { length: 80 }).notNull(),
  equationPolicy: varchar("equation_policy", { length: 80 }).notNull(),
  toolchainVersion: varchar("toolchain_version", { length: 191 }).notNull(),
  packageGateStatus: mysqlEnum("package_gate_status", ["passed", "failed"]).notNull(),
  packageGateResultHash: varchar("package_gate_result_hash", { length: 64 }).notNull(),
  reopenGateStatus: mysqlEnum("reopen_gate_status", ["passed", "failed"]).notNull(),
  reopenGateResultHash: varchar("reopen_gate_result_hash", { length: 64 }).notNull(),
  renderGateStatus: mysqlEnum("render_gate_status", ["passed", "failed"]).notNull(),
  renderGateResultHash: varchar("render_gate_result_hash", { length: 64 }).notNull(),
  pageCount: int("page_count"),
  warningCount: int("warning_count").default(0).notNull(),
  status: mysqlEnum("status", ["ready", "invalidated"]).default("ready").notNull(),
  createdBy: int("created_by").notNull(),
  invalidatedAt: datetime("invalidated_at"),
  invalidationReason: varchar("invalidation_reason", { length: 500 }),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_word_versions_public_id_uidx").on(table.publicId),
  uniqueIndex("research_word_versions_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_word_versions_artifact_no_uidx").on(table.artifactId, table.versionNo),
  uniqueIndex("research_word_versions_job_uidx").on(table.exportJobId),
  index("research_word_versions_revision_idx").on(table.projectId, table.manuscriptId, table.revisionId),
  foreignKey({
    name: "research_word_versions_revision_fk",
    columns: [table.projectId, table.manuscriptId, table.revisionId, table.revisionContentHash],
    foreignColumns: [
      manuscriptRevisions.projectId, manuscriptRevisions.manuscriptId,
      manuscriptRevisions.id, manuscriptRevisions.contentHash
    ]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_word_versions_artifact_fk",
    columns: [table.projectId, table.manuscriptId, table.artifactId],
    foreignColumns: [researchWordArtifacts.projectId, researchWordArtifacts.manuscriptId, researchWordArtifacts.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_word_versions_job_fk",
    columns: [table.projectId, table.manuscriptId, table.artifactId, table.exportJobId],
    foreignColumns: [
      researchWordJobs.projectId, researchWordJobs.manuscriptId,
      researchWordJobs.artifactId, researchWordJobs.id
    ]
  }).onDelete("restrict"),
  check("research_word_versions_object_chk", sql`
    ${table.mimeType} = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    and ${table.byteSize} > 0 and ${table.byteSize} <= 536870912
    and ${table.objectSha256} regexp '^[0-9a-f]{64}$'
  `),
  check("research_word_versions_gate_chk", sql`
    ${table.status} <> 'ready' or (
      ${table.packageGateStatus} = 'passed' and ${table.reopenGateStatus} = 'passed' and ${table.renderGateStatus} = 'passed'
    )
  `),
  check("research_word_versions_metrics_chk", sql`
    (${table.pageCount} is null or ${table.pageCount} > 0) and ${table.warningCount} >= 0
  `)
]);

// Agent 运行只读取冻结的 input revision/source snapshots；outputProposalId 只能指向待审提案，
// 从结构上禁止 Agent 直接把 currentRevision 指针改到自己生成的内容。
export const agentRunResearchBindings = mysqlTable("agent_run_research_bindings", {
  runId: int("run_id").primaryKey(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  inputRevisionId: int("input_revision_id").notNull(),
  outputProposalId: int("output_proposal_id"),
  planId: int("plan_id"),
  planVersionId: int("plan_version_id"),
  planContentHash: varchar("plan_content_hash", { length: 64 }),
  contextPacketId: int("context_packet_id"),
  contextPacketHash: varchar("context_packet_hash", { length: 64 }),
  // Replan uses a binding-local CAS instead of mutating the frozen run identity in place.
  // constraintBytes is cumulative UTF-8 input, not a character count, and is a hard abuse budget.
  version: int("version").notNull().default(1),
  replanCount: int("replan_count").notNull().default(0),
  constraintBytes: int("constraint_bytes").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("agent_run_research_bindings_run_project_uidx").on(table.runId, table.projectId),
  index("agent_run_research_bindings_project_manuscript_idx").on(table.projectId, table.manuscriptId),
  foreignKey({
    name: "agent_run_research_bindings_run_fk",
    columns: [table.runId],
    foreignColumns: [agentRuns.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_research_bindings_input_revision_fk",
    columns: [table.projectId, table.manuscriptId, table.inputRevisionId],
    foreignColumns: [manuscriptRevisions.projectId, manuscriptRevisions.manuscriptId, manuscriptRevisions.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_research_bindings_output_proposal_fk",
    columns: [table.projectId, table.manuscriptId, table.outputProposalId],
    foreignColumns: [manuscriptProposals.projectId, manuscriptProposals.manuscriptId, manuscriptProposals.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_research_bindings_plan_lineage_fk",
    columns: [table.projectId, table.manuscriptId, table.inputRevisionId, table.planId],
    foreignColumns: [researchPlans.projectId, researchPlans.manuscriptId, researchPlans.inputRevisionId, researchPlans.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_research_bindings_exact_plan_version_fk",
    columns: [table.projectId, table.planId, table.planVersionId, table.planContentHash],
    foreignColumns: [researchPlanVersions.projectId, researchPlanVersions.planId, researchPlanVersions.id, researchPlanVersions.contentHash]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_research_bindings_context_packet_fk",
    columns: [table.projectId, table.contextPacketId, table.contextPacketHash],
    foreignColumns: [researchContextPackets.projectId, researchContextPackets.id, researchContextPackets.packetHash]
  }).onDelete("restrict"),
  check("agent_run_research_bindings_context_all_or_none_chk", sql`
    ((${table.contextPacketId} is null and ${table.contextPacketHash} is null)
    or (${table.contextPacketId} is not null and ${table.contextPacketHash} is not null))
  `),
  check("agent_run_research_bindings_replan_budget_chk", sql`
    ${table.version} > 0 and ${table.replanCount} >= 0 and ${table.constraintBytes} >= 0
    and ${table.constraintBytes} <= 65535
  `)
]);

export const agentRunResearchSources = mysqlTable("agent_run_research_sources", {
  runId: int("run_id").notNull(),
  projectId: int("project_id").notNull(),
  sourceSnapshotId: int("source_snapshot_id").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  primaryKey({ name: "agent_run_research_sources_pk", columns: [table.runId, table.sourceSnapshotId] }),
  foreignKey({
    name: "agent_run_research_sources_binding_fk",
    columns: [table.runId, table.projectId],
    foreignColumns: [agentRunResearchBindings.runId, agentRunResearchBindings.projectId]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_research_sources_snapshot_fk",
    columns: [table.projectId, table.sourceSnapshotId],
    foreignColumns: [sourceSnapshots.projectId, sourceSnapshots.id]
  }).onDelete("restrict")
]);

// ================= 不可变研究计划与 DAG 执行控制面（0019）=================
// plan 保存稳定身份与当前 head；每次修改只能 INSERT 新 version，运行时绑定精确版本和 hash。
// node run/command 是后续 pause/retry/replan 的持久控制面，绝不保存模型隐藏思维链。
export const researchPlans = mysqlTable("research_plans", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  inputRevisionId: int("input_revision_id").notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  objective: text("objective").notNull(),
  constraints: json("constraints").notNull(),
  requestedDeliverable: json("requested_deliverable").notNull(),
  status: mysqlEnum("status", ["active", "archived"]).notNull().default("active"),
  currentVersionId: int("current_version_id"),
  version: int("version").notNull().default(1),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  createdBy: int("created_by").notNull(),
  archivedAt: datetime("archived_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_plans_public_id_uidx").on(table.publicId),
  uniqueIndex("research_plans_creator_request_uidx").on(table.createdBy, table.requestKey),
  uniqueIndex("research_plans_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_plans_lineage_id_uidx").on(table.projectId, table.manuscriptId, table.inputRevisionId, table.id),
  index("research_plans_project_status_time_idx").on(table.projectId, table.status, table.updatedAt),
  foreignKey({
    name: "research_plans_input_revision_fk",
    columns: [table.projectId, table.manuscriptId, table.inputRevisionId],
    foreignColumns: [manuscriptRevisions.projectId, manuscriptRevisions.manuscriptId, manuscriptRevisions.id]
  }).onDelete("restrict")
]);

export const researchPlanVersions = mysqlTable("research_plan_versions", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  planId: int("plan_id").notNull(),
  versionNo: int("version_no").notNull(),
  parentVersionId: int("parent_version_id"),
  status: mysqlEnum("status", ["draft", "approved", "rejected", "superseded", "revoked"]).notNull().default("draft"),
  schemaVersion: int("schema_version").notNull().default(1),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  planJson: json("plan_json").notNull(),
  topologicalOrder: json("topological_order").notNull(),
  modelAlias: varchar("model_alias", { length: 80 }).notNull(),
  modelMode: mysqlEnum("model_mode", ["user", "json", "thinking_json"]).notNull().default("user"),
  promptVersion: varchar("prompt_version", { length: 80 }).notNull(),
  schemaContractVersion: varchar("schema_contract_version", { length: 80 }).notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  changeSummary: varchar("change_summary", { length: 500 }),
  createdBy: int("created_by").notNull(),
  decisionKey: varchar("decision_key", { length: 64 }),
  decisionHash: varchar("decision_hash", { length: 64 }),
  decidedBy: int("decided_by"),
  decidedAt: datetime("decided_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_plan_versions_public_id_uidx").on(table.publicId),
  uniqueIndex("research_plan_versions_plan_no_uidx").on(table.planId, table.versionNo),
  uniqueIndex("research_plan_versions_plan_request_uidx").on(table.planId, table.requestKey),
  uniqueIndex("research_plan_versions_plan_decision_uidx").on(table.planId, table.decisionKey),
  uniqueIndex("research_plan_versions_project_plan_id_uidx").on(table.projectId, table.planId, table.id),
  uniqueIndex("research_plan_versions_exact_hash_uidx").on(table.projectId, table.planId, table.id, table.contentHash),
  index("research_plan_versions_plan_status_no_idx").on(table.planId, table.status, table.versionNo),
  index("research_plan_versions_plan_hash_idx").on(table.planId, table.contentHash),
  foreignKey({
    name: "research_plan_versions_plan_fk",
    columns: [table.projectId, table.planId],
    foreignColumns: [researchPlans.projectId, researchPlans.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_plan_versions_parent_fk",
    columns: [table.projectId, table.planId, table.parentVersionId],
    foreignColumns: [table.projectId, table.planId, table.id]
  }).onDelete("restrict")
]);

export const researchPlanNodeRuns = mysqlTable("research_plan_node_runs", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  runId: int("run_id").notNull(),
  planId: int("plan_id").notNull(),
  planVersionId: int("plan_version_id").notNull(),
  nodeKey: varchar("node_key", { length: 64 }).notNull(),
  ordinal: int("ordinal").notNull(),
  kind: mysqlEnum("kind", ["clarify", "retrieve", "analyze", "outline", "draft", "review", "export"]).notNull(),
  status: mysqlEnum("status", ["pending", "ready", "running", "waiting_for_user", "succeeded", "failed", "cancelled", "superseded"]).notNull().default("pending"),
  version: int("version").notNull().default(1),
  attempt: int("attempt").notNull().default(0),
  maxAttempts: int("max_attempts").notNull().default(3),
  dependencyKeys: json("dependency_keys").notNull(),
  nodeSpecHash: varchar("node_spec_hash", { length: 64 }).notNull(),
  // Stable plan/DAG basis. Unlike executionInputHash it excludes runtime dependency outputs,
  // so an approved replan may prove that a completed node is safe to reuse.
  // Legacy rows intentionally stay null after 0028 and therefore can never be reused by replan.
  executionBasisHash: varchar("execution_basis_hash", { length: 64 }),
  executionInputHash: varchar("execution_input_hash", { length: 64 }),
  checkpointVersion: int("checkpoint_version").notNull().default(0),
  checkpoint: json("checkpoint"),
  modelAlias: varchar("model_alias", { length: 80 }),
  modelMode: mysqlEnum("model_mode", ["fast", "thinking", "json"]),
  promptVersion: varchar("prompt_version", { length: 80 }),
  schemaContractVersion: varchar("schema_contract_version", { length: 80 }),
  toolContractVersion: varchar("tool_contract_version", { length: 80 }),
  maxTokens: int("max_tokens").notNull(),
  usedInputTokens: int("used_input_tokens").notNull().default(0),
  usedOutputTokens: int("used_output_tokens").notNull().default(0),
  usedReasoningTokens: int("used_reasoning_tokens").notNull().default(0),
  maxCostMicros: bigint("max_cost_micros", { mode: "number", unsigned: true }).notNull().default(0),
  usedCostMicros: bigint("used_cost_micros", { mode: "number", unsigned: true }).notNull().default(0),
  maxWallTimeMs: int("max_wall_time_ms").notNull(),
  activeWallTimeMs: int("active_wall_time_ms").notNull().default(0),
  maxToolCalls: int("max_tool_calls").notNull(),
  usedToolCalls: int("used_tool_calls").notNull().default(0),
  waitingReason: varchar("waiting_reason", { length: 80 }),
  waitingPayload: json("waiting_payload"),
  retryable: boolean("retryable").notNull().default(false),
  nextAttemptAt: datetime("next_attempt_at"),
  errorCategory: varchar("error_category", { length: 48 }),
  errorSummary: varchar("error_summary", { length: 500 }),
  outputKind: varchar("output_kind", { length: 32 }),
  outputContent: mediumtext("output_content"),
  outputHash: varchar("output_hash", { length: 64 }),
  outputArtifactType: varchar("output_artifact_type", { length: 32 }),
  outputArtifactId: int("output_artifact_id"),
  reusedFromNodeRunId: int("reused_from_node_run_id"),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_plan_node_runs_public_id_uidx").on(table.publicId),
  uniqueIndex("research_plan_node_runs_identity_uidx").on(table.runId, table.planVersionId, table.nodeKey),
  uniqueIndex("research_plan_node_runs_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_plan_node_runs_project_run_id_uidx").on(table.projectId, table.runId, table.id),
  index("research_plan_node_runs_run_status_order_idx").on(table.runId, table.status, table.ordinal),
  index("research_plan_node_runs_claim_idx").on(table.status, table.nextAttemptAt, table.updatedAt),
  index("research_plan_node_runs_plan_version_idx").on(table.planVersionId, table.ordinal),
  foreignKey({
    name: "research_plan_node_runs_run_fk",
    columns: [table.runId],
    foreignColumns: [agentRuns.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_plan_node_runs_binding_fk",
    columns: [table.runId, table.projectId],
    foreignColumns: [agentRunResearchBindings.runId, agentRunResearchBindings.projectId]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_plan_node_runs_plan_version_fk",
    columns: [table.projectId, table.planId, table.planVersionId],
    foreignColumns: [researchPlanVersions.projectId, researchPlanVersions.planId, researchPlanVersions.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_plan_node_runs_reused_from_fk",
    columns: [table.projectId, table.runId, table.reusedFromNodeRunId],
    foreignColumns: [table.projectId, table.runId, table.id]
  }).onDelete("restrict")
]);

// ================= 运行中约束修订、影响分析与选择性重算（0028）=================
// propose 只产生 candidate draft version 与不可变影响快照；approve 才原子切换
// plan head / run binding。任何旧 node output 都保留在旧 plan version，不原地改写。
export const agentRunReplans = mysqlTable("agent_run_replans", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  runId: int("run_id").notNull(),
  planId: int("plan_id").notNull(),
  basePlanVersionId: int("base_plan_version_id").notNull(),
  basePlanContentHash: varchar("base_plan_content_hash", { length: 64 }).notNull(),
  candidatePlanVersionId: int("candidate_plan_version_id").notNull(),
  candidatePlanContentHash: varchar("candidate_plan_content_hash", { length: 64 }).notNull(),
  scope: mysqlEnum("scope", ["node", "plan"]).notNull().default("node"),
  targetNodeKey: varchar("target_node_key", { length: 64 }),
  operation: mysqlEnum("operation", ["append", "replace"]).notNull().default("append"),
  replacesReplanId: int("replaces_replan_id"),
  replacesConstraintHash: varchar("replaces_constraint_hash", { length: 64 }),
  constraintText: text("constraint_text").notNull(),
  constraintHash: varchar("constraint_hash", { length: 64 }).notNull(),
  constraintBytes: int("constraint_bytes").notNull(),
  impactHash: varchar("impact_hash", { length: 64 }).notNull(),
  baseRunVersion: int("base_run_version").notNull(),
  baseBindingVersion: int("base_binding_version").notNull(),
  status: mysqlEnum("status", ["proposed", "approved", "rejected"]).notNull().default("proposed"),
  version: int("version").notNull().default(1),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  createdBy: int("created_by").notNull(),
  decisionKey: varchar("decision_key", { length: 64 }),
  decisionHash: varchar("decision_hash", { length: 64 }),
  decidedBy: int("decided_by"),
  decisionReason: varchar("decision_reason", { length: 500 }),
  decidedAt: datetime("decided_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("agent_run_replans_public_id_uidx").on(table.publicId),
  uniqueIndex("agent_run_replans_run_request_uidx").on(table.runId, table.requestKey),
  uniqueIndex("agent_run_replans_project_run_id_uidx").on(table.projectId, table.runId, table.id),
  uniqueIndex("agent_run_replans_project_run_id_hash_uidx").on(table.projectId, table.runId, table.id, table.constraintHash),
  uniqueIndex("agent_run_replans_candidate_version_uidx").on(table.candidatePlanVersionId),
  index("agent_run_replans_run_status_time_idx").on(table.runId, table.status, table.createdAt),
  foreignKey({
    name: "agent_run_replans_replaces_fk",
    columns: [table.projectId, table.runId, table.replacesReplanId, table.replacesConstraintHash],
    foreignColumns: [table.projectId, table.runId, table.id, table.constraintHash]
  }).onDelete("restrict").onUpdate("restrict"),
  foreignKey({
    name: "agent_run_replans_binding_fk",
    columns: [table.runId, table.projectId],
    foreignColumns: [agentRunResearchBindings.runId, agentRunResearchBindings.projectId]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_replans_base_version_fk",
    columns: [table.projectId, table.planId, table.basePlanVersionId, table.basePlanContentHash],
    foreignColumns: [
      researchPlanVersions.projectId, researchPlanVersions.planId,
      researchPlanVersions.id, researchPlanVersions.contentHash
    ]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_replans_candidate_version_fk",
    columns: [table.projectId, table.planId, table.candidatePlanVersionId, table.candidatePlanContentHash],
    foreignColumns: [
      researchPlanVersions.projectId, researchPlanVersions.planId,
      researchPlanVersions.id, researchPlanVersions.contentHash
    ]
  }).onDelete("restrict"),
  check("agent_run_replans_scope_target_chk", sql`
    (${table.scope} = 'node' and ${table.targetNodeKey} is not null)
    or (${table.scope} = 'plan' and ${table.targetNodeKey} is null)
  `),
  check("agent_run_replans_operation_chk", sql`
    (${table.operation} = 'append' and ${table.replacesReplanId} is null and ${table.replacesConstraintHash} is null)
    or (${table.operation} = 'replace' and ${table.scope} = 'plan' and ${table.targetNodeKey} is null
      and ${table.replacesReplanId} is not null and ${table.replacesConstraintHash} is not null)
  `),
  check("agent_run_replans_shape_chk", sql`
    ${table.constraintBytes} > 0 and ${table.constraintBytes} <= 4000
    and ${table.baseRunVersion} >= 0 and ${table.baseBindingVersion} > 0 and ${table.version} > 0
    and (
      (${table.status} = 'proposed' and ${table.decisionKey} is null and ${table.decisionHash} is null
        and ${table.decidedBy} is null and ${table.decidedAt} is null)
      or
      (${table.status} in ('approved', 'rejected') and ${table.decisionKey} is not null
        and ${table.decisionHash} is not null and ${table.decidedBy} is not null and ${table.decidedAt} is not null)
    )
  `)
]);

export const researchReplanGenerationJobs = mysqlTable("research_replan_generation_jobs", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  runId: int("run_id").notNull(),
  planId: int("plan_id").notNull(),
  basePlanVersionId: int("base_plan_version_id").notNull(),
  basePlanContentHash: varchar("base_plan_content_hash", { length: 64 }).notNull(),
  targetNodeRunId: int("target_node_run_id").notNull(),
  baseRunVersion: int("base_run_version").notNull(),
  baseBindingVersion: int("base_binding_version").notNull(),
  frozenInput: json("frozen_input").notNull(),
  inputHash: varchar("input_hash", { length: 64 }).notNull(),
  status: mysqlEnum("status", ["queued", "running", "ready", "failed", "cancelled", "stale"]).notNull().default("queued"),
  dispatchState: mysqlEnum("dispatch_state", ["unarmed", "armed", "received"]).notNull().default("unarmed"),
  version: int("version").notNull().default(1),
  attempt: int("attempt").notNull().default(0),
  maxAttempts: int("max_attempts").notNull().default(3),
  leaseEpoch: int("lease_epoch").notNull().default(0),
  leaseOwner: varchar("lease_owner", { length: 64 }),
  leaseExpiresAt: datetime("lease_expires_at", { fsp: 3 }),
  heartbeatAt: datetime("heartbeat_at", { fsp: 3 }),
  callStepId: int("call_step_id"),
  compiledResult: json("compiled_result"),
  compiledResultHash: varchar("compiled_result_hash", { length: 64 }),
  outputReplanId: int("output_replan_id"),
  errorCategory: varchar("error_category", { length: 48 }),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  createdBy: int("created_by").notNull(),
  cancelKey: varchar("cancel_key", { length: 64 }),
  cancelHash: varchar("cancel_hash", { length: 64 }),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("replan_generation_public_uidx").on(table.publicId),
  uniqueIndex("replan_generation_request_uidx").on(table.runId, table.requestKey),
  uniqueIndex("replan_generation_call_uidx").on(table.callStepId),
  uniqueIndex("replan_generation_preview_uidx").on(table.outputReplanId),
  index("replan_generation_claim_idx").on(table.status, table.leaseExpiresAt, table.createdAt),
  foreignKey({ name: "replan_generation_binding_fk", columns: [table.runId, table.projectId],
    foreignColumns: [agentRunResearchBindings.runId, agentRunResearchBindings.projectId] }).onDelete("restrict"),
  foreignKey({ name: "replan_generation_version_fk", columns: [table.projectId, table.planId, table.basePlanVersionId, table.basePlanContentHash],
    foreignColumns: [researchPlanVersions.projectId, researchPlanVersions.planId, researchPlanVersions.id, researchPlanVersions.contentHash] }).onDelete("restrict"),
  foreignKey({ name: "replan_generation_node_fk", columns: [table.projectId, table.runId, table.targetNodeRunId],
    foreignColumns: [researchPlanNodeRuns.projectId, researchPlanNodeRuns.runId, researchPlanNodeRuns.id] }).onDelete("restrict"),
  foreignKey({ name: "replan_generation_step_fk", columns: [table.callStepId],
    foreignColumns: [agentRunSteps.id] }).onDelete("restrict"),
  foreignKey({ name: "replan_generation_preview_fk", columns: [table.projectId, table.runId, table.outputReplanId],
    foreignColumns: [agentRunReplans.projectId, agentRunReplans.runId, agentRunReplans.id] }).onDelete("restrict"),
  check("replan_generation_shape_chk", sql`
    ${table.version} > 0 and ${table.baseRunVersion} > 0 and ${table.baseBindingVersion} > 0
    and ${table.attempt} >= 0 and ${table.attempt} <= ${table.maxAttempts} and ${table.maxAttempts} = 3
    and ${table.leaseEpoch} >= ${table.attempt}
    and ((${table.status} in ('queued','running') and ${table.completedAt} is null)
      or (${table.status} in ('ready','failed','cancelled','stale') and ${table.completedAt} is not null))
    and ((${table.status} = 'running' and ${table.leaseOwner} is not null and ${table.leaseExpiresAt} is not null and ${table.heartbeatAt} is not null)
      or (${table.status} <> 'running' and ${table.leaseOwner} is null and ${table.leaseExpiresAt} is null))
    and ((${table.dispatchState} = 'unarmed' and ${table.callStepId} is null)
      or (${table.dispatchState} in ('armed','received') and ${table.callStepId} is not null))
    and (${table.status} <> 'queued' or ${table.dispatchState} <> 'armed')
    and ((${table.compiledResult} is null and ${table.compiledResultHash} is null)
      or (${table.dispatchState} = 'received' and ${table.compiledResult} is not null and ${table.compiledResultHash} is not null))
    and ((${table.status} = 'ready' and ${table.outputReplanId} is not null and ${table.compiledResult} is not null)
      or (${table.status} <> 'ready' and ${table.outputReplanId} is null))
    and ((${table.cancelKey} is null and ${table.cancelHash} is null)
      or (${table.cancelKey} is not null and ${table.cancelHash} is not null))
  `)
]);

export const agentRunReplanNodes = mysqlTable("agent_run_replan_nodes", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  runId: int("run_id").notNull(),
  replanId: int("replan_id").notNull(),
  nodeKey: varchar("node_key", { length: 64 }).notNull(),
  ordinal: int("ordinal").notNull(),
  baseNodeRunId: int("base_node_run_id"),
  directChanged: boolean("direct_changed").notNull().default(false),
  affected: boolean("affected").notNull(),
  reusable: boolean("reusable").notNull(),
  baseNodeSpecHash: varchar("base_node_spec_hash", { length: 64 }),
  candidateNodeSpecHash: varchar("candidate_node_spec_hash", { length: 64 }).notNull(),
  baseExecutionBasisHash: varchar("base_execution_basis_hash", { length: 64 }),
  candidateExecutionBasisHash: varchar("candidate_execution_basis_hash", { length: 64 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("agent_run_replan_nodes_replan_key_uidx").on(table.replanId, table.nodeKey),
  uniqueIndex("agent_run_replan_nodes_project_run_id_uidx").on(table.projectId, table.runId, table.id),
  index("agent_run_replan_nodes_replan_order_idx").on(table.replanId, table.ordinal),
  index("agent_run_replan_nodes_base_node_idx").on(table.projectId, table.runId, table.baseNodeRunId),
  foreignKey({
    name: "agent_run_replan_nodes_replan_fk",
    columns: [table.projectId, table.runId, table.replanId],
    foreignColumns: [agentRunReplans.projectId, agentRunReplans.runId, agentRunReplans.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_replan_nodes_base_node_fk",
    columns: [table.projectId, table.runId, table.baseNodeRunId],
    foreignColumns: [researchPlanNodeRuns.projectId, researchPlanNodeRuns.runId, researchPlanNodeRuns.id]
  }).onDelete("restrict"),
  check("agent_run_replan_nodes_shape_chk", sql`
    ${table.ordinal} >= 0
    and ((${table.baseNodeRunId} is null and ${table.baseNodeSpecHash} is null and ${table.baseExecutionBasisHash} is null)
      or (${table.baseNodeRunId} is not null and ${table.baseNodeSpecHash} is not null))
    and (${table.reusable} = false or (${table.affected} = false and ${table.baseNodeRunId} is not null
      and ${table.baseExecutionBasisHash} is not null
      and ${table.baseExecutionBasisHash} = ${table.candidateExecutionBasisHash}))
  `)
]);

export const agentRunCommands = mysqlTable("agent_run_commands", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  runId: int("run_id").notNull(),
  nodeRunId: int("node_run_id"),
  replanId: int("replan_id"),
  commandType: mysqlEnum("command_type", ["approve_plan", "reject_plan", "pause", "resume", "cancel", "retry_plan", "retry_node", "approve_node", "reject_node", "replan"]).notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  expectedRunVersion: int("expected_run_version").notNull(),
  expectedNodeVersion: int("expected_node_version"),
  status: mysqlEnum("status", ["accepted", "applied", "rejected"]).notNull(),
  actorId: int("actor_id").notNull(),
  reason: varchar("reason", { length: 500 }),
  safeResult: json("safe_result"),
  appliedAt: datetime("applied_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("agent_run_commands_public_id_uidx").on(table.publicId),
  uniqueIndex("agent_run_commands_run_request_uidx").on(table.runId, table.requestKey),
  index("agent_run_commands_run_time_idx").on(table.runId, table.createdAt),
  index("agent_run_commands_node_time_idx").on(table.nodeRunId, table.createdAt),
  index("agent_run_commands_replan_time_idx").on(table.replanId, table.createdAt),
  foreignKey({
    name: "agent_run_commands_run_fk",
    columns: [table.runId],
    foreignColumns: [agentRuns.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_commands_binding_fk",
    columns: [table.runId, table.projectId],
    foreignColumns: [agentRunResearchBindings.runId, agentRunResearchBindings.projectId]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_commands_node_fk",
    columns: [table.projectId, table.runId, table.nodeRunId],
    foreignColumns: [researchPlanNodeRuns.projectId, researchPlanNodeRuns.runId, researchPlanNodeRuns.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "agent_run_commands_replan_fk",
    columns: [table.projectId, table.runId, table.replanId],
    foreignColumns: [agentRunReplans.projectId, agentRunReplans.runId, agentRunReplans.id]
  }).onDelete("restrict"),
  check("agent_run_commands_node_shape_chk", sql`(
    (${table.commandType} in ('approve_node', 'reject_node', 'retry_node') and ${table.nodeRunId} is not null
      and ${table.expectedNodeVersion} is not null and ${table.replanId} is null)
    or
    (${table.commandType} = 'replan' and ${table.nodeRunId} is null
      and ${table.expectedNodeVersion} is null and ${table.replanId} is not null)
    or
    (${table.commandType} not in ('approve_node', 'reject_node', 'retry_node', 'replan')
      and ${table.nodeRunId} is null and ${table.expectedNodeVersion} is null and ${table.replanId} is null)
  )`)
]);

// ================= 跨设备自动草稿（0017）=================
// draft 是当前用户的可变工作副本，不是已确认 revision，也不是待审 proposal。
// 每次自动保存使用 version CAS 和 request hash；即使 current revision 已前进，旧基线草稿仍保留，
// 由用户明确提交为 proposal 或放弃，服务端绝不静默重基、覆盖或删除。
export const manuscriptDrafts = mysqlTable("manuscript_drafts", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  userId: int("user_id").notNull(),
  baseRevisionId: int("base_revision_id").notNull(),
  version: int("version").default(1).notNull(),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  lastRequestKey: varchar("last_request_key", { length: 64 }).notNull(),
  lastRequestHash: varchar("last_request_hash", { length: 64 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("manuscript_drafts_manuscript_user_uidx").on(table.manuscriptId, table.userId),
  uniqueIndex("manuscript_drafts_lineage_id_uidx").on(table.projectId, table.manuscriptId, table.id),
  index("manuscript_drafts_user_updated_idx").on(table.userId, table.updatedAt),
  foreignKey({
    name: "manuscript_drafts_base_revision_fk",
    columns: [table.projectId, table.manuscriptId, table.baseRevisionId],
    foreignColumns: [manuscriptRevisions.projectId, manuscriptRevisions.manuscriptId, manuscriptRevisions.id]
  }).onDelete("restrict")
]);

export const manuscriptDraftSections = mysqlTable("manuscript_draft_sections", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  draftId: int("draft_id").notNull(),
  sectionKey: varchar("section_key", { length: 64 }).notNull(),
  heading: varchar("heading", { length: 255 }).notNull(),
  level: int("level").default(1).notNull(),
  sortOrder: int("sort_order").default(0).notNull(),
  content: mediumtext("content").notNull(),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("manuscript_draft_sections_key_uidx").on(table.draftId, table.sectionKey),
  index("manuscript_draft_sections_order_idx").on(table.draftId, table.sortOrder),
  foreignKey({
    name: "manuscript_draft_sections_draft_fk",
    columns: [table.projectId, table.manuscriptId, table.draftId],
    foreignColumns: [manuscriptDrafts.projectId, manuscriptDrafts.manuscriptId, manuscriptDrafts.id]
  }).onDelete("restrict")
]);

// ================= 私有图片附件与可回跳观察（0027）=================
// 原始图片绝不进入对象存储；project_attachments 只保留上传摘要和清洗状态。
// 只有隔离解码器完成方向归一、全元数据剥离和静态 PNG 重编码后，
// attachment_pages 才保存可供 OCR/VLM 使用的私有内容寻址对象。
export const projectAttachments = mysqlTable("project_attachments", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  kind: mysqlEnum("kind", ["image"]).notNull().default("image"),
  title: varchar("title", { length: 255 }).notNull(),
  originalFilename: varchar("original_filename", { length: 255 }).notNull(),
  sourceSha256: varchar("source_sha256", { length: 64 }).notNull(),
  sourceByteSize: bigint("source_byte_size", { mode: "number", unsigned: true }).notNull(),
  sourceMimeType: mysqlEnum("source_mime_type", ["image/png", "image/jpeg", "image/webp"]).notNull(),
  sourceFormat: mysqlEnum("source_format", ["png", "jpeg", "webp"]).notNull(),
  encodedWidth: int("encoded_width").notNull(),
  encodedHeight: int("encoded_height").notNull(),
  displayWidth: int("display_width").notNull(),
  displayHeight: int("display_height").notNull(),
  pixelCount: bigint("pixel_count", { mode: "number", unsigned: true }).notNull(),
  exifOrientation: int("exif_orientation").notNull().default(1),
  metadataKinds: json("metadata_kinds").notNull(),
  status: mysqlEnum("status", ["processing", "ready", "failed", "revoked"]).notNull().default("processing"),
  version: int("version").notNull().default(1),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  inputHash: varchar("input_hash", { length: 64 }).notNull(),
  license: varchar("license", { length: 120 }).notNull(),
  sanitizerPolicyVersion: varchar("sanitizer_policy_version", { length: 80 }).notNull(),
  failureCategory: varchar("failure_category", { length: 48 }),
  createdBy: int("created_by").notNull(),
  revokedAt: datetime("revoked_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("project_attachments_public_id_uidx").on(table.publicId),
  uniqueIndex("project_attachments_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("project_attachments_creator_request_uidx").on(table.createdBy, table.requestKey),
  uniqueIndex("project_attachments_project_source_uidx").on(table.projectId, table.sourceSha256),
  index("project_attachments_project_status_time_idx").on(table.projectId, table.status, table.updatedAt),
  foreignKey({
    name: "project_attachments_project_fk",
    columns: [table.projectId],
    foreignColumns: [researchProjects.id]
  }).onDelete("restrict"),
  check("project_attachments_dimensions_chk", sql`${table.encodedWidth} > 0 and ${table.encodedHeight} > 0 and ${table.displayWidth} > 0 and ${table.displayHeight} > 0 and ${table.pixelCount} = ${table.encodedWidth} * ${table.encodedHeight}`),
  check("project_attachments_orientation_chk", sql`${table.exifOrientation} between 1 and 8`),
  check("project_attachments_revoked_shape_chk", sql`(${table.status} = 'revoked' and ${table.revokedAt} is not null) or (${table.status} <> 'revoked' and ${table.revokedAt} is null)`)
]);

export const attachmentPages = mysqlTable("attachment_pages", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  attachmentId: int("attachment_id").notNull(),
  pageIndex: int("page_index").notNull().default(0),
  status: mysqlEnum("status", ["ready", "revoked"]).notNull().default("ready"),
  attachmentSha256: varchar("attachment_sha256", { length: 64 }).notNull(),
  sourceSha256: varchar("source_sha256", { length: 64 }).notNull(),
  byteSize: bigint("byte_size", { mode: "number", unsigned: true }).notNull(),
  mediaType: mysqlEnum("media_type", ["image/png"]).notNull().default("image/png"),
  storageProvider: varchar("storage_provider", { length: 32 }).notNull(),
  storageBucket: varchar("storage_bucket", { length: 191 }).notNull(),
  // Sanitized images use `image-sha256/<prefix>/<64-hex>`. Bounding this
  // indexed field keeps the full utf8mb4 composite key below InnoDB's
  // 3072-byte limit on a fresh deployment.
  storageKey: varchar("storage_key", { length: 191 }).notNull(),
  width: int("width").notNull(),
  height: int("height").notNull(),
  pixelCount: bigint("pixel_count", { mode: "number", unsigned: true }).notNull(),
  orientationNormalized: boolean("orientation_normalized").notNull(),
  metadataStripped: boolean("metadata_stripped").notNull(),
  staticImage: boolean("static_image").notNull(),
  sanitizerVersion: varchar("sanitizer_version", { length: 80 }).notNull(),
  decoderVersion: varchar("decoder_version", { length: 80 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  revokedAt: datetime("revoked_at")
}, (table) => [
  uniqueIndex("attachment_pages_public_id_uidx").on(table.publicId),
  uniqueIndex("attachment_pages_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("attachment_pages_project_attachment_id_uidx").on(table.projectId, table.attachmentId, table.id),
  uniqueIndex("attachment_pages_attachment_page_uidx").on(table.attachmentId, table.pageIndex),
  uniqueIndex("attachment_pages_project_sha_uidx").on(table.projectId, table.attachmentSha256),
  uniqueIndex("attachment_pages_project_storage_uidx").on(table.projectId, table.storageProvider, table.storageBucket, table.storageKey),
  index("attachment_pages_attachment_status_idx").on(table.attachmentId, table.status, table.pageIndex),
  foreignKey({
    name: "attachment_pages_attachment_fk",
    columns: [table.projectId, table.attachmentId],
    foreignColumns: [projectAttachments.projectId, projectAttachments.id]
  }).onDelete("restrict"),
  check("attachment_pages_shape_chk", sql`${table.pageIndex} >= 0 and ${table.byteSize} > 0 and ${table.width} > 0 and ${table.height} > 0 and ${table.pixelCount} = ${table.width} * ${table.height} and ${table.orientationNormalized} = true and ${table.metadataStripped} = true and ${table.staticImage} = true and ${table.attachmentSha256} <> ${table.sourceSha256}`),
  check("attachment_pages_revoked_shape_chk", sql`(${table.status} = 'revoked' and ${table.revokedAt} is not null) or (${table.status} = 'ready' and ${table.revokedAt} is null)`)
]);

export const observationRuns = mysqlTable("observation_runs", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  attachmentId: int("attachment_id").notNull(),
  pageId: int("page_id").notNull(),
  capability: mysqlEnum("capability", ["ocr", "vlm", "document_vision"]).notNull(),
  status: mysqlEnum("status", ["queued", "running", "completed", "failed", "cancelled"]).notNull().default("queued"),
  phase: mysqlEnum("phase", ["prepare", "observe", "validate", "finalize"]).notNull().default("prepare"),
  version: int("version").notNull().default(1),
  attempt: int("attempt").notNull().default(0),
  maxAttempts: int("max_attempts").notNull().default(2),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  inputHash: varchar("input_hash", { length: 64 }).notNull(),
  modelAlias: varchar("model_alias", { length: 120 }).notNull(),
  modelVersion: varchar("model_version", { length: 120 }).notNull(),
  promptVersion: varchar("prompt_version", { length: 80 }).notNull(),
  schemaContractVersion: varchar("schema_contract_version", { length: 80 }).notNull(),
  observerVersion: varchar("observer_version", { length: 80 }).notNull(),
  outboundPolicyVersion: varchar("outbound_policy_version", { length: 80 }).notNull(),
  confirmedBy: int("confirmed_by").notNull(),
  confirmedAt: datetime("confirmed_at").notNull(),
  leaseOwner: varchar("lease_owner", { length: 191 }),
  leaseExpiresAt: datetime("lease_expires_at"),
  heartbeatAt: datetime("heartbeat_at"),
  nextAttemptAt: datetime("next_attempt_at"),
  errorCategory: varchar("error_category", { length: 48 }),
  createdBy: int("created_by").notNull(),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("observation_runs_public_id_uidx").on(table.publicId),
  uniqueIndex("observation_runs_creator_request_uidx").on(table.createdBy, table.requestKey),
  uniqueIndex("observation_runs_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("observation_runs_lineage_id_uidx").on(table.projectId, table.attachmentId, table.pageId, table.id),
  index("observation_runs_claim_idx").on(table.status, table.nextAttemptAt, table.updatedAt),
  index("observation_runs_attachment_status_idx").on(table.attachmentId, table.status, table.updatedAt),
  foreignKey({
    name: "observation_runs_page_fk",
    columns: [table.projectId, table.attachmentId, table.pageId],
    foreignColumns: [attachmentPages.projectId, attachmentPages.attachmentId, attachmentPages.id]
  }).onDelete("restrict"),
  check("observation_runs_lease_shape_chk", sql`(${table.status} = 'running' and ${table.leaseOwner} is not null and ${table.leaseExpiresAt} is not null) or (${table.status} <> 'running' and ${table.leaseOwner} is null and ${table.leaseExpiresAt} is null)`),
  check("observation_runs_terminal_shape_chk", sql`(${table.status} in ('completed','failed','cancelled') and ${table.completedAt} is not null) or (${table.status} in ('queued','running') and ${table.completedAt} is null)`)
]);

export const observations = mysqlTable("observations", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  attachmentId: int("attachment_id").notNull(),
  pageId: int("page_id").notNull(),
  runId: int("run_id").notNull(),
  ordinal: int("ordinal").notNull(),
  status: mysqlEnum("status", ["ready", "invalidated"]).notNull().default("ready"),
  kind: mysqlEnum("kind", ["ocr_text", "caption", "figure", "table", "diagram", "equation", "other"]).notNull(),
  content: mediumtext("content"),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  confidencePpm: int("confidence_ppm").notNull(),
  bboxX: int("bbox_x").notNull(),
  bboxY: int("bbox_y").notNull(),
  bboxWidth: int("bbox_width").notNull(),
  bboxHeight: int("bbox_height").notNull(),
  pageWidth: int("page_width").notNull(),
  pageHeight: int("page_height").notNull(),
  regionHash: varchar("region_hash", { length: 64 }).notNull(),
  observationHash: varchar("observation_hash", { length: 64 }).notNull(),
  trust: mysqlEnum("trust", ["untrusted_model_observation"]).notNull().default("untrusted_model_observation"),
  reviewRequired: boolean("review_required").notNull(),
  reviewState: mysqlEnum("review_state", ["not_required", "pending", "accepted", "rejected"]).notNull(),
  reviewedBy: int("reviewed_by"),
  reviewedAt: datetime("reviewed_at"),
  invalidatedAt: datetime("invalidated_at"),
  invalidationReason: varchar("invalidation_reason", { length: 80 }),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("observations_public_id_uidx").on(table.publicId),
  uniqueIndex("observations_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("observations_run_ordinal_uidx").on(table.runId, table.ordinal),
  uniqueIndex("observations_run_hash_uidx").on(table.runId, table.observationHash),
  index("observations_page_status_order_idx").on(table.pageId, table.status, table.ordinal),
  index("observations_review_idx").on(table.projectId, table.reviewState, table.createdAt),
  foreignKey({
    name: "observations_run_fk",
    columns: [table.projectId, table.attachmentId, table.pageId, table.runId],
    foreignColumns: [observationRuns.projectId, observationRuns.attachmentId, observationRuns.pageId, observationRuns.id]
  }).onDelete("restrict"),
  check("observations_bbox_chk", sql`${table.ordinal} >= 0 and ${table.confidencePpm} between 0 and 1000000 and ${table.bboxX} >= 0 and ${table.bboxY} >= 0 and ${table.bboxWidth} > 0 and ${table.bboxHeight} > 0 and ${table.pageWidth} > 0 and ${table.pageHeight} > 0 and ${table.bboxX} + ${table.bboxWidth} <= ${table.pageWidth} and ${table.bboxY} + ${table.bboxHeight} <= ${table.pageHeight}`),
  check("observations_content_shape_chk", sql`(${table.status} = 'ready' and ${table.content} is not null and ${table.invalidatedAt} is null and ${table.invalidationReason} is null) or (${table.status} = 'invalidated' and ${table.content} is null and ${table.invalidatedAt} is not null and ${table.invalidationReason} is not null)`),
  check("observations_review_shape_chk", sql`(${table.reviewRequired} = false and ${table.reviewState} = 'not_required' and ${table.reviewedBy} is null and ${table.reviewedAt} is null) or (${table.reviewRequired} = true and ((${table.reviewState} = 'pending' and ${table.reviewedBy} is null and ${table.reviewedAt} is null) or (${table.reviewState} in ('accepted','rejected') and ${table.reviewedBy} is not null and ${table.reviewedAt} is not null)))`)
]);

// ================= Python 代码文本产物（下一迁移）=================
// 首片只保存经过服务端静态验证的 Python 文本；不安装依赖、不执行用户代码，也不授予“可运行”声明。
function researchCodeCurrentRevisionColumns(): [AnyMySqlColumn, AnyMySqlColumn, AnyMySqlColumn] {
  return [researchCodeArtifactRevisions.projectId, researchCodeArtifactRevisions.artifactId, researchCodeArtifactRevisions.id];
}

export const researchCodeArtifacts = mysqlTable("research_code_artifacts", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  language: mysqlEnum("language", ["python"]).notNull().default("python"),
  status: mysqlEnum("status", ["active", "archived"]).notNull().default("active"),
  currentRevisionId: int("current_revision_id"),
  version: int("version").notNull().default(1),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  createdBy: int("created_by").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_code_artifacts_public_id_uidx").on(table.publicId),
  uniqueIndex("research_code_artifacts_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_code_artifacts_current_lineage_uidx").on(table.projectId, table.id, table.currentRevisionId),
  uniqueIndex("research_code_artifacts_creator_request_uidx").on(table.projectId, table.createdBy, table.requestKey),
  index("research_code_artifacts_project_status_time_idx").on(table.projectId, table.status, table.updatedAt),
  foreignKey({
    name: "research_code_artifacts_project_fk",
    columns: [table.projectId],
    foreignColumns: [researchProjects.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_code_artifacts_current_revision_fk",
    columns: [table.projectId, table.id, table.currentRevisionId],
    foreignColumns: researchCodeCurrentRevisionColumns()
  }).onDelete("restrict"),
  check("research_code_artifacts_shape_chk", sql`${table.version} >= 1 and ${table.language} = 'python' and ${table.requestHash} regexp '^[0-9a-f]{64}$'`)
]);

export const researchCodeArtifactRevisions = mysqlTable("research_code_artifact_revisions", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  artifactId: int("artifact_id").notNull(),
  parentRevisionId: int("parent_revision_id"),
  revisionNo: int("revision_no").notNull(),
  language: mysqlEnum("language", ["python"]).notNull().default("python"),
  artifactSchemaVersion: varchar("artifact_schema_version", { length: 80 }).notNull(),
  validationSchemaVersion: varchar("validation_schema_version", { length: 80 }).notNull(),
  validatorVersion: varchar("validator_version", { length: 80 }).notNull(),
  artifactHash: varchar("artifact_hash", { length: 64 }).notNull(),
  validationHash: varchar("validation_hash", { length: 64 }).notNull(),
  artifactDocument: json("artifact_document").notNull(),
  validationDocument: json("validation_document").notNull(),
  riskLevel: mysqlEnum("risk_level", ["low", "moderate", "high", "critical"]).notNull(),
  validationStatus: mysqlEnum("validation_status", ["passed", "passed_with_warnings", "failed"]).notNull(),
  executionPerformed: boolean("execution_performed").notNull().default(false),
  executableClaimAllowed: boolean("executable_claim_allowed").notNull().default(false),
  modelAlias: varchar("model_alias", { length: 160 }).notNull(),
  promptVersion: varchar("prompt_version", { length: 160 }).notNull(),
  toolVersion: varchar("tool_version", { length: 160 }).notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  changeSummary: varchar("change_summary", { length: 1000 }),
  createdBy: int("created_by").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_code_revisions_public_id_uidx").on(table.publicId),
  uniqueIndex("research_code_revisions_lineage_id_uidx").on(table.projectId, table.artifactId, table.id),
  uniqueIndex("research_code_revisions_number_uidx").on(table.artifactId, table.revisionNo),
  uniqueIndex("research_code_revisions_request_uidx").on(table.artifactId, table.requestKey),
  index("research_code_revisions_artifact_time_idx").on(table.artifactId, table.createdAt),
  foreignKey({
    name: "research_code_revisions_artifact_fk",
    columns: [table.projectId, table.artifactId],
    foreignColumns: [researchCodeArtifacts.projectId, researchCodeArtifacts.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_code_revisions_parent_fk",
    columns: [table.projectId, table.artifactId, table.parentRevisionId],
    foreignColumns: [table.projectId, table.artifactId, table.id]
  }).onDelete("restrict"),
  check("research_code_revisions_shape_chk", sql`${table.revisionNo} >= 1 and ${table.language} = 'python' and ${table.artifactHash} regexp '^[0-9a-f]{64}$' and ${table.validationHash} regexp '^[0-9a-f]{64}$' and ${table.requestHash} regexp '^[0-9a-f]{64}$' and ${table.executionPerformed} = false and ${table.executableClaimAllowed} = false and ${table.validationStatus} <> 'failed' and ${table.riskLevel} not in ('high','critical')`)
]);

// ================= 生成—独立评审—逐项补丁决策（P1-04）=================
// 模型只生成绑定 immutable manuscript revision/section/evidence 的候选补丁。
// 评审器独立逐项给出 rubric 结论；用户逐项决定后只创建普通 manuscript proposal，
// 仍须走既有 proposal.accept 才能移动 currentRevisionId，任何 worker 都不能直接写 revision。
export const researchRevisionJobs = mysqlTable("research_revision_jobs", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  baseRevisionId: int("base_revision_id").notNull(),
  targetSectionId: int("target_section_id").notNull(),
  targetSectionKey: varchar("target_section_key", { length: 64 }).notNull(),
  baseRevisionHash: varchar("base_revision_hash", { length: 64 }).notNull(),
  baseSectionHash: varchar("base_section_hash", { length: 64 }).notNull(),
  evidenceSetHash: varchar("evidence_set_hash", { length: 64 }).notNull(),
  objective: varchar("objective", { length: 2_000 }).notNull(),
  status: mysqlEnum("status", ["queued", "running", "waiting_for_decision", "completed", "failed", "cancelled", "stale"]).default("queued").notNull(),
  phase: mysqlEnum("phase", ["generate", "review", "decide", "finalize"]).default("generate").notNull(),
  version: int("version").default(1).notNull(),
  attempt: int("attempt").default(0).notNull(),
  maxAttempts: int("max_attempts").default(2).notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  generatorModelAlias: varchar("generator_model_alias", { length: 160 }).notNull(),
  reviewerModelAlias: varchar("reviewer_model_alias", { length: 160 }).notNull(),
  generatorPromptVersion: varchar("generator_prompt_version", { length: 120 }).notNull(),
  reviewerPromptVersion: varchar("reviewer_prompt_version", { length: 120 }).notNull(),
  schemaContractVersion: varchar("schema_contract_version", { length: 120 }).notNull(),
  rubricVersion: varchar("rubric_version", { length: 120 }).notNull(),
  processingPolicyVersion: varchar("processing_policy_version", { length: 120 }).notNull(),
  confirmedBy: int("confirmed_by").notNull(),
  confirmedAt: datetime("confirmed_at").notNull(),
  maxInputCharacters: int("max_input_characters").notNull(),
  maxOutputTokens: int("max_output_tokens").notNull(),
  maxCostMicros: bigint("max_cost_micros", { mode: "number", unsigned: true }).notNull(),
  usedInputTokens: int("used_input_tokens").default(0).notNull(),
  usedOutputTokens: int("used_output_tokens").default(0).notNull(),
  usedCostMicros: bigint("used_cost_micros", { mode: "number", unsigned: true }).default(0).notNull(),
  leaseOwner: varchar("lease_owner", { length: 191 }),
  leaseExpiresAt: datetime("lease_expires_at"),
  heartbeatAt: datetime("heartbeat_at"),
  nextAttemptAt: datetime("next_attempt_at"),
  checkpointVersion: int("checkpoint_version").default(0).notNull(),
  checkpoint: json("checkpoint"),
  outputProposalId: int("output_proposal_id"),
  errorCategory: varchar("error_category", { length: 64 }),
  createdBy: int("created_by").notNull(),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_revision_jobs_public_id_uidx").on(table.publicId),
  uniqueIndex("research_revision_jobs_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_revision_jobs_lineage_id_uidx").on(table.projectId, table.manuscriptId, table.id),
  uniqueIndex("research_revision_jobs_creator_request_uidx").on(table.createdBy, table.requestKey),
  uniqueIndex("research_revision_jobs_output_proposal_uidx").on(table.outputProposalId),
  index("research_revision_jobs_claim_idx").on(table.status, table.nextAttemptAt, table.updatedAt),
  index("research_revision_jobs_manuscript_status_idx").on(table.manuscriptId, table.status, table.createdAt),
  foreignKey({
    name: "research_revision_jobs_base_revision_fk",
    columns: [table.projectId, table.manuscriptId, table.baseRevisionId],
    foreignColumns: [manuscriptRevisions.projectId, manuscriptRevisions.manuscriptId, manuscriptRevisions.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_revision_jobs_target_section_fk",
    columns: [table.projectId, table.manuscriptId, table.baseRevisionId, table.targetSectionId],
    foreignColumns: [manuscriptSections.projectId, manuscriptSections.manuscriptId, manuscriptSections.revisionId, manuscriptSections.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_revision_jobs_output_proposal_fk",
    columns: [table.projectId, table.manuscriptId, table.outputProposalId],
    foreignColumns: [manuscriptProposals.projectId, manuscriptProposals.manuscriptId, manuscriptProposals.id]
  }).onDelete("restrict"),
  check("research_revision_jobs_hashes_chk", sql`${table.baseRevisionHash} regexp '^[0-9a-f]{64}$' and ${table.baseSectionHash} regexp '^[0-9a-f]{64}$' and ${table.evidenceSetHash} regexp '^[0-9a-f]{64}$' and ${table.requestHash} regexp '^[0-9a-f]{64}$'`),
  check("research_revision_jobs_attempt_budget_chk", sql`${table.attempt} >= 0 and ${table.maxAttempts} between 1 and 3 and ${table.maxInputCharacters} between 1000 and 1000000 and ${table.maxOutputTokens} between 256 and 32768 and ${table.maxCostMicros} > 0 and ${table.usedInputTokens} >= 0 and ${table.usedOutputTokens} >= 0 and ${table.usedCostMicros} >= 0 and ${table.usedCostMicros} <= ${table.maxCostMicros}`),
  check("research_revision_jobs_lease_shape_chk", sql`(${table.status} = 'running' and ${table.leaseOwner} is not null and ${table.leaseExpiresAt} is not null) or (${table.status} <> 'running' and ${table.leaseOwner} is null and ${table.leaseExpiresAt} is null)`),
  check("research_revision_jobs_terminal_shape_chk", sql`(${table.status} in ('completed','failed','cancelled','stale') and ${table.completedAt} is not null) or (${table.status} in ('queued','running','waiting_for_decision') and ${table.completedAt} is null)`),
  check("research_revision_jobs_output_shape_chk", sql`(${table.status} = 'completed' and ${table.outputProposalId} is not null) or (${table.status} <> 'completed' and ${table.outputProposalId} is null)`)
]);

export const researchRevisionPatchSets = mysqlTable("research_revision_patch_sets", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  jobId: int("job_id").notNull(),
  baseRevisionId: int("base_revision_id").notNull(),
  targetSectionId: int("target_section_id").notNull(),
  status: mysqlEnum("status", ["generating", "reviewing", "pending_decision", "finalized", "invalidated"]).default("generating").notNull(),
  version: int("version").default(1).notNull(),
  generatorSummary: varchar("generator_summary", { length: 1_000 }),
  patchSetHash: varchar("patch_set_hash", { length: 64 }),
  reviewOverall: mysqlEnum("review_overall", ["approve", "revise", "reject"]),
  reviewerSummary: varchar("reviewer_summary", { length: 1_000 }),
  reviewHash: varchar("review_hash", { length: 64 }),
  patchCount: int("patch_count").default(0).notNull(),
  decisionCount: int("decision_count").default(0).notNull(),
  acceptedCount: int("accepted_count").default(0).notNull(),
  rejectedCount: int("rejected_count").default(0).notNull(),
  reviewedAt: datetime("reviewed_at"),
  finalizedAt: datetime("finalized_at"),
  invalidatedAt: datetime("invalidated_at"),
  invalidationReason: varchar("invalidation_reason", { length: 120 }),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_revision_patch_sets_public_id_uidx").on(table.publicId),
  uniqueIndex("research_revision_patch_sets_job_uidx").on(table.jobId),
  uniqueIndex("research_revision_patch_sets_lineage_id_uidx").on(table.projectId, table.manuscriptId, table.jobId, table.id),
  index("research_revision_patch_sets_status_idx").on(table.projectId, table.status, table.createdAt),
  foreignKey({
    name: "research_revision_patch_sets_job_fk",
    columns: [table.projectId, table.manuscriptId, table.jobId],
    foreignColumns: [researchRevisionJobs.projectId, researchRevisionJobs.manuscriptId, researchRevisionJobs.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_revision_patch_sets_section_fk",
    columns: [table.projectId, table.manuscriptId, table.baseRevisionId, table.targetSectionId],
    foreignColumns: [manuscriptSections.projectId, manuscriptSections.manuscriptId, manuscriptSections.revisionId, manuscriptSections.id]
  }).onDelete("restrict"),
  check("research_revision_patch_sets_counts_chk", sql`${table.patchCount} between 0 and 20 and ${table.decisionCount} between 0 and ${table.patchCount} and ${table.acceptedCount} >= 0 and ${table.rejectedCount} >= 0 and ${table.acceptedCount} + ${table.rejectedCount} = ${table.decisionCount}`),
  check("research_revision_patch_sets_review_shape_chk", sql`(${table.status} in ('generating','reviewing') and ${table.reviewHash} is null and ${table.reviewedAt} is null) or (${table.status} in ('pending_decision','finalized') and ${table.patchSetHash} is not null and ${table.reviewOverall} is not null and ${table.reviewHash} is not null and ${table.reviewedAt} is not null) or (${table.status} = 'invalidated' and ${table.invalidatedAt} is not null and ${table.invalidationReason} is not null)`),
  check("research_revision_patch_sets_finalize_shape_chk", sql`(${table.status} = 'finalized' and ${table.finalizedAt} is not null and ${table.decisionCount} = ${table.patchCount}) or (${table.status} <> 'finalized' and ${table.finalizedAt} is null)`)
]);

export const researchRevisionPatchItems = mysqlTable("research_revision_patch_items", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  jobId: int("job_id").notNull(),
  patchSetId: int("patch_set_id").notNull(),
  baseRevisionId: int("base_revision_id").notNull(),
  targetSectionId: int("target_section_id").notNull(),
  patchKey: varchar("patch_key", { length: 64 }).notNull(),
  ordinal: int("ordinal").notNull(),
  startOffset: int("start_offset").notNull(),
  endOffset: int("end_offset").notNull(),
  beforeText: text("before_text").notNull(),
  beforeHash: varchar("before_hash", { length: 64 }).notNull(),
  replacementText: text("replacement_text").notNull(),
  replacementHash: varchar("replacement_hash", { length: 64 }).notNull(),
  intent: mysqlEnum("intent", ["factual", "logic", "structure", "style", "terminology"]).notNull(),
  rationale: varchar("rationale", { length: 1_000 }).notNull(),
  reviewerRecommendation: mysqlEnum("reviewer_recommendation", ["accept", "reject"]),
  reviewerReason: varchar("reviewer_reason", { length: 1_000 }),
  decision: mysqlEnum("decision", ["pending", "accept", "reject"]).default("pending").notNull(),
  version: int("version").default(1).notNull(),
  decidedBy: int("decided_by"),
  decidedAt: datetime("decided_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_revision_patch_items_public_id_uidx").on(table.publicId),
  uniqueIndex("research_revision_patch_items_set_key_uidx").on(table.patchSetId, table.patchKey),
  uniqueIndex("research_revision_patch_items_set_ordinal_uidx").on(table.patchSetId, table.ordinal),
  uniqueIndex("research_revision_patch_items_lineage_id_uidx").on(table.projectId, table.manuscriptId, table.jobId, table.patchSetId, table.id),
  index("research_revision_patch_items_decision_idx").on(table.patchSetId, table.decision, table.ordinal),
  foreignKey({
    name: "research_revision_patch_items_set_fk",
    columns: [table.projectId, table.manuscriptId, table.jobId, table.patchSetId],
    foreignColumns: [researchRevisionPatchSets.projectId, researchRevisionPatchSets.manuscriptId, researchRevisionPatchSets.jobId, researchRevisionPatchSets.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_revision_patch_items_section_fk",
    columns: [table.projectId, table.manuscriptId, table.baseRevisionId, table.targetSectionId],
    foreignColumns: [manuscriptSections.projectId, manuscriptSections.manuscriptId, manuscriptSections.revisionId, manuscriptSections.id]
  }).onDelete("restrict"),
  check("research_revision_patch_items_range_chk", sql`${table.ordinal} >= 0 and ${table.startOffset} >= 0 and ${table.endOffset} > ${table.startOffset}`),
  check("research_revision_patch_items_hashes_chk", sql`${table.patchKey} regexp '^[0-9a-f]{64}$' and ${table.beforeHash} regexp '^[0-9a-f]{64}$' and ${table.replacementHash} regexp '^[0-9a-f]{64}$'`),
  check("research_revision_patch_items_review_shape_chk", sql`(${table.reviewerRecommendation} is null and ${table.reviewerReason} is null) or (${table.reviewerRecommendation} is not null and ${table.reviewerReason} is not null)`),
  check("research_revision_patch_items_decision_shape_chk", sql`(${table.decision} = 'pending' and ${table.decidedBy} is null and ${table.decidedAt} is null) or (${table.decision} in ('accept','reject') and ${table.decidedBy} is not null and ${table.decidedAt} is not null)`)
]);

export const researchRevisionFindings = mysqlTable("research_revision_findings", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  jobId: int("job_id").notNull(),
  patchSetId: int("patch_set_id").notNull(),
  patchItemId: int("patch_item_id").notNull(),
  ordinal: int("ordinal").notNull(),
  severity: mysqlEnum("severity", ["info", "warning", "error"]).notNull(),
  category: mysqlEnum("category", ["evidence", "logic", "structure", "style", "terminology", "instruction"]).notNull(),
  message: varchar("message", { length: 1_000 }).notNull(),
  evidenceKeys: json("evidence_keys").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_revision_findings_public_id_uidx").on(table.publicId),
  uniqueIndex("research_revision_findings_item_ordinal_uidx").on(table.patchItemId, table.ordinal),
  index("research_revision_findings_set_idx").on(table.patchSetId, table.severity, table.ordinal),
  foreignKey({
    name: "research_revision_findings_patch_item_fk",
    columns: [table.projectId, table.manuscriptId, table.jobId, table.patchSetId, table.patchItemId],
    foreignColumns: [researchRevisionPatchItems.projectId, researchRevisionPatchItems.manuscriptId, researchRevisionPatchItems.jobId, researchRevisionPatchItems.patchSetId, researchRevisionPatchItems.id]
  }).onDelete("restrict"),
  check("research_revision_findings_ordinal_chk", sql`${table.ordinal} >= 0`)
]);

export const researchRevisionPatchEvidence = mysqlTable("research_revision_patch_evidence", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  jobId: int("job_id").notNull(),
  patchSetId: int("patch_set_id").notNull(),
  patchItemId: int("patch_item_id").notNull(),
  claimEvidenceId: int("claim_evidence_id").notNull(),
  evidenceKey: varchar("evidence_key", { length: 64 }).notNull(),
  sourceSnapshotId: int("source_snapshot_id").notNull(),
  evidenceRegionId: int("evidence_region_id"),
  usage: mysqlEnum("usage", ["generator", "reviewer", "both"]).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_revision_patch_evidence_item_key_uidx").on(table.patchItemId, table.evidenceKey),
  index("research_revision_patch_evidence_snapshot_idx").on(table.projectId, table.sourceSnapshotId),
  foreignKey({
    name: "research_revision_patch_evidence_item_fk",
    columns: [table.projectId, table.manuscriptId, table.jobId, table.patchSetId, table.patchItemId],
    foreignColumns: [researchRevisionPatchItems.projectId, researchRevisionPatchItems.manuscriptId, researchRevisionPatchItems.jobId, researchRevisionPatchItems.patchSetId, researchRevisionPatchItems.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_revision_patch_evidence_claim_fk",
    columns: [table.projectId, table.claimEvidenceId],
    foreignColumns: [claimEvidence.projectId, claimEvidence.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_revision_patch_evidence_snapshot_fk",
    columns: [table.projectId, table.sourceSnapshotId],
    foreignColumns: [sourceSnapshots.projectId, sourceSnapshots.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_revision_patch_evidence_region_fk",
    columns: [table.projectId, table.evidenceRegionId],
    foreignColumns: [evidenceRegions.projectId, evidenceRegions.id]
  }).onDelete("restrict")
]);

export const researchRevisionPatchDecisions = mysqlTable("research_revision_patch_decisions", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  manuscriptId: int("manuscript_id").notNull(),
  jobId: int("job_id").notNull(),
  patchSetId: int("patch_set_id").notNull(),
  patchItemId: int("patch_item_id").notNull(),
  decision: mysqlEnum("decision", ["accept", "reject"]).notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  expectedPatchSetVersion: int("expected_patch_set_version").notNull(),
  expectedPatchItemVersion: int("expected_patch_item_version").notNull(),
  reason: varchar("reason", { length: 500 }),
  reasonHash: varchar("reason_hash", { length: 64 }),
  actorId: int("actor_id").notNull(),
  appliedAt: datetime("applied_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_revision_patch_decisions_public_id_uidx").on(table.publicId),
  uniqueIndex("research_revision_patch_decisions_item_uidx").on(table.patchItemId),
  uniqueIndex("research_revision_patch_decisions_job_request_uidx").on(table.jobId, table.requestKey),
  index("research_revision_patch_decisions_set_time_idx").on(table.patchSetId, table.createdAt),
  foreignKey({
    name: "research_revision_patch_decisions_item_fk",
    columns: [table.projectId, table.manuscriptId, table.jobId, table.patchSetId, table.patchItemId],
    foreignColumns: [researchRevisionPatchItems.projectId, researchRevisionPatchItems.manuscriptId, researchRevisionPatchItems.jobId, researchRevisionPatchItems.patchSetId, researchRevisionPatchItems.id]
  }).onDelete("restrict"),
  check("research_revision_patch_decisions_versions_chk", sql`${table.expectedPatchSetVersion} >= 1 and ${table.expectedPatchItemVersion} >= 1 and ${table.requestHash} regexp '^[0-9a-f]{64}$' and ((${table.reason} is null and ${table.reasonHash} is null) or (${table.reason} is not null and ${table.reasonHash} regexp '^[0-9a-f]{64}$'))`)
]);

// ================= 正式科研评测运行账本（P0-00C）=================
// 评测数据集、用例、运行、模型调用与指标全部由服务端冻结并持久化。客户端不能上传
// “已经通过”的 run snapshot；报告只能从这些表及真实科研 Agent 血缘聚合生成。
export const researchEvalDatasets = mysqlTable("research_eval_datasets", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  name: varchar("name", { length: 120 }).notNull(),
  datasetVersion: varchar("dataset_version", { length: 120 }).notNull(),
  schemaVersion: varchar("schema_version", { length: 80 }).notNull(),
  maturity: mysqlEnum("maturity", ["canary", "seed", "gold"]).notNull(),
  status: mysqlEnum("status", ["draft", "published", "retired"]).default("draft").notNull(),
  version: int("version").default(1).notNull(),
  manifestHash: varchar("manifest_hash", { length: 64 }).notNull(),
  manifestDocument: json("manifest_document").notNull(),
  fixtureBundleHash: varchar("fixture_bundle_hash", { length: 64 }).notNull(),
  caseCount: int("case_count").notNull(),
  sourceCommit: varchar("source_commit", { length: 40 }).notNull(),
  migrationHead: varchar("migration_head", { length: 120 }).notNull(),
  createdBy: int("created_by").notNull(),
  publishedBy: int("published_by"),
  publishedAt: datetime("published_at"),
  retiredAt: datetime("retired_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_eval_datasets_public_id_uidx").on(table.publicId),
  uniqueIndex("research_eval_datasets_project_id_uidx").on(table.projectId, table.id),
  uniqueIndex("research_eval_datasets_project_version_uidx").on(table.projectId, table.datasetVersion),
  index("research_eval_datasets_status_time_idx").on(table.projectId, table.status, table.createdAt),
  foreignKey({
    name: "research_eval_datasets_project_fk",
    columns: [table.projectId],
    foreignColumns: [researchProjects.id]
  }).onDelete("restrict"),
  check("research_eval_datasets_hashes_chk", sql`${table.manifestHash} regexp '^[0-9a-f]{64}$' and ${table.fixtureBundleHash} regexp '^[0-9a-f]{64}$' and ${table.sourceCommit} regexp '^[0-9a-f]{40}$'`),
  check("research_eval_datasets_count_chk", sql`(${table.maturity} = 'gold' and ${table.caseCount} between 80 and 120) or (${table.maturity} in ('canary','seed') and ${table.caseCount} between 1 and 120)`),
  check("research_eval_datasets_status_chk", sql`(${table.status} = 'draft' and ${table.publishedAt} is null and ${table.retiredAt} is null) or (${table.status} = 'published' and ${table.publishedBy} is not null and ${table.publishedAt} is not null and ${table.retiredAt} is null) or (${table.status} = 'retired' and ${table.publishedAt} is not null and ${table.retiredAt} is not null)`)
]);

export const researchEvalCases = mysqlTable("research_eval_cases", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  datasetId: int("dataset_id").notNull(),
  caseKey: varchar("case_key", { length: 80 }).notNull(),
  caseVersion: varchar("case_version", { length: 32 }).notNull(),
  taskKind: mysqlEnum("task_kind", ["single_turn", "multi_turn", "artifact", "corpus", "recovery", "security"]).notNull(),
  ordinal: int("ordinal").notNull(),
  caseHash: varchar("case_hash", { length: 64 }).notNull(),
  fixtureHash: varchar("fixture_hash", { length: 64 }).notNull(),
  definitionDocument: json("definition_document").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_eval_cases_public_id_uidx").on(table.publicId),
  uniqueIndex("research_eval_cases_lineage_id_uidx").on(table.projectId, table.datasetId, table.id),
  uniqueIndex("research_eval_cases_dataset_key_uidx").on(table.datasetId, table.caseKey),
  uniqueIndex("research_eval_cases_dataset_ordinal_uidx").on(table.datasetId, table.ordinal),
  foreignKey({
    name: "research_eval_cases_dataset_fk",
    columns: [table.projectId, table.datasetId],
    foreignColumns: [researchEvalDatasets.projectId, researchEvalDatasets.id]
  }).onDelete("restrict"),
  check("research_eval_cases_shape_chk", sql`${table.ordinal} >= 0 and ${table.caseHash} regexp '^[0-9a-f]{64}$' and ${table.fixtureHash} regexp '^[0-9a-f]{64}$'`)
]);

export const researchEvalRuns = mysqlTable("research_eval_runs", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  datasetId: int("dataset_id").notNull(),
  datasetHash: varchar("dataset_hash", { length: 64 }).notNull(),
  status: mysqlEnum("status", ["queued", "running", "completed", "failed", "cancelled", "stale"]).default("queued").notNull(),
  phase: mysqlEnum("phase", ["prepare", "candidate", "judge", "aggregate", "report"]).default("prepare").notNull(),
  version: int("version").default(1).notNull(),
  requestKey: varchar("request_key", { length: 64 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  retryOfRunId: int("retry_of_run_id"),
  candidateModelAlias: varchar("candidate_model_alias", { length: 160 }).notNull(),
  judgeModelAlias: varchar("judge_model_alias", { length: 160 }).notNull(),
  processingPolicyVersion: varchar("processing_policy_version", { length: 120 }).notNull(),
  versionBundleHash: varchar("version_bundle_hash", { length: 64 }).notNull(),
  fixtureBundleHash: varchar("fixture_bundle_hash", { length: 64 }).notNull(),
  sourceCommit: varchar("source_commit", { length: 40 }).notNull(),
  migrationHead: varchar("migration_head", { length: 120 }).notNull(),
  runtimeImageDigest: varchar("runtime_image_digest", { length: 191 }).notNull(),
  confirmedBy: int("confirmed_by").notNull(),
  candidateConfirmedAt: datetime("candidate_confirmed_at").notNull(),
  judgeConfirmedAt: datetime("judge_confirmed_at").notNull(),
  maxCandidateCalls: int("max_candidate_calls").notNull(),
  maxJudgeCalls: int("max_judge_calls").notNull(),
  maxInputTokens: int("max_input_tokens").notNull(),
  maxOutputTokens: int("max_output_tokens").notNull(),
  maxCostMicros: bigint("max_cost_micros", { mode: "number", unsigned: true }).notNull(),
  maxWallTimeMs: int("max_wall_time_ms").notNull(),
  usedCandidateCalls: int("used_candidate_calls").default(0).notNull(),
  usedJudgeCalls: int("used_judge_calls").default(0).notNull(),
  usedInputTokens: int("used_input_tokens").default(0).notNull(),
  usedOutputTokens: int("used_output_tokens").default(0).notNull(),
  usedCostMicros: bigint("used_cost_micros", { mode: "number", unsigned: true }).default(0).notNull(),
  reservedCandidateCalls: int("reserved_candidate_calls").default(0).notNull(),
  reservedJudgeCalls: int("reserved_judge_calls").default(0).notNull(),
  reservedInputTokens: int("reserved_input_tokens").default(0).notNull(),
  reservedOutputTokens: int("reserved_output_tokens").default(0).notNull(),
  reservedCostMicros: bigint("reserved_cost_micros", { mode: "number", unsigned: true }).default(0).notNull(),
  activeWallTimeMs: int("active_wall_time_ms").default(0).notNull(),
  leaseOwner: varchar("lease_owner", { length: 191 }),
  leaseExpiresAt: datetime("lease_expires_at"),
  heartbeatAt: datetime("heartbeat_at"),
  nextAttemptAt: datetime("next_attempt_at"),
  errorCategory: varchar("error_category", { length: 64 }),
  createdBy: int("created_by").notNull(),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull()
}, (table) => [
  uniqueIndex("research_eval_runs_public_id_uidx").on(table.publicId),
  uniqueIndex("research_eval_runs_lineage_id_uidx").on(table.projectId, table.datasetId, table.id),
  uniqueIndex("research_eval_runs_creator_request_uidx").on(table.createdBy, table.requestKey),
  uniqueIndex("research_eval_runs_retry_of_uidx").on(table.retryOfRunId),
  index("research_eval_runs_claim_idx").on(table.status, table.nextAttemptAt, table.updatedAt),
  index("research_eval_runs_project_time_idx").on(table.projectId, table.createdAt),
  index("research_eval_runs_created_at_idx").on(table.createdAt),
  foreignKey({
    name: "research_eval_runs_dataset_fk",
    columns: [table.projectId, table.datasetId],
    foreignColumns: [researchEvalDatasets.projectId, researchEvalDatasets.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_eval_runs_retry_of_fk",
    columns: [table.projectId, table.datasetId, table.retryOfRunId],
    foreignColumns: [table.projectId, table.datasetId, table.id]
  }).onDelete("restrict"),
  check("research_eval_runs_hashes_chk", sql`${table.datasetHash} regexp '^[0-9a-f]{64}$' and ${table.requestHash} regexp '^[0-9a-f]{64}$' and ${table.versionBundleHash} regexp '^[0-9a-f]{64}$' and ${table.fixtureBundleHash} regexp '^[0-9a-f]{64}$' and ${table.sourceCommit} regexp '^[0-9a-f]{40}$'`),
  check("research_eval_runs_budget_chk", sql`${table.maxCandidateCalls} between 1 and 240 and ${table.maxJudgeCalls} between 2 and 480 and ${table.maxInputTokens} > 0 and ${table.maxOutputTokens} > 0 and ${table.maxCostMicros} > 0 and ${table.maxWallTimeMs} between 1000 and 86400000 and ${table.usedCandidateCalls} between 0 and ${table.maxCandidateCalls} and ${table.usedJudgeCalls} between 0 and ${table.maxJudgeCalls} and ${table.usedInputTokens} between 0 and ${table.maxInputTokens} and ${table.usedOutputTokens} between 0 and ${table.maxOutputTokens} and ${table.usedCostMicros} between 0 and ${table.maxCostMicros} and ${table.activeWallTimeMs} between 0 and ${table.maxWallTimeMs}`),
  check("research_eval_runs_reserved_budget_chk", sql`${table.reservedCandidateCalls} >= 0 and ${table.reservedJudgeCalls} >= 0 and ${table.reservedInputTokens} >= 0 and ${table.reservedOutputTokens} >= 0 and ${table.reservedCostMicros} >= 0 and (${table.status} = 'running' or (${table.reservedCandidateCalls} = 0 and ${table.reservedJudgeCalls} = 0 and ${table.reservedInputTokens} = 0 and ${table.reservedOutputTokens} = 0 and ${table.reservedCostMicros} = 0)) and ${table.usedCandidateCalls} + ${table.reservedCandidateCalls} <= ${table.maxCandidateCalls} and ${table.usedJudgeCalls} + ${table.reservedJudgeCalls} <= ${table.maxJudgeCalls} and ${table.usedInputTokens} + ${table.reservedInputTokens} <= ${table.maxInputTokens} and ${table.usedOutputTokens} + ${table.reservedOutputTokens} <= ${table.maxOutputTokens} and ${table.usedCostMicros} + ${table.reservedCostMicros} <= ${table.maxCostMicros}`),
  check("research_eval_runs_lease_chk", sql`(${table.status} = 'running' and ${table.leaseOwner} is not null and ${table.leaseExpiresAt} is not null) or (${table.status} <> 'running' and ${table.leaseOwner} is null and ${table.leaseExpiresAt} is null)`),
  check("research_eval_runs_terminal_chk", sql`(${table.status} in ('completed','failed','cancelled','stale') and ${table.completedAt} is not null) or (${table.status} in ('queued','running') and ${table.completedAt} is null)`),
  check("research_eval_runs_model_separation_chk", sql`${table.candidateModelAlias} <> ${table.judgeModelAlias}`)
]);

export const researchEvalRunCases = mysqlTable("research_eval_run_cases", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  datasetId: int("dataset_id").notNull(),
  evalRunId: int("eval_run_id").notNull(),
  evalCaseId: int("eval_case_id").notNull(),
  status: mysqlEnum("status", ["pending", "running", "passed", "failed", "error", "cancelled", "stale"]).default("pending").notNull(),
  version: int("version").default(1).notNull(),
  attempt: int("attempt").default(0).notNull(),
  maxAttempts: int("max_attempts").default(2).notNull(),
  definitionHash: varchar("definition_hash", { length: 64 }).notNull(),
  metricsComplete: boolean("metrics_complete").default(false).notNull(),
  traceVerified: boolean("trace_verified").default(false).notNull(),
  judgePairVerified: boolean("judge_pair_verified").default(false).notNull(),
  latencyMs: int("latency_ms").default(0).notNull(),
  inputTokens: int("input_tokens").default(0).notNull(),
  outputTokens: int("output_tokens").default(0).notNull(),
  costMicros: bigint("cost_micros", { mode: "number", unsigned: true }).default(0).notNull(),
  failureCode: varchar("failure_code", { length: 80 }),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_eval_run_cases_public_id_uidx").on(table.publicId),
  uniqueIndex("research_eval_run_cases_lineage_id_uidx").on(table.projectId, table.evalRunId, table.id),
  uniqueIndex("research_eval_run_cases_run_case_uidx").on(table.evalRunId, table.evalCaseId),
  index("research_eval_run_cases_status_idx").on(table.evalRunId, table.status, table.id),
  foreignKey({
    name: "research_eval_run_cases_run_fk",
    columns: [table.projectId, table.datasetId, table.evalRunId],
    foreignColumns: [researchEvalRuns.projectId, researchEvalRuns.datasetId, researchEvalRuns.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_eval_run_cases_case_fk",
    columns: [table.projectId, table.datasetId, table.evalCaseId],
    foreignColumns: [researchEvalCases.projectId, researchEvalCases.datasetId, researchEvalCases.id]
  }).onDelete("restrict"),
  check("research_eval_run_cases_shape_chk", sql`${table.version} >= 1 and ${table.attempt} between 0 and ${table.maxAttempts} and ${table.maxAttempts} between 1 and 2 and ${table.definitionHash} regexp '^[0-9a-f]{64}$' and ${table.latencyMs} >= 0 and ${table.inputTokens} >= 0 and ${table.outputTokens} >= 0 and ${table.costMicros} >= 0`),
  check("research_eval_run_cases_terminal_chk", sql`(${table.status} in ('passed','failed','error','cancelled','stale') and ${table.completedAt} is not null) or (${table.status} in ('pending','running') and ${table.completedAt} is null)`),
  check("research_eval_run_cases_pass_chk", sql`${table.status} <> 'passed' or (${table.metricsComplete} = true and ${table.traceVerified} = true)`)
]);

export const researchEvalModelCalls = mysqlTable("research_eval_model_calls", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  evalRunId: int("eval_run_id").notNull(),
  runCaseId: int("run_case_id").notNull(),
  callKind: mysqlEnum("call_kind", ["candidate", "judge_ab", "judge_ba"]).notNull(),
  callNo: int("call_no").notNull(),
  status: mysqlEnum("status", ["pending", "running", "succeeded", "failed", "cancelled", "stale"]).default("pending").notNull(),
  modelAlias: varchar("model_alias", { length: 160 }).notNull(),
  modelVersion: varchar("model_version", { length: 191 }).notNull(),
  providerAlias: varchar("provider_alias", { length: 120 }).notNull(),
  promptVersion: varchar("prompt_version", { length: 120 }).notNull(),
  schemaVersion: varchar("schema_version", { length: 120 }).notNull(),
  inputHash: varchar("input_hash", { length: 64 }).notNull(),
  orderHash: varchar("order_hash", { length: 64 }),
  rubricHash: varchar("rubric_hash", { length: 64 }),
  receiptHash: varchar("receipt_hash", { length: 64 }),
  positionDecision: mysqlEnum("position_decision", ["first", "second", "tie", "uncertain"]),
  outputHash: varchar("output_hash", { length: 64 }),
  dispatchState: mysqlEnum("dispatch_state", ["none", "armed", "settled", "unknown", "reconciled"])
    .default("none").notNull(),
  dispatchNonce: varchar("dispatch_nonce", { length: 36 }),
  providerRequestKey: varchar("provider_request_key", { length: 64 }),
  dispatchOwner: varchar("dispatch_owner", { length: 191 }),
  dispatchStartedAt: datetime("dispatch_started_at"),
  reconciliationHash: varchar("reconciliation_hash", { length: 64 }),
  reconciledAt: datetime("reconciled_at"),
  usageSource: mysqlEnum("usage_source", ["none", "measured", "pessimistic", "reconciled"])
    .default("none").notNull(),
  inputTokens: int("input_tokens").default(0).notNull(),
  outputTokens: int("output_tokens").default(0).notNull(),
  costMicros: bigint("cost_micros", { mode: "number", unsigned: true }).default(0).notNull(),
  latencyMs: int("latency_ms").default(0).notNull(),
  errorCategory: varchar("error_category", { length: 64 }),
  startedAt: datetime("started_at"),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_eval_model_calls_public_id_uidx").on(table.publicId),
  uniqueIndex("research_eval_model_calls_lineage_id_uidx").on(table.projectId, table.evalRunId, table.runCaseId, table.id),
  uniqueIndex("research_eval_model_calls_case_kind_no_uidx").on(table.runCaseId, table.callKind, table.callNo),
  index("research_eval_model_calls_run_status_idx").on(table.evalRunId, table.status, table.createdAt),
  foreignKey({
    name: "research_eval_model_calls_case_fk",
    columns: [table.projectId, table.evalRunId, table.runCaseId],
    foreignColumns: [researchEvalRunCases.projectId, researchEvalRunCases.evalRunId, researchEvalRunCases.id]
  }).onDelete("restrict"),
  check("research_eval_model_calls_hash_chk", sql`${table.callNo} between 1 and 2 and ${table.inputHash} regexp '^[0-9a-f]{64}$' and (${table.orderHash} is null or ${table.orderHash} regexp '^[0-9a-f]{64}$') and (${table.rubricHash} is null or ${table.rubricHash} regexp '^[0-9a-f]{64}$') and (${table.receiptHash} is null or ${table.receiptHash} regexp '^[0-9a-f]{64}$')`),
  check("research_eval_model_calls_judge_chk", sql`(${table.callKind} = 'candidate' and ${table.orderHash} is null and ${table.rubricHash} is null) or (${table.callKind} in ('judge_ab','judge_ba') and ${table.orderHash} is not null and ${table.rubricHash} is not null)`),
  check("research_eval_model_calls_result_chk", sql`(${table.status} = 'succeeded' and ((${table.callKind} = 'candidate' and ${table.positionDecision} is null and (${table.outputHash} is null or ${table.outputHash} regexp '^[0-9a-f]{64}$')) or (${table.callKind} in ('judge_ab','judge_ba') and ${table.positionDecision} is not null and ${table.outputHash} regexp '^[0-9a-f]{64}$'))) or (${table.status} <> 'succeeded' and ${table.outputHash} is null and ${table.positionDecision} is null)`),
  check("research_eval_model_calls_dispatch_chk", sql`(${table.dispatchState} = 'none' and ${table.dispatchNonce} is null and ${table.providerRequestKey} is null and ${table.dispatchOwner} is null and ${table.dispatchStartedAt} is null and ${table.reconciliationHash} is null and ${table.reconciledAt} is null and ${table.usageSource} = 'none') or (${table.dispatchState} = 'armed' and ${table.status} = 'running' and ${table.dispatchNonce} is not null and ${table.providerRequestKey} regexp '^[0-9a-f]{64}$' and ${table.dispatchOwner} is not null and ${table.dispatchStartedAt} is not null and ${table.reconciliationHash} is null and ${table.reconciledAt} is null and ${table.usageSource} = 'none') or (${table.dispatchState} = 'settled' and ${table.status} = 'succeeded' and ${table.dispatchNonce} is not null and ${table.providerRequestKey} regexp '^[0-9a-f]{64}$' and ${table.dispatchOwner} is not null and ${table.dispatchStartedAt} is not null and ${table.reconciliationHash} is null and ${table.reconciledAt} is null and ${table.usageSource} = 'measured') or (${table.dispatchState} = 'unknown' and ${table.status} = 'failed' and ${table.dispatchNonce} is not null and ${table.providerRequestKey} regexp '^[0-9a-f]{64}$' and ${table.dispatchOwner} is not null and ${table.dispatchStartedAt} is not null and ${table.reconciliationHash} is null and ${table.reconciledAt} is null and ${table.usageSource} = 'pessimistic') or (${table.dispatchState} = 'reconciled' and ${table.status} = 'failed' and ${table.dispatchNonce} is not null and ${table.providerRequestKey} regexp '^[0-9a-f]{64}$' and ${table.dispatchOwner} is not null and ${table.dispatchStartedAt} is not null and ${table.reconciliationHash} regexp '^[0-9a-f]{64}$' and ${table.reconciledAt} is not null and ${table.usageSource} = 'reconciled')`),
  check("research_eval_model_calls_terminal_chk", sql`(${table.status} in ('succeeded','failed','cancelled','stale') and ${table.completedAt} is not null) or (${table.status} in ('pending','running') and ${table.completedAt} is null)`),
  check("research_eval_model_calls_usage_chk", sql`${table.inputTokens} >= 0 and ${table.outputTokens} >= 0 and ${table.costMicros} >= 0 and ${table.latencyMs} >= 0`)
]);

export const researchEvalJudgePairs = mysqlTable("research_eval_judge_pairs", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  evalRunId: int("eval_run_id").notNull(),
  runCaseId: int("run_case_id").notNull(),
  candidateCallId: int("candidate_call_id").notNull(),
  judgeAbCallId: int("judge_ab_call_id").notNull(),
  judgeBaCallId: int("judge_ba_call_id").notNull(),
  status: mysqlEnum("status", ["pending", "agreed", "conflict", "error", "stale"]).default("pending").notNull(),
  outcome: mysqlEnum("outcome", ["candidate_a", "candidate_b", "tie", "uncertain"]),
  orderCommitHash: varchar("order_commit_hash", { length: 64 }).notNull(),
  rubricHash: varchar("rubric_hash", { length: 64 }).notNull(),
  resultHash: varchar("result_hash", { length: 64 }),
  completedAt: datetime("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_eval_judge_pairs_public_id_uidx").on(table.publicId),
  uniqueIndex("research_eval_judge_pairs_case_uidx").on(table.runCaseId),
  foreignKey({
    name: "research_eval_judge_pairs_candidate_fk",
    columns: [table.projectId, table.evalRunId, table.runCaseId, table.candidateCallId],
    foreignColumns: [researchEvalModelCalls.projectId, researchEvalModelCalls.evalRunId, researchEvalModelCalls.runCaseId, researchEvalModelCalls.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_eval_judge_pairs_ab_fk",
    columns: [table.projectId, table.evalRunId, table.runCaseId, table.judgeAbCallId],
    foreignColumns: [researchEvalModelCalls.projectId, researchEvalModelCalls.evalRunId, researchEvalModelCalls.runCaseId, researchEvalModelCalls.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_eval_judge_pairs_ba_fk",
    columns: [table.projectId, table.evalRunId, table.runCaseId, table.judgeBaCallId],
    foreignColumns: [researchEvalModelCalls.projectId, researchEvalModelCalls.evalRunId, researchEvalModelCalls.runCaseId, researchEvalModelCalls.id]
  }).onDelete("restrict"),
  check("research_eval_judge_pairs_hash_chk", sql`${table.orderCommitHash} regexp '^[0-9a-f]{64}$' and ${table.rubricHash} regexp '^[0-9a-f]{64}$' and (${table.resultHash} is null or ${table.resultHash} regexp '^[0-9a-f]{64}$')`),
  check("research_eval_judge_pairs_distinct_chk", sql`${table.candidateCallId} <> ${table.judgeAbCallId} and ${table.candidateCallId} <> ${table.judgeBaCallId} and ${table.judgeAbCallId} <> ${table.judgeBaCallId}`),
  check("research_eval_judge_pairs_terminal_chk", sql`(${table.status} = 'pending' and ${table.outcome} is null and ${table.resultHash} is null and ${table.completedAt} is null) or (${table.status} in ('agreed','conflict','error','stale') and ${table.resultHash} is not null and ${table.completedAt} is not null)`)
]);

export const researchEvalMetrics = mysqlTable("research_eval_metrics", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  evalRunId: int("eval_run_id").notNull(),
  runCaseId: int("run_case_id").notNull(),
  evaluatorType: mysqlEnum("evaluator_type", ["rule", "retrieval", "evidence", "judge", "expert", "artifact", "runtime"]).notNull(),
  metricName: varchar("metric_name", { length: 80 }).notNull(),
  value: decimal("value", { precision: 20, scale: 6 }).notNull(),
  threshold: decimal("threshold", { precision: 20, scale: 6 }).notNull(),
  direction: mysqlEnum("direction", ["gte", "lte", "eq"]).notNull(),
  passed: boolean("passed").notNull(),
  definitionHash: varchar("definition_hash", { length: 64 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_eval_metrics_case_metric_uidx").on(table.runCaseId, table.evaluatorType, table.metricName),
  index("research_eval_metrics_run_idx").on(table.evalRunId, table.evaluatorType, table.metricName),
  foreignKey({
    name: "research_eval_metrics_case_fk",
    columns: [table.projectId, table.evalRunId, table.runCaseId],
    foreignColumns: [researchEvalRunCases.projectId, researchEvalRunCases.evalRunId, researchEvalRunCases.id]
  }).onDelete("restrict"),
  check("research_eval_metrics_hash_chk", sql`${table.definitionHash} regexp '^[0-9a-f]{64}$'`)
]);

export const researchEvalCaseTraces = mysqlTable("research_eval_case_traces", {
  id: int("id").autoincrement().primaryKey(),
  projectId: int("project_id").notNull(),
  evalRunId: int("eval_run_id").notNull(),
  runCaseId: int("run_case_id").notNull(),
  agentRunId: int("agent_run_id").notNull(),
  bindingVersion: int("binding_version").notNull(),
  bindingHash: varchar("binding_hash", { length: 64 }).notNull(),
  traceScope: mysqlEnum("trace_scope", ["agent_binding", "product_lineage"])
    .default("agent_binding").notNull(),
  lineageContractVersion: varchar("lineage_contract_version", { length: 120 }),
  lineageManifestHash: varchar("lineage_manifest_hash", { length: 64 }),
  lineageSourceCount: int("lineage_source_count"),
  lineageClaimCount: int("lineage_claim_count"),
  lineageEvidenceCount: int("lineage_evidence_count"),
  lineageArtifactCount: int("lineage_artifact_count"),
  verifiedAt: datetime("verified_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_eval_case_traces_case_uidx").on(table.runCaseId),
  index("research_eval_case_traces_agent_run_idx").on(table.projectId, table.agentRunId),
  foreignKey({
    name: "research_eval_case_traces_case_fk",
    columns: [table.projectId, table.evalRunId, table.runCaseId],
    foreignColumns: [researchEvalRunCases.projectId, researchEvalRunCases.evalRunId, researchEvalRunCases.id]
  }).onDelete("restrict"),
  foreignKey({
    name: "research_eval_case_traces_binding_fk",
    columns: [table.agentRunId, table.projectId],
    foreignColumns: [agentRunResearchBindings.runId, agentRunResearchBindings.projectId]
  }).onDelete("restrict"),
  check("research_eval_case_traces_shape_chk", sql`${table.bindingVersion} >= 1 and ${table.bindingHash} regexp '^[0-9a-f]{64}$'`),
  check("research_eval_case_traces_lineage_chk", sql`(${table.traceScope} = 'agent_binding' and ${table.lineageContractVersion} is null and ${table.lineageManifestHash} is null and ${table.lineageSourceCount} is null and ${table.lineageClaimCount} is null and ${table.lineageEvidenceCount} is null and ${table.lineageArtifactCount} is null) or (${table.traceScope} = 'product_lineage' and ${table.lineageContractVersion} is not null and ${table.lineageContractVersion} = 'research-eval-product-lineage.v1' and ${table.lineageManifestHash} is not null and ${table.lineageManifestHash} regexp '^[0-9a-f]{64}$' and ${table.lineageSourceCount} is not null and ${table.lineageSourceCount} > 0 and ${table.lineageClaimCount} is not null and ${table.lineageClaimCount} > 0 and ${table.lineageEvidenceCount} is not null and ${table.lineageEvidenceCount} > 0 and ${table.lineageArtifactCount} is not null and ${table.lineageArtifactCount} > 0)`)
]);

export const researchEvalBudgetReservations = mysqlTable("research_eval_budget_reservations", {
  id: int("id").autoincrement().primaryKey(),
  publicId: varchar("public_id", { length: 36 }).notNull(),
  projectId: int("project_id").notNull(),
  evalRunId: int("eval_run_id").notNull(),
  runCaseId: int("run_case_id").notNull(),
  modelCallId: int("model_call_id").notNull(),
  status: mysqlEnum("status", ["reserved", "settled", "released"]).default("reserved").notNull(),
  reservedInputTokens: int("reserved_input_tokens").notNull(),
  reservedOutputTokens: int("reserved_output_tokens").notNull(),
  reservedCostMicros: bigint("reserved_cost_micros", { mode: "number", unsigned: true }).notNull(),
  actualInputTokens: int("actual_input_tokens"),
  actualOutputTokens: int("actual_output_tokens"),
  actualCostMicros: bigint("actual_cost_micros", { mode: "number", unsigned: true }),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  settledAt: datetime("settled_at"),
  createdAt: timestamp("created_at").defaultNow().notNull()
}, (table) => [
  uniqueIndex("research_eval_budget_reservations_public_id_uidx").on(table.publicId),
  uniqueIndex("research_eval_budget_reservations_call_uidx").on(table.modelCallId),
  index("research_eval_budget_reservations_run_status_idx").on(table.evalRunId, table.status, table.createdAt),
  foreignKey({
    name: "research_eval_budget_reservations_call_fk",
    columns: [table.projectId, table.evalRunId, table.runCaseId, table.modelCallId],
    foreignColumns: [researchEvalModelCalls.projectId, researchEvalModelCalls.evalRunId, researchEvalModelCalls.runCaseId, researchEvalModelCalls.id]
  }).onDelete("restrict"),
  check("research_eval_budget_reservations_shape_chk", sql`${table.reservedInputTokens} > 0 and ${table.reservedOutputTokens} > 0 and ${table.reservedCostMicros} > 0 and ${table.requestHash} regexp '^[0-9a-f]{64}$' and ((${table.status} = 'reserved' and ${table.actualInputTokens} is null and ${table.actualOutputTokens} is null and ${table.actualCostMicros} is null and ${table.settledAt} is null) or (${table.status} = 'settled' and ${table.actualInputTokens} >= 0 and ${table.actualOutputTokens} >= 0 and ${table.actualCostMicros} >= 0 and ${table.actualCostMicros} <= ${table.reservedCostMicros} and ${table.settledAt} is not null) or (${table.status} = 'released' and ${table.settledAt} is not null))`),
  check("research_eval_budget_reservations_actual_lte_reserved_chk", sql`${table.status} <> 'settled' or (${table.actualInputTokens} <= ${table.reservedInputTokens} and ${table.actualOutputTokens} <= ${table.reservedOutputTokens} and ${table.actualCostMicros} <= ${table.reservedCostMicros})`)
]);

export const metadataImportBatches = mysqlTable("metadata_import_batches", {
  id: int("id").autoincrement().primaryKey(),
  sourceName: varchar("source_name", { length: 160 }).notNull(),
  inputHash: varchar("input_hash", { length: 64 }).notNull(),
  rules: json("rules").$type<import("../lib/metadata-import-quality.js").QualityRules>().notNull(),
  plan: json("plan").$type<import("../lib/metadata-import-quality.js").MetadataImportPlan>().notNull(),
  status: mysqlEnum("status", ["validated", "invalid", "applied"]).notNull(),
  parentBatchId: int("parent_batch_id"),
  createdBy: bigint("created_by", { mode: "number", unsigned: true }).notNull().references(() => users.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  appliedAt: datetime("applied_at"),
  result: json("result").$type<{ created: number; updated: number; appliedRows: number }>()
}, (table) => [
  index("metadata_import_batches_created_idx").on(table.createdAt, table.id),
  index("metadata_import_batches_parent_idx").on(table.parentBatchId),
  foreignKey({ name: "metadata_import_batches_parent_fk", columns: [table.parentBatchId], foreignColumns: [table.id] }).onDelete("restrict"),
  check("metadata_import_batches_hash_chk", sql`${table.inputHash} regexp '^[0-9a-f]{64}$'`),
  check("metadata_import_batches_plan_size_chk", sql`json_length(${table.plan}, '$.records') <= 200 and json_length(${table.plan}, '$.errors') <= 200 and json_extract(${table.plan}, '$.summary.inputRows') between 0 and 200`),
  check("metadata_import_batches_state_chk", sql`(${table.status} = 'applied' and ${table.appliedAt} is not null and ${table.result} is not null) or (${table.status} in ('validated', 'invalid') and ${table.appliedAt} is null and ${table.result} is null)`)
]);

export const graphUpdateTasks = mysqlTable("graph_update_tasks", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 120 }).notNull(),
  mode: mysqlEnum("mode", ["full", "incremental"]).notNull(),
  trigger: mysqlEnum("trigger", ["manual", "scheduled"]).notNull(),
  runAt: datetime("run_at", { fsp: 3 }).notNull(),
  repeatMinutes: int("repeat_minutes"),
  nextRunAt: datetime("next_run_at", { fsp: 3 }),
  enabled: boolean("enabled").notNull().default(true),
  createdBy: bigint("created_by", { mode: "number", unsigned: true }).notNull().references(() => users.id, { onDelete: "restrict" }),
  requestKey: varchar("request_key", { length: 36 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow()
}, (table) => [
  uniqueIndex("graph_update_tasks_request_uidx").on(table.createdBy, table.requestKey),
  index("graph_update_tasks_due_idx").on(table.enabled, table.nextRunAt, table.id),
  check("graph_update_tasks_schedule_chk", sql`(${table.trigger} = 'manual' and ${table.repeatMinutes} is null and ${table.nextRunAt} is null and ${table.enabled} = 0) or (${table.trigger} = 'scheduled' and (${table.repeatMinutes} is null or ${table.repeatMinutes} between 15 and 10080))`),
  check("graph_update_tasks_hash_chk", sql`${table.requestHash} regexp '^[0-9a-f]{64}$'`)
]);

export const graphUpdateRuns = mysqlTable("graph_update_runs", {
  id: int("id").autoincrement().primaryKey(),
  taskId: int("task_id").notNull().references(() => graphUpdateTasks.id, { onDelete: "restrict" }),
  requestedBy: bigint("requested_by", { mode: "number", unsigned: true }).notNull().references(() => users.id, { onDelete: "restrict" }),
  trigger: mysqlEnum("trigger", ["manual", "scheduled", "retry"]).notNull(),
  scheduledFor: datetime("scheduled_for", { fsp: 3 }).notNull(),
  status: mysqlEnum("status", ["queued", "running", "succeeded", "failed", "cancelled"]).notNull().default("queued"),
  retryOfId: int("retry_of_id"),
  retryNumber: int("retry_number").notNull().default(0),
  retryRequestKey: varchar("retry_request_key", { length: 36 }),
  attempts: int("attempts").notNull().default(0),
  leaseOwner: varchar("lease_owner", { length: 36 }),
  leaseExpiresAt: datetime("lease_expires_at", { fsp: 3 }),
  startedAt: datetime("started_at", { fsp: 3 }),
  finishedAt: datetime("finished_at", { fsp: 3 }),
  graphVersion: int("graph_version"),
  result: json("result").$type<import("../lib/graph-build.js").GraphBuildResult>(),
  errorCode: varchar("error_code", { length: 40 }),
  createdAt: timestamp("created_at").notNull().defaultNow()
}, (table) => [
  uniqueIndex("graph_update_runs_slot_uidx").on(table.taskId, table.scheduledFor, table.retryNumber),
  uniqueIndex("graph_update_runs_retry_uidx").on(table.retryOfId),
  index("graph_update_runs_queue_idx").on(table.status, table.scheduledFor, table.leaseExpiresAt),
  index("graph_update_runs_task_idx").on(table.taskId, table.id),
  foreignKey({ name: "graph_update_runs_retry_fk", columns: [table.retryOfId], foreignColumns: [table.id] }).onDelete("restrict"),
  check("graph_update_runs_attempts_chk", sql`${table.attempts} between 0 and 3 and ${table.retryNumber} between 0 and 3`),
  check("graph_update_runs_retry_chk", sql`(${table.trigger} = 'retry' and ${table.retryOfId} is not null and ${table.retryRequestKey} is not null and ${table.retryNumber} > 0) or (${table.trigger} <> 'retry' and ${table.retryOfId} is null and ${table.retryRequestKey} is null and ${table.retryNumber} = 0)`),
  check("graph_update_runs_state_chk", sql`(${table.status} = 'running' and ${table.leaseOwner} is not null and ${table.leaseExpiresAt} is not null and ${table.startedAt} is not null and ${table.finishedAt} is null) or (${table.status} = 'queued' and ${table.leaseOwner} is null and ${table.leaseExpiresAt} is null and ${table.finishedAt} is null) or (${table.status} in ('succeeded', 'failed', 'cancelled') and ${table.leaseOwner} is null and ${table.leaseExpiresAt} is null and ${table.finishedAt} is not null)`),
  check("graph_update_runs_result_chk", sql`(${table.status} = 'succeeded' and ${table.result} is not null and ${table.graphVersion} is not null and ${table.errorCode} is null) or (${table.status} <> 'succeeded' and ${table.result} is null)`)
]);
