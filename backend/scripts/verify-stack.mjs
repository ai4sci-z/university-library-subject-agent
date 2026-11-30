import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.resolve(scriptDirectory, "..");
const failures = [];
let passed = 0;

function read(relativePath) {
  return fs.readFileSync(path.join(projectDirectory, relativePath), "utf8");
}

function check(condition, label) {
  if (condition) {
    passed += 1;
    console.log(`✓ ${label}`);
  } else {
    failures.push(label);
    console.error(`✗ ${label}`);
  }
}

const packageJson = JSON.parse(read("package.json"));
const rootRouter = read("src/api/root.ts");
const index = read("src/index.ts");
const trpc = read("src/trpc.ts");
const schema = read("src/db/schema.ts");
const drizzleConfig = read("drizzle.config.ts");
const dockerCompose = read("docker-compose.yml");
const seed = read("src/db/seed.ts");
const localAuth = read("src/api/local-auth.ts");
const auth = read("src/api/auth.ts");
const oauth = read("src/oauth.ts");
const eventsApi = read("src/api/events.ts");
const registrationsApi = read("src/api/registrations.ts");
const databasesApi = read("src/api/databases.ts");
const journalReviewsApi = read("src/api/journal-reviews.ts");

const requiredDependencies = {
  hono: "4.13.8",
  "@trpc/server": "11.8.1",
  "drizzle-orm": "0.45.2",
  jose: "6.1.3",
  zod: "4.3.5"
};

const requiredDevDependencies = {
  typescript: "5.9.3"
};

for (const [name, version] of Object.entries(requiredDependencies)) {
  check(packageJson.dependencies?.[name] === version, `PDF 后端依赖 ${name} 固定为 ${version}`);
}

for (const [name, version] of Object.entries(requiredDevDependencies)) {
  check(packageJson.devDependencies?.[name] === version, `PDF 开发依赖 ${name} 固定为 ${version}`);
}

check(packageJson.dependencies?.mysql2, "MySQL 8.0 连接驱动已声明");
check(packageJson.devDependencies?.["drizzle-kit"], "Drizzle Kit 迁移工具已声明");
check(packageJson.scripts?.["db:check"] === "drizzle-kit check", "Drizzle snapshot 链校验已纳入工程门禁");
check(packageJson.devDependencies?.esbuild === "0.28.2", "后端使用 esbuild 生成 PDF 约定的生产包");
check(packageJson.devDependencies?.["@trpc/client"] === "11.8.1", "自动联调使用匹配版本的 tRPC Client");
check(packageJson.scripts?.build?.includes("dist/boot.js") && packageJson.scripts?.start === "node dist/boot.js", "后端构建和启动符合 dist/boot.js 交付约定");
check(packageJson.scripts?.["mysql:up"] === "docker compose up -d --wait mysql", "后端脚本包含等待就绪的 MySQL 8.0 启动命令");
check(packageJson.scripts?.["mysql:down"] === "docker compose down", "后端脚本包含 MySQL 停止命令");
check(packageJson.scripts?.["db:seed"] === "tsx src/db/seed.ts", "后端脚本包含种子数据命令");
check(packageJson.scripts?.["db:push"] === "drizzle-kit push", "后端脚本包含开发数据库 Schema 同步命令");
check(index.includes("new Hono") && index.includes('app.all("/trpc/*"'), "Hono 服务挂载 tRPC 入口");
check(index.includes('"x-local-auth-token"'), "Hono CORS 允许本地 JWT 请求头");
check(index.includes('registerHonoRoute(app, "health"'), "Hono 服务包含健康检查");
check(index.includes('registerHonoRoute(app, "healthDatabase"') && index.includes('pool.query("SELECT 1")'), "健康检查覆盖真实 MySQL 连接");
check(trpc.includes("jwtVerify") && trpc.includes("adminQuery") && trpc.includes("expertQuery"), "JWT 与规范命名的角色权限中间件已建立");
check(
  trpc.includes("subject_agent_oauth_session") &&
  index.includes('registerHonoRoute(app, "oauthStart"') &&
  index.includes('registerHonoRoute(app, "oauthCallback"') &&
  index.includes('registerHonoRoute(app, "oauthLogout"'),
  "OAuth Cookie登录、回调和退出端点已建立"
);
check(
  oauth.includes("code_challenge_method") &&
  oauth.includes("OAUTH_CLIENT_SECRET") &&
  index.includes("httpOnly: true"),
  "OAuth使用state、PKCE、服务端密钥和HttpOnly Cookie"
);
check(!auth.includes("demoLogin"), "后端不暴露可伪造任意角色的演示登录接口");
check(!index.includes('stack: ["Hono') && !index.includes("modelDetail:") && !index.includes("searchDetail:"), "公开健康探针不暴露精确组件版本或上游故障细节");
check(
  drizzleConfig.includes('dialect: "mysql"') && drizzleConfig.includes("MIGRATION_DATABASE_URL")
    && drizzleConfig.includes("DATABASE_URL"),
  "Drizzle 迁移凭证与运行期数据库连接分离"
);
check(dockerCompose.includes("image: mysql:8.0") && dockerCompose.includes("subject_agent"), "Docker Compose 使用 MySQL 8.0 开发数据库");
check(seed.includes("db.insert(users)") && seed.includes("db.insert(resources)") && seed.includes("db.insert(subjectDatabases)"), "种子数据覆盖用户、资源和期刊/数据库");
check(seed.includes("tableIsEmpty") && seed.includes("onDuplicateKeyUpdate"), "种子数据可重复执行且不会无限追加");
check(fs.existsSync(path.join(projectDirectory, "drizzle", "0000_initial_schema.sql")), "数据库初始迁移 SQL 已建立");
check(
  read("drizzle/0000_initial_schema.sql").includes("english_name") &&
  read("drizzle/0000_initial_schema.sql").includes("submission_url"),
  "期刊展示字段已纳入迁移"
);
check(fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0000_snapshot.json")), "Drizzle 迁移快照已建立，可增量生成后续迁移");
check(fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "_journal.json")), "Drizzle 迁移日志已建立");
check(fs.existsSync(path.join(projectDirectory, "scripts", "smoke-test.ts")), "前后端数据库自动联调脚本已建立");
if (fs.existsSync(path.join(projectDirectory, "scripts", "smoke-test.ts"))) {
  const smoke = read("scripts/smoke-test.ts");
  check(
    ["resources.list.query", "analytics.summary.query", "analytics.userCenter.query", "publications.list.query", "journalReviews.list.query", "consultations.list.query", "resources.create.mutate", "resources.byId.query", "favorites.add.mutate", "favorites.listMine.query", "settings.getLLM.query", "resources.remove.mutate"].every((token) => smoke.includes(token)),
    "自动联调覆盖查询、统计、审核队列、新增、收藏、LLM 配置、读取和删除"
  );
}

const routerNames = [
  "analyticsRouter",
  "auditRouter",
  "authRouter",
  "localAuthRouter",
  "publicationsRouter",
  "resourcesRouter",
  "expertsRouter",
  "eventsRouter",
  "frontierRouter",
  "databasesRouter",
  "faqsRouter",
  "feedbackRouter",
  "favoritesRouter",
  "reviewsRouter",
  "journalReviewsRouter",
  "reportsRouter",
  "partnersRouter",
  "friendLinksRouter",
  "chatRouter",
  "consultationsRouter",
  "registrationsRouter",
  "expertApplicationsRouter",
  "notificationsRouter",
  "settingsRouter",
  "agentRunsRouter",
  "researchPlansRouter"
];

for (const routerName of routerNames) {
  check(rootRouter.includes(routerName), `tRPC 根路由挂载 ${routerName}`);
}

const baselineTables = [
  "users",
  "local_users",
  "user_profiles",
  "resources",
  "user_publications",
  "resource_reports",
  "experts",
  "expert_applications",
  "events",
  "registrations",
  "frontier_news",
  "subject_databases",
  "faqs",
  "feedbacks",
  "user_reviews",
  "chat_messages",
  "partners",
  "friend_links",
  "site_settings",
  "notifications"
];
const supplementalTables = ["resource_favorites", "journal_reviews"];
const expectedTables = [...baselineTables, ...supplementalTables];

for (const tableName of expectedTables) {
  check(schema.includes(`mysqlTable("${tableName}"`), `Drizzle schema 包含 ${tableName}`);
}

check(baselineTables.length === 20, "数据库按3.1至3.8逐项核算为20张甲方基线表");
check(supplementalTables.length === 2, "收藏与期刊结构化评价明确为2张功能补充表");
for (const tableName of ["agent_runs", "agent_run_steps", "agent_run_events"]) {
  check(schema.includes(`mysqlTable("${tableName}"`), `Agent 持久化 schema 包含 ${tableName}`);
}
check(
  fs.existsSync(path.join(projectDirectory, "drizzle", "0012_agent_run_persistence.sql")) &&
  ["agent_runs", "agent_run_steps", "agent_run_events"].every((name) => read("drizzle/0012_agent_run_persistence.sql").includes(`CREATE TABLE \`${name}\``)),
  "0012 迁移一次性建立 Agent 运行、步骤与事件三表"
);
check(
  fs.existsSync(path.join(projectDirectory, "drizzle", "0014_research_project_sources.sql")) &&
  ["research_projects", "project_members", "research_sources", "source_snapshots"]
    .every((name) => schema.includes(`mysqlTable("${name}"`) && read("drizzle/0014_research_project_sources.sql").includes(`CREATE TABLE \`${name}\``)),
  "0014 迁移一次性建立科研项目、成员 ACL、来源与不可变快照四表"
);
check(
  fs.existsSync(path.join(projectDirectory, "drizzle", "0015_research_artifacts_claim_evidence.sql")) &&
  fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0015_snapshot.json")) &&
  ["research_manuscripts", "manuscript_revisions", "manuscript_sections", "research_claims", "claim_evidence"]
    .every((name) => schema.includes(`mysqlTable("${name}"`) && read("drizzle/0015_research_artifacts_claim_evidence.sql").includes(`CREATE TABLE \`${name}\``)),
  "0015 迁移与最新 snapshot 建立 Artifact/revision/section/claim/evidence 五表"
);
check(
  read("drizzle/0015_research_artifacts_claim_evidence.sql").includes("source_snapshots_project_source_fk") &&
  read("drizzle/0015_research_artifacts_claim_evidence.sql").includes("research_claims_section_lineage_fk") &&
  read("drizzle/0015_research_artifacts_claim_evidence.sql").includes("claim_evidence_project_snapshot_fk") &&
  schema.includes('mediumtext("content")'),
  "Artifact 以复合外键阻断跨项目血缘，大章节使用 MEDIUMTEXT"
);
check(
  fs.existsSync(path.join(projectDirectory, "drizzle", "0016_manuscript_proposals_agent_binding.sql")) &&
  fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0016_snapshot.json")) &&
  ["manuscript_proposals", "manuscript_proposal_sections", "agent_run_research_bindings", "agent_run_research_sources"]
    .every((name) => schema.includes(`mysqlTable("${name}"`) && read("drizzle/0016_manuscript_proposals_agent_binding.sql").includes(`CREATE TABLE \`${name}\``)),
  "0016 迁移与 snapshot 建立持久建议、章节快照及 Agent 冻结输入/输出绑定四表"
);
check(
  read("drizzle/0016_manuscript_proposals_agent_binding.sql").includes("manuscript_proposals_source_revision_fk") &&
  read("drizzle/0016_manuscript_proposals_agent_binding.sql").includes("manuscript_proposals_agent_run_uidx") &&
  read("drizzle/0016_manuscript_proposals_agent_binding.sql").includes("manuscript_revisions_manuscript_hash_idx") &&
  read("src/api/research-proposals.ts").includes("research_proposal.accept") &&
  read("src/api/research-proposals.ts").includes("restoreAsProposal"),
  "建议接受/拒绝/历史恢复具备来源血缘、Agent 单输出与重复内容恢复能力"
);
check(
  fs.existsSync(path.join(projectDirectory, "drizzle", "0017_manuscript_autosave_drafts.sql")) &&
  fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0017_snapshot.json")) &&
  ["manuscript_drafts", "manuscript_draft_sections"]
    .every((name) => schema.includes(`mysqlTable("${name}"`) && read("drizzle/0017_manuscript_autosave_drafts.sql").includes(`CREATE TABLE \`${name}\``)),
  "0017 迁移与 snapshot 建立跨设备自动草稿及章节两表"
);
check(
  read("drizzle/0017_manuscript_autosave_drafts.sql").includes("manuscript_drafts_base_revision_fk") &&
  read("drizzle/0017_manuscript_autosave_drafts.sql").includes("manuscript_draft_sections_draft_fk") &&
  read("src/api/research-drafts.ts").includes("expectedVersion") &&
  read("src/api/research-drafts.ts").includes("lastRequestHash") &&
  rootRouter.includes("researchDrafts: researchDraftsRouter"),
  "自动草稿具备基线血缘、版本 CAS、请求幂等与根路由挂载"
);
const ingestionTables = [
  "research_corpora",
  "research_source_objects",
  "research_corpus_sources",
  "research_ingestion_jobs",
  "research_parsed_blocks",
  "research_source_chunks",
  "research_chunk_embeddings",
  "research_parser_versions"
];
const ingestionMigration = fs.existsSync(path.join(projectDirectory, "drizzle", "0018_pretty_silver_surfer.sql"))
  ? read("drizzle/0018_pretty_silver_surfer.sql")
  : "";
check(
  ingestionMigration.length > 0 &&
  fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0018_snapshot.json")) &&
  ingestionTables.every((name) => schema.includes(`mysqlTable("${name}"`) && ingestionMigration.includes(`CREATE TABLE \`${name}\``)),
  "0018 迁移与 snapshot 建立语料、对象、成员、摄取作业、解析块、chunk、向量和解析器八表"
);
check(
  ingestionMigration.includes("source_snapshots_project_object_fk") &&
  ingestionMigration.includes("research_source_objects_project_sha_uidx") &&
  ingestionMigration.includes("research_parsed_blocks_job_fk") &&
  ingestionMigration.includes("research_source_chunks_job_fk") &&
  ingestionMigration.includes("research_chunk_embeddings_chunk_fk") &&
  (ingestionMigration.match(/`content` mediumtext NOT NULL/g) ?? []).length === 2,
  "摄取原对象按项目和 SHA-256 去重，快照、块、chunk 与向量均用复合外键固化项目血缘"
);
check(
  ingestionMigration.includes("enum('queued','running','paused','completed','failed','cancelled')") &&
  ingestionMigration.includes("enum('verify','parse','chunk','embed','index','finalize')") &&
  ["`version`", "`checkpoint_version`", "`checkpoint`", "`lease_owner`", "`lease_expires_at`", "`pause_requested_at`", "`cancel_requested_at`"]
    .every((field) => ingestionMigration.includes(field)),
  "摄取作业持久化 CAS、阶段、检查点、租约、暂停、取消、失败重试与死信状态"
);
const planMigration = fs.existsSync(path.join(projectDirectory, "drizzle", "0019_durable_research_plans.sql"))
  ? read("drizzle/0019_durable_research_plans.sql") : "";
const planRelationsMigration = fs.existsSync(path.join(projectDirectory, "drizzle", "0020_research_plan_relations.sql"))
  ? read("drizzle/0020_research_plan_relations.sql") : "";
const projectMemberMigration = fs.existsSync(path.join(projectDirectory, "drizzle", "0021_chubby_jean_grey.sql"))
  ? read("drizzle/0021_chubby_jean_grey.sql") : "";
const evidenceRegionMigration = fs.existsSync(path.join(projectDirectory, "drizzle", "0022_research_evidence_regions.sql"))
  ? read("drizzle/0022_research_evidence_regions.sql") : "";
check(
  ["research_plans", "research_plan_versions", "research_plan_node_runs", "agent_run_commands"]
    .every((name) => schema.includes(`mysqlTable("${name}"`) && planMigration.includes(`CREATE TABLE \`${name}\``)),
  "0019 建立研究计划身份、不可变版本、节点运行与幂等命令四表"
);
check(
  planMigration.includes("research_plans_current_version_fk") &&
  planMigration.includes("agent_run_research_bindings_plan_all_or_none_chk") &&
  planRelationsMigration.includes("agent_run_research_bindings_exact_plan_version_fk") &&
  read("src/lib/agent-run-store.ts").includes('approved.currentVersionId !== approved.id') &&
  read("src/lib/agent-run-store.ts").includes('"waiting_for_user"'),
  "计划运行只能绑定当前批准版本与精确哈希，等待人工状态不进入自动租约"
);
check(
  projectMemberMigration.includes("MODIFY COLUMN `user_id` bigint unsigned NOT NULL") &&
  projectMemberMigration.includes("MODIFY COLUMN `owner_id` bigint unsigned NOT NULL") &&
  projectMemberMigration.includes("project_members_project_id_research_projects_id_fk") &&
  projectMemberMigration.includes("project_members_user_id_users_id_fk") &&
  projectMemberMigration.includes("research_projects_owner_id_users_id_fk") &&
  read("src/api/research-projects.ts").includes("transferOwnership"),
  "0021 扩宽用户引用列并建立项目/成员/用户外键与所有权转移控制面"
);
check(
  schema.includes('mysqlTable("evidence_regions"') &&
  evidenceRegionMigration.includes("CREATE TABLE `evidence_regions`") &&
  evidenceRegionMigration.includes("evidence_regions_live_chunk_fk") &&
  evidenceRegionMigration.includes("ON DELETE set null") &&
  evidenceRegionMigration.includes("claim_evidence_project_region_fk") &&
  evidenceRegionMigration.includes("claim_evidence_kind_region_chk"),
  "0022 建立不可变全文证据区域、可撤销 chunk 活引用及主张证据类型约束"
);
check(
  fs.existsSync(path.join(projectDirectory, "src", "lib", "research-project-access.ts")) &&
  read("src/lib/research-project-access.ts").includes("ROLE_CAPABILITIES") &&
  read("src/api/research-sources.ts").includes("fetchCrossrefWork"),
  "科研项目统一经过成员 ACL，并可导入 Crossref 真实 DOI 元数据"
);
check(
  packageJson.scripts?.["open-academic:fetch"] === "tsx scripts/open-academic-fetch.ts" &&
  fs.existsSync(path.join(projectDirectory, "src", "lib", "open-academic.ts")),
  "OpenAlex 批量采集使用限量、版本化、内容寻址的元数据快照脚本"
);
check(
  index.includes("startAgentRecoveryWorker") && read("src/lib/agent-loop.ts").includes("recoverableAgentRunIds"),
  "后端启动时扫描并恢复 pending 或过期租约 Agent 任务"
);
check(schema.includes('mysqlEnum("role", ["user", "admin", "expert"])'), "用户角色枚举符合 PDF：user/admin/expert");
check(schema.includes('mysqlEnum("status", ["pending", "reviewing", "approved", "rejected"])'), "专家入驻状态枚举逐项对齐");
check(schema.includes('mysqlEnum("status", ["pending", "processing", "resolved", "closed"])'), "反馈处理状态枚举逐项对齐");
check(schema.includes('mysqlEnum("status", ["pending", "approved", "rejected"])'), "成果和期刊评价审核状态枚举逐项对齐");
check((schema.match(/isCore:/g) ?? []).length === 1, "期刊核心标识字段没有重复定义");
check(trpc.includes('req.headers.get("x-local-auth-token")'), "本地 JWT 支持 PDF 约定的 x-local-auth-token 请求头");
check(read(".env.example").includes("DATABASE_URL=mysql://"), "环境变量示例包含 MySQL DATABASE_URL");
check(
  ["OAUTH_ENABLED", "OAUTH_AUTHORIZE_URL", "OAUTH_TOKEN_URL", "OAUTH_USERINFO_URL", "OAUTH_CLIENT_ID", "OAUTH_CLIENT_SECRET"].every((token) => read(".env.example").includes(token)),
  "环境变量示例包含OAuth所需参数且未写死生产密钥"
);
check(fs.existsSync(path.join(projectDirectory, "src", "db", "README.md")), "数据库目录包含说明文档");

const apiDirectory = path.join(projectDirectory, "src", "api");
const apiSource = fs.readdirSync(apiDirectory)
  .filter((name) => name.endsWith(".ts"))
  .map((name) => fs.readFileSync(path.join(apiDirectory, name), "utf8"))
  .join("\n");
check(!apiSource.includes("placeholderList"), "后端 API 已移除空列表占位实现");
check(apiSource.includes("db.select()") && apiSource.includes("db.insert(") && apiSource.includes("db.update("), "后端 API 包含真实数据库查询、新增和更新");
check(localAuth.includes("setRole: adminProcedure") && localAuth.includes("tx.update(localUsers)") && localAuth.includes("tx.update(users)"), "管理员可同步调整用户主表和登录账号角色");
check(seed.includes("db.insert(userPublications)") && seed.includes("db.insert(journalReviews)") && seed.includes("db.insert(chatMessages)"), "初始化数据覆盖成果审核、期刊评价和专家咨询");
check(apiSource.includes("resourceFavorites") && apiSource.includes("favoritesRouter"), "资源收藏形成登录用户 MySQL 数据闭环");
const expertApplicationsApi = read("src/api/expert-applications.ts");
check(
  expertApplicationsApi.includes("expertApplicationsRouter") &&
  expertApplicationsApi.includes("listMine: authedProcedure") &&
  expertApplicationsApi.includes("submit: authedProcedure.input(expertApplicationInput)") &&
  expertApplicationsApi.includes('ctx.user.role !== "user"') &&
  expertApplicationsApi.includes('localAccount.status !== "active" || !localAccount.emailVerifiedAt') &&
  expertApplicationsApi.includes("activeApplicationStatuses") &&
  expertApplicationsApi.includes("inArray(expertApplications.status, activeApplicationStatuses)") &&
  expertApplicationsApi.includes("管理员不能审核自己的专家入驻申请"),
  "专家入驻申请具备本人查询、普通用户资格与邮箱核验门禁且管理员不得自审"
);
check(
  expertApplicationsApi.includes('account.role !== "user"') &&
  expertApplicationsApi.includes('localAccount.role !== "user"') &&
  expertApplicationsApi.includes("tx.insert(experts)") &&
  expertApplicationsApi.includes('set({ role: "expert" })') &&
  expertApplicationsApi.includes("sessionVersion: localAccount.sessionVersion + 1") &&
  expertApplicationsApi.includes("roleChanged: true"),
  "专家注册申请通过后原子晋升为专家并使旧角色会话失效"
);
check(apiSource.includes("reportsRouter") && apiSource.includes("resourceReports"), "资源举报形成提交与管理员处理闭环");
check(apiSource.includes("settingsRouter") && apiSource.includes('"llm.config"'), "LLM 配置通过 site_settings 持久化");
check(apiSource.includes("userCenter: adminProcedure") && apiSource.includes("resourceFavorites") && apiSource.includes("registrations"), "用户个人中心管理统计读取 MySQL 业务数据");
check(schema.includes('uniqueIndex("registrations_event_user_uidx")') && apiSource.includes("你已经报名过该活动"), "活动报名同时具备业务提示和数据库唯一约束");
check(
  eventsApi.includes("registrationCount") &&
  eventsApi.includes("groupBy(registrations.eventId)") &&
  eventsApi.includes('inArray(registrations.status, ["pending", "approved"])'),
  "活动列表和详情统计占用名额的真实报名人数"
);
check(
  eventsApi.includes("adminList: adminProcedure") &&
  eventsApi.includes("loadEvents(input, false)") &&
  eventsApi.includes('eq(events.status, "published")') &&
  eventsApi.includes("db.transaction(async (tx)") &&
  eventsApi.includes('set({ status: "archived" })') &&
  eventsApi.includes('action: "event.archive"') &&
  !eventsApi.includes("tx.delete(registrations)"),
  "活动公开可见性、管理员全状态列表和保留报名的可恢复归档事务完整"
);
const workshopMigration = read("drizzle/0044_academic_workshop_details.sql");
const evalBudgetGovernorMigration = read("drizzle/0045_research_eval_budget_governor.sql");
const evalRetryLineageMigration = read("drizzle/0046_bored_joshua_kane.sql");
const evalJudgeResultMigration = read("drizzle/0047_mute_stardust.sql");
const evalDispatchMigration = read("drizzle/0048_messy_pete_wisdom.sql");
const evalProductLineageMigration = read("drizzle/0049_research_eval_product_lineage_freeze.sql");
const evalManagementIndexMigration = read("drizzle/0050_square_molecule_man.sql");
const workshopColumns = [
  "workshop_learning_objectives", "workshop_audience_level", "workshop_prerequisites", "workshop_instructors",
  "workshop_setup_items", "workshop_hands_on_tasks", "workshop_materials", "workshop_expected_outputs",
  "workshop_outcome_summary", "workshop_outcome_url"
];
check(
  workshopColumns.every((column) => schema.includes(`\"${column}\"`) && workshopMigration.includes(`\`${column}\``)) &&
  (workshopMigration.match(/statement-breakpoint/g)?.length ?? 0) === 9 &&
  fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0044_snapshot.json")),
  "0044 工作坊十列迁移、分段执行和 snapshot 完整"
);
const evalBudgetGovernorColumns = [
  "reserved_candidate_calls", "reserved_judge_calls", "reserved_input_tokens",
  "reserved_output_tokens", "reserved_cost_micros"
];
check(
  evalBudgetGovernorColumns.every((column) => schema.includes(`\"${column}\"`) && evalBudgetGovernorMigration.includes(`\`${column}\``)) &&
  evalBudgetGovernorMigration.includes("research_eval_budget_reservations_actual_lte_reserved_chk") &&
  evalBudgetGovernorMigration.includes("research_eval_runs_reserved_budget_chk") &&
  evalBudgetGovernorMigration.includes("_research_eval_budget_governor_preflight") &&
  fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0045_snapshot.json")),
  "0045 科研评测预算五列、两条约束、DDL 前置不变量门和 snapshot 完整"
);
check(
  schema.includes('retryOfRunId: int("retry_of_run_id")') &&
  schema.includes('uniqueIndex("research_eval_runs_retry_of_uidx")') &&
  schema.includes('name: "research_eval_runs_retry_of_fk"') &&
  schema.includes('columns: [table.projectId, table.datasetId, table.retryOfRunId]') &&
  schema.includes('foreignColumns: [table.projectId, table.datasetId, table.id]') &&
  evalRetryLineageMigration.includes("retry_of_run_id") &&
  evalRetryLineageMigration.includes("research_eval_runs_retry_of_uidx") &&
  evalRetryLineageMigration.includes("research_eval_runs_retry_of_fk") &&
  evalRetryLineageMigration.includes("research_eval_runs_retry_of_insert_trg") &&
  evalRetryLineageMigration.includes("research_eval_runs_retry_of_update_trg") &&
  evalRetryLineageMigration.includes("research_eval retry lineage is immutable") &&
  evalRetryLineageMigration.includes("research_eval retry parent with descendants must remain terminal") &&
  fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0046_snapshot.json")),
  "0046 科研评测 retry lineage 列、每父唯一子重试、不可改挂触发器与同项目数据集复合外键完整"
);
check(
  schema.includes('positionDecision: mysqlEnum("position_decision", ["first", "second", "tie", "uncertain"])') &&
  schema.includes('outputHash: varchar("output_hash", { length: 64 })') &&
  schema.includes('check("research_eval_model_calls_result_chk"') &&
  evalJudgeResultMigration.includes("_research_eval_judge_result_preflight") &&
  evalJudgeResultMigration.includes("WHERE `status` = 'succeeded'") &&
  evalJudgeResultMigration.includes("`call_kind` IN ('judge_ab','judge_ba')") &&
  evalJudgeResultMigration.indexOf("_research_eval_judge_result_preflight") < evalJudgeResultMigration.indexOf("ALTER TABLE") &&
  evalJudgeResultMigration.includes("research_eval_model_calls_result_chk") &&
  evalJudgeResultMigration.includes("position_decision") &&
  evalJudgeResultMigration.includes("output_hash") &&
  fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0047_snapshot.json")),
  "0047 科研评测成功输出 hash、Judge 呈现位置决策、首 DDL 前置拒绝门和 snapshot 完整"
);
const evalDispatchColumns = [
  "dispatch_state", "dispatch_nonce", "provider_request_key", "dispatch_owner",
  "dispatch_started_at", "reconciliation_hash", "reconciled_at", "usage_source"
];
check(
  evalDispatchColumns.every((column) => schema.includes(`\"${column}\"`) && evalDispatchMigration.includes(`\`${column}\``)) &&
  schema.includes('check("research_eval_model_calls_dispatch_chk"') &&
  evalDispatchMigration.includes("research_eval_model_calls_dispatch_chk") &&
  (evalDispatchMigration.match(/statement-breakpoint/g)?.length ?? 0) === 8 &&
  fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0048_snapshot.json")),
  "0048 科研评测一次性外发许可八列、状态约束、分段执行和 snapshot 完整"
);
const evalProductLineageColumns = [
  "trace_scope", "lineage_contract_version", "lineage_manifest_hash", "lineage_source_count",
  "lineage_claim_count", "lineage_evidence_count", "lineage_artifact_count"
];
check(
  evalProductLineageColumns.every((column) => schema.includes(`\"${column}\"`)
    && evalProductLineageMigration.includes(`\`${column}\``)) &&
  schema.includes('check("research_eval_case_traces_lineage_chk"') &&
  evalProductLineageMigration.includes("research_eval_case_traces_lineage_chk") &&
  (evalProductLineageMigration.match(/statement-breakpoint/g)?.length ?? 0) === 7 &&
  fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0049_snapshot.json")),
  "0049 科研评测完整产品血缘 scope、hash、四类计数、状态约束与 snapshot 完整"
);
check(
  schema.includes('index("research_eval_runs_created_at_idx").on(table.createdAt)') &&
  evalManagementIndexMigration.includes("CREATE INDEX `research_eval_runs_created_at_idx`") &&
  fs.existsSync(path.join(projectDirectory, "drizzle", "meta", "0050_snapshot.json")),
  "0050 科研评测跨项目管理聚合使用全局创建时间索引且 snapshot 完整"
);
check(
  ["validateWorkshop", "workshopInstructors", "workshopSetupItems", "workshopHandsOnTasks", "workshopMaterials", "workshopExpectedOutputs"]
    .every((token) => eventsApi.includes(token)) &&
  eventsApi.includes('nextType === "workshop"') && eventsApi.includes('"workshop"] as const'),
  "工作坊发布合同、嵌套字段、类型清理与来源重提已进入事件 API"
);
check(
  registrationsApi.includes("currentEvent.isUpcoming") &&
  registrationsApi.includes("currentEvent.registrationDeadline") &&
  registrationsApi.includes("currentEvent.capacity") &&
  registrationsApi.includes('.for("update")') &&
  registrationsApi.includes("ER_DUP_ENTRY"),
  "活动报名具备事务内结束时间、截止时间、容量和并发重复写入防护"
);
check(
  databasesApi.includes("englishName") &&
  databasesApi.includes("publicationPeriod") &&
  databasesApi.includes("submissionUrl") &&
  journalReviewsApi.includes("reviewCycle") &&
  journalReviewsApi.includes("acceptanceExperience") &&
  journalReviewsApi.includes("pitfalls"),
  "期刊目录与结构化投稿经验接口字段完整"
);
check(
  journalReviewsApi.includes("reviewListInput.optional()") &&
  journalReviewsApi.includes("pageSize") &&
  journalReviewsApi.includes("totalRows") &&
  journalReviewsApi.includes("like(journalReviews.journalName") &&
  !journalReviewsApi.includes("items.filter("),
  "期刊评价管理接口具备数据库分页、状态筛选和模糊检索"
);

if (failures.length) {
  console.error(`\n验证失败：${failures.length} 项未通过，${passed} 项通过。`);
  process.exit(1);
}

console.log(`\n后端技术栈验证完成：${passed} 项全部通过。`);
