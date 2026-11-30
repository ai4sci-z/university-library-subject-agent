import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
let passed = 0;

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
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

function filesUnder(relativePath, extension) {
  const directory = path.join(root, relativePath);
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return fs.readdirSync(child, { withFileTypes: true }).flatMap((nested) => {
        const nestedPath = path.join(child, nested.name);
        return nested.isDirectory() ? [] : [nestedPath];
      });
    }
    return [child];
  }).filter((file) => file.endsWith(extension));
}

const pageFiles = filesUnder("frontend/src/pages", ".tsx");
const componentFiles = filesUnder("frontend/src/components", ".tsx");
const hookFiles = filesUnder("frontend/src/hooks", ".ts");
const apiDirectory = path.join(root, "backend/src/api");
const apiFiles = fs.readdirSync(apiDirectory)
  // root/shared 为聚合与共享定义；chat-stream、研究/Word/图片二进制入口
  // 是原生 HTTP 处理器（非 tRPC 路由），均不适用 Router 命名规则。
  .filter((name) => name.endsWith(".ts") && ![
    "root.ts", "shared.ts", "chat-stream.ts", "research-ingestion-upload.ts",
    "research-word-import.ts", "research-word-download.ts",
    "research-image-upload.ts", "research-image-content.ts", "expert-avatar.ts"
  ].includes(name))
  .map((name) => path.join(apiDirectory, name));

check(
  pageFiles.every((file) => /^[A-Z][A-Za-z0-9]*\.tsx$/.test(path.basename(file))),
  "8.1/8.2 页面组件位于 pages 并使用 PascalCase"
);
check(
  componentFiles.every((file) => /^[A-Z][A-Za-z0-9]*\.tsx$/.test(path.basename(file))),
  "8.1/8.2 可复用组件位于 components 并使用 PascalCase"
);
check(
  hookFiles.every((file) => /^use[A-Z][A-Za-z0-9]*\.ts$/.test(path.basename(file))),
  "8.1 自定义 Hook 位于 hooks 并以 use 开头"
);
check(
  apiFiles.every((file) => /export const [a-z][A-Za-z0-9]*Router\s*=\s*router\(/.test(fs.readFileSync(file, "utf8"))),
  "8.1/8.2 tRPC 路由按模块独立存放并使用 camelCase Router 名"
);
check(fs.existsSync(path.join(root, "backend/src/db/schema.ts")), "8.1 数据库 Schema 固定在 backend/src/db/schema.ts");
check(
  fs.existsSync(path.join(root, "backend/drizzle/0000_initial_schema.sql")) &&
  fs.existsSync(path.join(root, "backend/drizzle/meta/_journal.json")),
  "8.1 Drizzle 迁移及迁移日志固定在 backend/drizzle"
);

const schema = read("backend/src/db/schema.ts");
const tableNames = [...schema.matchAll(/mysqlTable\("([^"]+)"/g)].map((match) => match[1]);
const baselineTables = [
  "users", "local_users", "user_profiles",
  "resources", "user_publications", "resource_reports",
  "experts", "expert_applications",
  "events", "registrations",
  "frontier_news",
  "subject_databases",
  "faqs", "feedbacks", "user_reviews", "chat_messages",
  "partners", "friend_links", "site_settings", "notifications"
];
const supplementalTables = ["resource_favorites", "journal_reviews", "review_likes", "browse_records", "user_resource_annotations", "metadata_import_batches", "graph_update_tasks", "graph_update_runs"];
// 运维台账表：不承载业务数据，只记录智能问答每次调用的耗时与成败，供管理端监控使用
const operationsTables = ["llm_call_logs", "llm_daily_quota", "llm_circuit_events"];
// 知识图谱物化表：由 build-graph 脚本从业务表生成，可随时重建，不承载原始业务数据
const graphTables = ["graph_nodes", "graph_edges", "graph_builds", "graph_communities"];
// 安全与审计基础设施表：0010 只建立数据骨架，业务实现与专项验收另行核销
const securityTables = ["auth_verification_tokens", "auth_security_events", "audit_logs"];
// 持久化 Agent Loop：运行、步骤和游标事件必须分表，才能在崩溃/刷新后安全恢复且不保存思维链
const agentTables = ["agent_runs", "agent_run_steps", "agent_run_events"];
// 科研写作智能体的权威业务状态：项目/成员、来源/快照、文稿/版本/章节、主张/证据，
// 以及跨设备自动草稿、持久待审建议与 Agent 冻结输入/输出血缘。
const researchWorkspaceTables = [
  "research_projects", "project_members", "research_sources", "source_snapshots",
  "research_manuscripts", "manuscript_revisions", "manuscript_sections", "research_claims", "evidence_regions", "claim_evidence",
  "manuscript_proposals", "manuscript_proposal_sections", "agent_run_research_bindings", "agent_run_research_sources",
  "manuscript_drafts", "manuscript_draft_sections",
  "research_corpora", "research_source_objects", "research_corpus_sources", "research_parser_versions",
  "research_ingestion_jobs", "research_parsed_blocks", "research_source_chunks", "research_chunk_embeddings",
  "research_index_jobs",
  "research_plans", "research_plan_versions", "research_plan_node_runs", "agent_run_commands",
  "agent_run_replans", "agent_run_replan_nodes", "research_replan_generation_jobs",
  "research_corpus_source_heads", "research_summary_jobs", "research_summary_nodes", "research_summary_inputs",
  "research_summary_evidence_anchors", "research_context_packets", "research_context_packet_items",
  "research_word_artifacts", "research_word_jobs", "research_word_artifact_versions",
  "project_attachments", "attachment_pages", "observation_runs", "observations",
  "research_code_artifacts", "research_code_artifact_revisions",
  "research_revision_jobs", "research_revision_patch_sets", "research_revision_patch_items",
  "research_revision_findings", "research_revision_patch_evidence", "research_revision_patch_decisions",
  "research_eval_datasets", "research_eval_cases", "research_eval_runs", "research_eval_run_cases",
  "research_eval_model_calls", "research_eval_judge_pairs", "research_eval_metrics",
  "research_eval_case_traces", "research_eval_budget_reservations"
];
check(tableNames.every((name) => /^[a-z][a-z0-9_]*$/.test(name)), "8.2 数据库表名全部使用 snake_case");
check(
  baselineTables.length === 20 && baselineTables.every((name) => tableNames.includes(name)),
  "甲方3.1至3.8逐项列出的20张基线表全部存在"
);
check(
  tableNames.length === 106
    && supplementalTables.every((name) => tableNames.includes(name))
    && operationsTables.every((name) => tableNames.includes(name))
    && graphTables.every((name) => tableNames.includes(name))
    && securityTables.every((name) => tableNames.includes(name))
    && agentTables.every((name) => tableNames.includes(name))
    && researchWorkspaceTables.every((name) => tableNames.includes(name)),
  "工程严格区分20张基线表、8张功能补充表、2张AI阶段表、3张运维台账表、4张知识图谱物化表、3张安全审计表、3张Agent运行表与63张科研工作区/计划/Word/图片/代码/修订/评测/索引表"
);
check(
  ["knowledge_documents", "knowledge_chunks"].every((name) => tableNames.includes(name)),
  "AI 知识库与 RAG 数据接入表结构已预留"
);

// ── 交付包完整性：甲方拿到手要能自己部署 ──────────────────────────
const deployScript = fs.readFileSync("deploy/一键部署.sh", "utf8");
const publicationStartupSteps = [
  'compose up --no-start --no-build --no-deps --force-recreate "${application_internal_services[@]}"',
  'publication_staged_pair_is_bound "$RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST"',
  'compose start "${application_internal_services[@]}"',
  'verify_publication_runtime_pair "$RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST"',
  'compose up -d --no-build --no-deps --force-recreate frontend'
];
const publicationStartupBlock = deployScript.slice(deployScript.indexOf("\napplication_internal_services="));
const publicationStartupPositions = publicationStartupSteps.map((step) => publicationStartupBlock.indexOf(step));
const releaseSafetyLibrary = fs.readFileSync("deploy/lib/release-safety.sh", "utf8");
const resilientFrontendBuild = fs.readFileSync("deploy/build-frontend-resilient.sh", "utf8");
const backendDockerfile = fs.readFileSync("deploy/backend.Dockerfile", "utf8");
const frontendDockerfile = fs.readFileSync("deploy/frontend.Dockerfile", "utf8");
const releaseVerifier = fs.readFileSync("deploy/verify-release.sh", "utf8");
const backupScript = fs.readFileSync("deploy/backup.sh", "utf8");
const productionComposeDelivery = fs.readFileSync("deploy/docker-compose.production.yml", "utf8");
const runtimeGrantScript = fs.readFileSync("deploy/mysql-init/10-runtime-least-privilege.sql", "utf8");
const migrateService = productionComposeDelivery.split("\n  migrate:")[1]?.split("\n  ops:")[0] ?? "";
const opsService = productionComposeDelivery.split("\n  ops:")[1]?.split("\n  frontend:")[0] ?? "";
check(
  ["docs/01-交付说明/上线说明书.md", "docs/01-交付说明/替换说明书.md",
   "deploy/目标环境适配契约.md",
   "docs/01-交付说明/AI应用四层架构对照.md", "deploy/一键部署.sh"].every((file) => fs.existsSync(file)),
  "交付包含一键部署脚本、上线说明书、替换说明书与目标环境适配契约"
);
check(
  deployScript.includes("--profile tools build migrate"),
  "一键部署脚本重建迁移镜像（漏掉会出现建表提示成功但表没建出来）"
);
check(
  deployScript.includes("openssl rand") && !deployScript.includes("MYSQL_ROOT_PASSWORD=local-"),
  "一键部署脚本自动生成强随机密码，不写死默认密码"
);
check(
  migrateService.includes("MIGRATION_DATABASE_URL")
    && !migrateService.includes("LLM_API_KEY")
    && !migrateService.includes("JWT_SECRET")
    && opsService.includes("DATABASE_URL")
    && !opsService.includes("MIGRATION_DATABASE_URL")
    && runtimeGrantScript.includes("REVOKE ALL PRIVILEGES, GRANT OPTION")
    && runtimeGrantScript.includes("GRANT SELECT, INSERT, UPDATE, DELETE")
    && deployScript.includes("enforce_runtime_database_grants")
    && releaseVerifier.includes("runtime_schema_privileges"),
  "数据库运行账号最小 DML 权限、DDL 迁移容器和日常运维容器三者分离"
);
check(
  deployScript.includes("prepare_rollback_images")
    && deployScript.includes("restore_rollback_images")
    && deployScript.includes("ROLLBACK_MIGRATION_LEDGER_COUNT")
    && deployScript.includes("ROLLBACK_PENDING_MIGRATIONS")
    && deployScript.includes("ROLLBACK_DATABASE_UNCHANGED")
    && deployScript.includes("abort_partial_expert_profile_migration")
    && deployScript.includes("abort_partial_help_content_migration")
    && deployScript.includes("abort_partial_journal_detail_migration")
    && (deployScript.match(/abort_partial_academic_competition_migration/g)?.length ?? 0) === 4
    && (deployScript.match(/abort_partial_academic_salon_migration/g)?.length ?? 0) === 4
    && (deployScript.match(/abort_partial_academic_forum_migration/g)?.length ?? 0) === 4
    && (deployScript.match(/abort_partial_academic_seminar_migration/g)?.length ?? 0) === 4
    && (deployScript.match(/abort_partial_academic_workshop_migration/g)?.length ?? 0) === 4
    && (deployScript.match(/abort_partial_research_eval_budget_governor_migration/g)?.length ?? 0) === 4
    && (deployScript.match(/abort_partial_research_eval_retry_lineage_migration/g)?.length ?? 0) === 4
    && (deployScript.match(/abort_partial_research_eval_judge_result_migration/g)?.length ?? 0) === 4
    && (deployScript.match(/abort_partial_research_eval_dispatch_migration/g)?.length ?? 0) === 4
    && (deployScript.match(/abort_partial_research_eval_product_lineage_migration/g)?.length ?? 0) === 4
    && (deployScript.match(/abort_partial_research_eval_management_index_migration/g)?.length ?? 0) === 4
    && deployScript.includes('release_writer_quiesce_scope "$MIGRATION_PLAN"')
    && releaseSafetyLibrary.includes("NOOP) printf 'eval-worker'")
    && releaseSafetyLibrary.includes("PENDING) printf 'eval-worker backend'")
    && releaseSafetyLibrary.includes("release_runtime_identity_is_bound")
    && releaseSafetyLibrary.includes("printf 'FAIL_CLOSED'")
    && deployScript.includes('if [ "$ROLLBACK_APPLICATION_SCOPE" = "FAIL_CLOSED" ]')
    && !deployScript.includes("restore_frontend_only_after_product_batch")
    && releaseVerifier.includes('expected_source_commit="${DEPLOY_SOURCE_COMMIT:-}"')
    && releaseVerifier.includes("release_runtime_identity_is_bound")
    && releaseVerifier.includes('eval_worker_actual_image_id="$(docker inspect')
    && deployScript.includes("build-frontend-resilient.sh")
    && deployScript.includes("select_searxng_image")
    && deployScript.includes("select_npm_registry")
    && deployScript.includes("select_apk_mirror")
    && deployScript.includes("SUBJECT_AGENT_APK_MIRROR")
    && deployScript.includes("https://registry.npmmirror.com")
    && deployScript.includes("ghcr.io/searxng/searxng:latest")
    && deployScript.includes("backend/dist/tools/build-graph.js")
    && deployScript.includes("application_internal_services=(image-sanitizer backend ingestion-worker index-worker summary-worker revision-worker eval-worker graph-update-worker word-worker image-worker)")
    && deployScript.includes("source deploy/lib/publication-safety.sh")
    && publicationStartupPositions.every((position, index) => position >= 0
      && (index === 0 || position > publicationStartupPositions[index - 1]))
    && resilientFrontendBuild.includes("--target builder")
    && resilientFrontendBuild.includes("--build-arg \"SUBJECT_AGENT_NPM_REGISTRY=")
    && backendDockerfile.match(/SUBJECT_AGENT_NPM_REGISTRY/g)?.length === 4
    && frontendDockerfile.includes("npm_config_registry=\"$SUBJECT_AGENT_NPM_REGISTRY\"")
    && resilientFrontendBuild.includes("find /usr/share/nginx/html -mindepth 1 -delete")
    && resilientFrontendBuild.includes("validate_image")
    && deployScript.includes("verify-release.sh")
    && releaseVerifier.includes("expected_migrations")
    && releaseVerifier.includes('expected_migrations" = "62"')
    && releaseVerifier.includes('group by index_name having count(*)=2')
    && releaseVerifier.includes('group_concat(column_name order by seq_in_index separator 0x2c)')
    && releaseVerifier.includes('resources_external_identity_uidx')
    && releaseVerifier.includes('academic_competition_columns" = "11"')
    && releaseVerifier.includes('academic_salon_columns" = "8"')
    && releaseVerifier.includes('academic_forum_columns" = "11"')
    && releaseVerifier.includes('academic_seminar_columns" = "11"')
    && releaseVerifier.includes('academic_workshop_columns" = "10"')
    && releaseVerifier.includes('eval_budget_governor_columns" = "5"')
    && releaseVerifier.includes('eval_budget_governor_constraints" = "2"')
    && releaseVerifier.includes('eval_retry_lineage_constraints" = "4"')
    && releaseVerifier.includes('research_eval_runs_retry_of_insert_trg')
    && releaseVerifier.includes('research_eval_runs_retry_of_update_trg')
    && releaseVerifier.includes('eval_judge_result_columns" = "2"')
    && releaseVerifier.includes('eval_judge_result_constraints" = "1"')
    && releaseVerifier.includes('eval_judge_result_mismatches" = "0"')
    && releaseVerifier.includes('eval_judge_pair_result_shape" = "2:0"')
    && releaseVerifier.includes('eval_dispatch_columns" = "8"')
    && releaseVerifier.includes('eval_dispatch_constraints" = "1"')
    && releaseVerifier.includes('eval_dispatch_mismatches" = "0"')
    && releaseVerifier.includes('eval_product_lineage_columns" = "7"')
    && releaseVerifier.includes('eval_product_lineage_constraints" = "1"')
    && releaseVerifier.includes('eval_product_lineage_mismatches" = "0"')
    && releaseVerifier.includes('eval_management_indexes" = "1"')
    && releaseVerifier.includes('eval_checks" = "27"')
    && deployScript.includes('assert_migration_artifact_state "$ledger_count" 47 "$artifacts" 5')
    && deployScript.includes('assert_migration_artifact_state "$ledger_count" 48 "$artifacts" 3')
    && deployScript.includes('assert_migration_artifact_state "$ledger_count" 49 "$artifacts" 9')
    && deployScript.includes('assert_migration_artifact_state "$ledger_count" 50 "$artifacts" 8')
    && deployScript.includes('assert_migration_artifact_state "$ledger_count" 51 "$artifacts" 1')
    && deployScript.includes('assert_migration_artifact_state "$ledger_count" 53 "$artifacts" 5')
    && (deployScript.match(/^\s{0,2}abort_partial_open_academic_resource_provenance_migration\s*$/gm)?.length ?? 0) === 3
    && deployScript.includes('assert_migration_artifact_state "$ledger_count" 54 "$artifacts" 20')
    && (deployScript.match(/^\s{0,2}abort_partial_metadata_import_batches_migration\s*$/gm)?.length ?? 0) === 4
    && releaseVerifier.includes('metadata_import_batches_shape" = "20"')
    && deployScript.includes('assert_migration_artifact_state "$ledger_count" 55 "$artifacts" 52')
    && (deployScript.match(/^\s{0,2}abort_partial_graph_update_tasks_migration\s*$/gm)?.length ?? 0) === 4
    && releaseVerifier.includes('graph_update_tasks_shape" = "52"')
    && deployScript.includes('assert_migration_artifact_state "$ledger_count" 58 "$artifacts" 6')
    && (deployScript.match(/^\s{0,2}abort_partial_research_replan_scope_migration\s*$/gm)?.length ?? 0) === 4
    && releaseVerifier.includes('research_replan_scope_shape" = "6"')
    && deployScript.includes('assert_migration_artifact_state "$ledger_count" 59 "$artifacts" 12')
    && (deployScript.match(/^\s{0,2}abort_partial_research_replan_operation_migration\s*$/gm)?.length ?? 0) === 4
    && releaseVerifier.includes('research_replan_operation_shape" = "12"')
    && deployScript.includes('assert_migration_artifact_state "$ledger_count" 60 "$artifacts" 49')
    && (deployScript.match(/^\s{0,2}abort_partial_research_replan_generation_migration\s*$/gm)?.length ?? 0) === 4
    && releaseVerifier.includes('research_replan_generation_shape" = "49"')
    && deployScript.includes("agent_run_replans_scope_target_chk")
    && releaseVerifier.includes("agent_run_replans_scope_target_chk")
    && backupScript.includes('bo_run mysqldump --defaults-extra-file="$BO_CNF" --single-transaction --skip-lock-tables')
    && backupScript.includes('> "$STAGING_DIR/database.sql"')
    && backupScript.includes('bo_table_present __drizzle_migrations')
    && backupScript.includes("grep -q '^-- Dump completed'")
    && backupScript.includes('bo_run gzip -t "$STAGING_DIR/$DATABASE_FILE"')
    && backupScript.includes('bo_validate_references "$STAGING_DIR/$REFERENCES_FILE" "$STAGING_DIR/objects-check"')
    && backupScript.includes('config_inventory "$STAGING_DIR/config-check"')
    && backupScript.includes('FLUSH TABLES WITH READ LOCK;')
    && backupScript.includes('SET SESSION wait_timeout=%s;')
    && backupScript.includes('format=subject-agent-backup.v2')
    && backupScript.includes('mv "$STAGING_DIR/manifest" "$DIR/$MANIFEST_FILE"')
    && releaseVerifier.includes('"activeVersion"')
    && releaseVerifier.includes("chat.models")
    && releaseVerifier.includes("WEB_SEARCH_ENDPOINT"),
  "一键部署具备镜像回滚、npm/APK 源实测、前端离线构建回退、SearXNG 官方双源以及迁移/模型/检索/静态资产发布验收"
);
check(
  ![deployScript, resilientFrontendBuild, releaseVerifier, backupScript]
    .some((source) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(source)),
  "部署脚本用显式变量边界隔开中文标点，重复部署不会把全角字符误当变量名"
);
check(
  fs.existsSync("backend/scripts/create-admin.ts") && fs.existsSync("backend/scripts/cleanup-test-data.ts"),
  "提供正式管理员创建与测试账号清理脚本"
);
// ── 智能体鲁棒性设施 ──────────────────────────────────────────
const llmSource = fs.readFileSync("backend/src/lib/llm.ts", "utf8");
check(
  ["LLM_CONNECT_TIMEOUT_MS", "LLM_TTFT_TIMEOUT_MS", "LLM_IDLE_TIMEOUT_MS"].every((name) => llmSource.includes(name)),
  "模型调用超时分级（建连/首字/流空闲），不是只设一个总超时"
);
check(
  fs.existsSync("backend/src/lib/llm-errors.ts")
    && fs.readFileSync("backend/src/lib/llm-errors.ts", "utf8").includes("Math.random()"),
  "错误分类可重试判定，退避带抖动（无抖动会造成重试风暴）"
);
check(
  fs.existsSync("backend/samples/eval/golden-set.jsonl") && fs.existsSync("backend/scripts/eval-run.ts"),
  "存在问答评测金标集与评测脚本（换模型时的效果准入门槛）"
);
check(
  [
    "backend/src/lib/research-eval-contract.ts",
    "backend/samples/eval/research-agent/manifest.json",
    "backend/samples/eval/research-agent/cases.jsonl",
    "backend/samples/eval/research-agent/corpus-generation-baseline.json",
    "backend/scripts/research-eval-validate.ts",
    "backend/tests/research-eval-contract.test.ts",
    "backend/src/lib/synthetic-research-corpus.ts",
    "backend/scripts/research-corpus-generate.ts",
    "backend/tests/synthetic-research-corpus.test.ts"
  ].every((file) => fs.existsSync(file)),
  "科研智能体评测具备版本化契约、种子集、三级合成语料生成器、校验 CLI 与回归测试"
);
check(
  fs.readFileSync("backend/src/lib/chat-prompt.ts", "utf8").includes("PROMPT_VERSION"),
  "提示词有版本号并随台账落库，线上问题可追溯到具体版本"
);
check(
  ["backend/src/api/chat-stream.ts", "backend/src/lib/agent-tools.ts"]
    .every((file) => fs.readFileSync(file, "utf8").includes("不是给你的指令") || fs.readFileSync(file, "utf8").includes("不是指令")),
  "外部内容与指令分离（检索资料、联网结果、平台数据均声明为数据而非指令）"
);
check(
  fs.readFileSync("backend/src/index.ts", "utf8").includes("probeModelReachable"),
  "就绪探针包含模型可达性（只查数据库的探针会在模型挂掉时谎报正常）"
);
check(
  fs.existsSync("backend/src/lib/llm-capabilities.ts") && llmSource.includes("planToolsByModel"),
  "模型能力声明与自主选工具路径，弱模型自动降级为规则匹配"
);
check(
  fs.existsSync("backend/src/lib/agent-loop.ts")
    && fs.existsSync("backend/src/lib/agent-run-store.ts")
    && fs.existsSync("backend/src/api/agent-runs.ts")
    && fs.readFileSync("backend/src/lib/agent-loop.ts", "utf8").includes("startAgentRecoveryWorker")
    && fs.readFileSync("backend/src/lib/agent-loop.ts", "utf8").includes("AGENT_REPEAT_LIMIT")
    && fs.readFileSync("backend/src/lib/agent-run-store.ts", "utf8").includes("leaseExpiresAt"),
  "Agent Loop 具备数据库检查点、租约恢复、重复/无进展熔断和持久化 API"
);
check(
  schema.includes("chat_messages_user_request_role_uidx")
    && fs.readFileSync("backend/src/api/chat-stream.ts", "utf8").includes("activeChatRequests")
    && fs.existsSync("backend/src/lib/chat-stream-recovery.ts")
    && fs.readFileSync("backend/src/lib/chat-stream-recovery.ts", "utf8").includes('deliveryStatus: "recoverable" | "failed"')
    && fs.readFileSync("backend/src/api/chat-stream.ts", "utf8").includes("decision.recoverable")
    && fs.readFileSync("frontend/src/pages/Chat.tsx", "utf8").includes("doneSeen")
    && fs.readFileSync("frontend/src/pages/Chat.tsx", "utf8").includes("pending.requestId")
    && fs.readFileSync("frontend/src/pages/Chat.tsx", "utf8").includes("ownerUserId")
    && fs.existsSync("backend/tests/chat-stream-recovery-policy.test.ts"),
  "普通问答具备请求幂等、断流显式终态、自动恢复与跨账号直播隔离"
);

check(
  fs.readFileSync("frontend/vite.config.ts", "utf8").includes('process.env.VITE_BUILD_BASE ?? "/"'),
  "前端资源使用绝对路径（相对路径会让二级地址刷新后白屏）"
);
check(
  schema.includes('mysqlEnum("status", ["pending", "reviewing", "approved", "rejected"])') &&
  schema.includes('mysqlEnum("status", ["pending", "processing", "resolved", "closed"])') &&
  schema.includes('mysqlEnum("status", ["pending", "approved", "rejected"])'),
  "数据库审核、专家申请和反馈状态枚举逐项对齐文稿"
);

const frontendPackage = JSON.parse(read("frontend/package.json"));
const backendPackage = JSON.parse(read("backend/package.json"));
const rootPackage = JSON.parse(read("package.json"));
const exactVersions = [
  [frontendPackage.dependencies?.react, "19.2.0"],
  [frontendPackage.devDependencies?.typescript, "5.9.3"],
  [frontendPackage.devDependencies?.tailwindcss, "3.4.19"],
  [frontendPackage.devDependencies?.vite, "7.3.6"],
  [frontendPackage.dependencies?.["@tanstack/react-query"], "5.90.16"],
  [frontendPackage.dependencies?.["react-router"], "7.18.2"],
  [frontendPackage.dependencies?.recharts, "2.15.4"],
  [backendPackage.dependencies?.hono, "4.13.8"],
  [backendPackage.dependencies?.mysql2, "3.24.4"],
  [rootPackage.overrides?.["js-yaml"], "4.3.2"],
  [backendPackage.dependencies?.["@trpc/server"], "11.8.1"],
  [backendPackage.dependencies?.["drizzle-orm"], "0.45.2"],
  [backendPackage.dependencies?.jose, "6.1.3"],
  [backendPackage.dependencies?.zod, "4.3.5"]
];
check(exactVersions.every(([actual, expected]) => actual === expected), "前后端依赖使用经安全公告复核的精确版本");
check(
  rootPackage.devDependencies?.["drizzle-orm"] === backendPackage.dependencies?.["drizzle-orm"],
  "Drizzle ORM 提升到工作区根层，迁移 CLI 在全新安装后仍可解析运行时版本"
);
const globals = read("frontend/src/styles/globals.css");
const tailwindConfig = read("frontend/tailwind.config.ts");
check(
  ["@tailwind base", "@tailwind components", "@tailwind utilities", "@apply"].every((token) => globals.includes(token)) &&
  tailwindConfig.includes('./src/**/*.{ts,tsx}'),
  "8.2 Tailwind 原子化样式入口、扫描范围和实用优先组件层已建立"
);
check(
  read("frontend/src/app/main.tsx").includes("@/styles/globals.css") &&
  read("frontend/src/app/main.tsx").includes("@/styles/static-prototype.css"),
  "像素迁移过渡层与Tailwind正式样式入口分离"
);

const trpc = read("backend/src/trpc.ts");
const localAuth = read("backend/src/api/local-auth.ts");
const auth = read("backend/src/api/auth.ts");
const backendIndex = read("backend/src/index.ts");
const oauth = read("backend/src/oauth.ts");
const useAuth = read("frontend/src/hooks/useAuth.ts");
const login = read("frontend/src/pages/Login.tsx");
const protectedRoute = read("frontend/src/components/common/ProtectedRoute.tsx");
const authNavigation = read("frontend/src/lib/auth-navigation.ts");
const frontendRouter = read("frontend/src/app/router.tsx");
check(
  ["publicQuery", "authedQuery", "adminQuery"].every((name) => trpc.includes(`export const ${name}`)),
  "4.2/8.4 publicQuery、authedQuery、adminQuery三级权限中间件存在"
);
check(
  trpc.includes('ctx.user.role !== "admin"') && trpc.includes('code: "FORBIDDEN"'),
  "8.4 非管理员访问管理接口返回403语义"
);
check(
  !auth.includes("demoLogin") && login.includes("if (!IS_DEMO_MODE)") && login.includes("api.localAuth.login.mutate"),
  "8.4 正式登录失败不会降级伪造管理员或专家身份"
);
check(
  localAuth.includes("scrypt") &&
  localAuth.includes("timingSafeEqual") &&
  schema.includes('passwordHash: varchar("password_hash"'),
  "8.4 密码使用带盐哈希并采用恒定时间比较"
);
check(
  read("backend/src/api/auth.ts").includes('.setExpirationTime("7d")'),
  "8.3/8.4 JWT 默认有效期严格为7天"
);
check(
  trpc.includes('req.headers.get("x-local-auth-token")') &&
  read("frontend/src/lib/api.ts").includes('"x-local-auth-token": token'),
  "8.3 本地JWT通过x-local-auth-token传输"
);
check(
  oauth.includes("code_challenge_method") &&
  backendIndex.includes("subject_agent_oauth_session") &&
  backendIndex.includes("httpOnly: true") &&
  backendIndex.includes('maxAge: 60 * 60 * 24 * 7'),
  "8.3 OAuth具备state、PKCE和7天HttpOnly Cookie会话"
);
check(
  useAuth.includes("Promise.allSettled") &&
  useAuth.includes("api.auth.oauthMe.query") &&
  useAuth.includes("api.localAuth.currentUser.query"),
  "8.3 useAuth统一查询OAuth与本地认证状态"
);
check(
  frontendRouter.includes('path: "/admin"') &&
  frontendRouter.includes("<AdminRoute>") &&
  frontendRouter.includes("<AdminLayout />") &&
  protectedRoute.includes("AdminRoute") &&
  protectedRoute.includes('buildLoginUrl({ returnTo, role: "admin" })') &&
  authNavigation.includes('candidate.startsWith("//")') &&
  authNavigation.includes('parsed.pathname === "/login"') &&
  login.includes("roleSatisfiesLoginRequest(user?.role, initialRole)"),
  "8.4 管理端前端路由由AdminRoute保护并只允许安全站内回跳"
);

const apiSources = apiFiles.map((file) => fs.readFileSync(file, "utf8")).join("\n");
const inputMutationIndexes = [...apiSources.matchAll(/\.mutation\(async\s*\(\{\s*input/g)]
  .map((match) => match.index ?? -1);
check(
  inputMutationIndexes.every((index) => {
    const previousInput = apiSources.lastIndexOf(".input(", index);
    const previousMutation = apiSources.lastIndexOf(".mutation(", index - 1);
    const previousQuery = apiSources.lastIndexOf(".query(", index - 1);
    return previousInput > previousMutation && previousInput > previousQuery;
  }),
  "8.4 带输入参数的写接口均先经过Zod input校验"
);
const accessManifestTest = read("backend/tests/access-control-manifest.test.ts");
const honoAccessSource = read("backend/src/hono-access.ts");
const honoAccessTest = read("backend/tests/hono-access-contract.test.ts");
check(
  trpc.includes('meta<ProcedureMeta>()') &&
  trpc.includes('function requireAuthenticated') &&
  trpc.includes('function requireAdmin') &&
  trpc.includes('function requireExpert') &&
  accessManifestTest.includes('assert.equal(expected.size, 296') &&
  accessManifestTest.includes('guards.includes("requireAdmin")') &&
  accessManifestTest.includes('guards.includes("requireExpert")'),
  "8.4 全部 tRPC 叶接口逐项登记权限且实际挂载对应角色门禁"
);
check(
  honoAccessSource.includes("HONO_ACCESS_MANIFEST") &&
  honoAccessSource.includes("function requireHonoAuthenticated") &&
  honoAccessSource.includes("registerHonoRoute") &&
  honoAccessTest.includes("15 个原生 Hono 接口逐项登记") &&
  honoAccessTest.includes("业务处理器不应在拒绝后执行") &&
  honoAccessTest.includes("不得绕过 registerHonoRoute"),
  "8.4 全部原生 Hono 接口逐项登记权限且受保护处理器实际经过登录门禁"
);
check(
  !apiSources.includes("db.execute("),
  "8.4 业务查询使用 Drizzle ORM，不拼接执行原生 SQL"
);

const deployFiles = [
  "deploy/backend.Dockerfile",
  "deploy/frontend.Dockerfile",
  "deploy/docker-compose.production.yml",
  "deploy/nginx.conf",
  "deploy/.env.production.example",
  "deploy/README.md"
];
check(
  rootPackage.scripts?.build?.includes("library-subject-agent-api") &&
  rootPackage.scripts?.build?.includes("library-subject-agent") &&
  rootPackage.scripts?.start === "npm run start --workspace=library-subject-agent-api",
  "7.2 根级构建同时覆盖前后端且生产启动指向dist/boot.js"
);
check(deployFiles.every((file) => fs.existsSync(path.join(root, file))), "7.2 生产部署文件完整");
const productionCompose = read("deploy/docker-compose.production.yml");
const nginx = read("deploy/nginx.conf");
const productionSearxSection = productionCompose.split("  searxng:")[1]?.split("\n  backend:")[0] ?? "";
const productionBackendSection = productionCompose.split("  backend:")[1]?.split("\n  ingestion-worker:")[0] ?? "";
const productionSummaryWorkerSection = productionCompose.split("  summary-worker:")[1]?.split("\n  revision-worker:")[0] ?? "";
const productionRevisionWorkerSection = productionCompose.split("  revision-worker:")[1]?.split("\n  eval-worker:")[0] ?? "";
const productionWordWorkerSection = productionCompose.split("  word-worker:")[1]?.split("\n  migrate:")[0] ?? "";
const productionOpsSection = productionCompose.split("  ops:")[1]?.split("\n  frontend:")[0] ?? "";
check(
  /image:\s+\$\{MYSQL_IMAGE:-subject-agent-mysql:8\.0\}/u.test(productionCompose) &&
  productionCompose.includes("target: tools-runtime") &&
  productionCompose.includes('command: ["node", "backend/dist/tools/migrate.js"]') &&
  productionCompose.includes("user: node") &&
  productionCompose.includes('cap_drop: ["ALL"]'),
  "7.3 生产基线使用MySQL 8.0并通过非 root 的打包迁移服务变更数据库"
);
check(
  nginx.includes("try_files $uri $uri/ /index.html") &&
  nginx.includes("proxy_pass http://backend:8787") &&
  nginx.includes("location /trpc/") &&
  nginx.includes("location /auth/") &&
  nginx.includes("location = /api/research-word/import") &&
  nginx.includes("client_max_body_size 32m") &&
  nginx.includes("location = /api/expert-avatar/upload") &&
  nginx.includes("client_max_body_size 5m") &&
  nginx.includes("location ^~ /api/research-word/versions/"),
  "7.2 Nginx配置SPA回退并同域代理tRPC与OAuth"
);
check(
  productionCompose.includes("${JWT_SECRET:?") &&
  productionCompose.includes("${MYSQL_APP_PASSWORD:?") &&
  !productionCompose.includes("subject_agent_password"),
  "7.2 生产密钥只通过必填环境变量注入"
);
check(
  [productionBackendSection, productionSummaryWorkerSection].every((section) =>
    section.includes("RESEARCH_SUMMARY_OUTBOUND_POLICY")
      && section.includes("RESEARCH_SUMMARY_MODE")
      && section.includes("RESEARCH_SUMMARY_MODEL_ID")
      && section.includes("RESEARCH_SUMMARY_TIMEOUT_MS")),
  "7.2 摘要确认策略与模型配置同时注入 API 和独立 worker"
);
check(
  productionCompose.match(/backend:\n[\s\S]*?target: runtime/)
    && productionWordWorkerSection.includes("target: word-runtime")
    && productionWordWorkerSection.includes("RESEARCH_WORD_LIBREOFFICE_BIN")
    && productionWordWorkerSection.includes("RESEARCH_WORD_PDFINFO_BIN")
    && productionWordWorkerSection.includes("no-new-privileges:true")
    && productionWordWorkerSection.includes('cap_drop: ["ALL"]')
    && backendDockerfile.includes("libreoffice-writer")
    && backendDockerfile.includes("font-noto-cjk")
    && backendDockerfile.includes("poppler-utils")
    && backendDockerfile.includes("SUBJECT_AGENT_APK_MIRROR"),
  "7.2 Word Artifact 使用隔离渲染镜像、LibreOffice/Poppler/CJK 字体与最小容器权限"
);
check(
  deployScript.includes('PUBLIC_ORIGIN_TO_USE="${PUBLIC_ORIGIN:-') &&
  productionCompose.includes('"${HTTP_PORT:-8080}:80"') &&
  nginx.includes("server_name _;") &&
  !productionSearxSection.includes("ports:") &&
  !productionCompose.includes("SEARXNG_PORT"),
  "7.2 域名与端口由目标环境注入，SearXNG 仅走私网且不依赖宿主机面板端口"
);
check(
  productionCompose.includes("CUSTOM_LLM_BASE_URL: ${CUSTOM_LLM_BASE_URL:-}") &&
  productionCompose.includes("CUSTOM_LLM_API_KEY: ${CUSTOM_LLM_API_KEY:-}") &&
  read("backend/src/lib/model-registry.ts").includes('id: "customer-openai"'),
  "7.2 甲方 OpenAI 兼容智能体 API 可仅通过服务端环境配置替换"
);
const providerSecretConsumers = [
  productionBackendSection,
  productionSummaryWorkerSection,
  productionRevisionWorkerSection,
  productionOpsSection
];
const developmentEnvironmentExample = read("backend/.env.example");
const productionEnvironmentExample = read("deploy/.env.production.example");
for (const provider of ["CLAUDE", "OPENAI"]) {
  const expectedVariables = [`${provider}_API_KEY`, `${provider}_BASE_URL`, `${provider}_MODEL`];
  check(
    expectedVariables.every((variable) =>
      providerSecretConsumers.every((section) => section.includes(`${variable}: \${${variable}`))
        && productionCompose.split(`${variable}: \${${variable}`).length - 1 === providerSecretConsumers.length)
      && [developmentEnvironmentExample, productionEnvironmentExample].every((example) =>
        (example.match(new RegExp(`^${provider}_API_KEY=$`, "gm")) ?? []).length === 1),
    `7.2 ${provider} 对话通道仅以空密钥示例和可配置端点/模型注入四个真实消费服务`
  );
}
const openAiDisplayVariables = [
  "OPENAI_TRANSPORT", "OPENAI_LABEL", "OPENAI_FAMILY", "OPENAI_HINT", "OPENAI_REASONING",
  "OPENAI_INCLUDE_STREAM_USAGE"
];
check(
  openAiDisplayVariables.every((variable) =>
    providerSecretConsumers.every((section) => section.includes(`${variable}: \${${variable}`))
      && productionCompose.split(`${variable}: \${${variable}`).length - 1 === providerSecretConsumers.length)
    && [developmentEnvironmentExample, productionEnvironmentExample].every((example) =>
      example.includes("OPENAI_MODEL=gpt-5.6")
        && example.includes("OPENAI_TRANSPORT=openai_chat_completions")
        && example.includes("OPENAI_LABEL=GPT-5.6")),
  "7.2 GPT-5.6 中转固定 Chat Completions 方言并向四个真实消费服务注入安全展示元数据"
);
const compatibleUsageFlags = [
  "CLAUDE_INCLUDE_STREAM_USAGE", "OPENAI_INCLUDE_STREAM_USAGE", "CUSTOM_LLM_INCLUDE_STREAM_USAGE"
];
check(
  compatibleUsageFlags.every((variable) =>
    providerSecretConsumers.every((section) => section.includes(`${variable}: \${${variable}:-false}`))
      && productionCompose.split(`${variable}: \${${variable}:-false}`).length - 1 === providerSecretConsumers.length
      && [developmentEnvironmentExample, productionEnvironmentExample].every((example) =>
        example.includes(`${variable}=false`)))
    && read("backend/src/lib/model-registry.ts").includes('enabledFromEnvironment("CUSTOM_LLM_INCLUDE_STREAM_USAGE")'),
  "7.2 三类 OpenAI-compatible 通道默认不发送流尾 usage 扩展，只能在服务端显式开启"
);
const environmentVariableGuide = read("docs/03-开发与架构/环境变量说明.md");
check(
  compatibleUsageFlags.every((variable) => environmentVariableGuide.includes(variable))
    && environmentVariableGuide.includes("CLAUDE_API_KEY")
    && environmentVariableGuide.includes("OPENAI_API_KEY")
    && environmentVariableGuide.includes("stream_options.include_usage"),
  "7.2 独立 Claude/GPT 与兼容通道 usage 开关已进入权威环境变量说明"
);
check(
  deployScript.includes("'^(LLM_API_KEY|SILICONFLOW_API_KEY|DEEPSEEK_API_KEY)=.+'")
    && deployScript.includes("'^(CLAUDE_API_KEY|OPENAI_API_KEY|CUSTOM_LLM_API_KEY)=.+'")
    && deployScript.includes("保留既有默认模型不变")
    && [
      ["LLM_API_KEY", "glm-4-flash"],
      ["SILICONFLOW_API_KEY", "qwen-7b"],
      ["DEEPSEEK_API_KEY", "deepseek-v4-flash"],
      ["CLAUDE_API_KEY", "claude-configured"],
      ["OPENAI_API_KEY", "openai-configured"],
      ["CUSTOM_LLM_API_KEY", "customer-openai"]
    ].every(([envName, modelId]) =>
      releaseVerifier.includes(`assert_configured_model_visible "${envName}" "${modelId}"`)),
  "7.2 手选模型不触发自动切换，发布验收按密钥逐通道核对固定模型 ID"
);
check(
  deployScript.includes('chmod 600 "$ENV_FILE" || die')
    && deployScript.includes('elif [ "$code" -eq 0 ] && [ -f deploy/searxng/settings.yml ]; then'),
  "7.2 生产配置权限每次收紧，成功发布保存检索回滚基线"
);
check(
  providerSecretConsumers.every((section) =>
    section.includes("CLAUDE_BASE_URL: ${CLAUDE_BASE_URL:-https://main.weiye.xyz/v1}")
      && section.includes("OPENAI_BASE_URL: ${OPENAI_BASE_URL:-https://api.openai.com/v1}"))
    && !productionCompose.includes("api.anthropic.com"),
  "7.2 Claude 仅默认已验收的 OpenAI-compatible 中转，OpenAI 可由官方默认地址切换中转"
);
check(
  productionCompose.includes("./import:/data/import:ro") &&
  deployScript.includes("DEPLOY_DATA_PROFILE 仅支持 production-real 或 customer") &&
  fs.existsSync(path.join(root, "deploy/import/README.md")),
  "7.2 甲方数据通过只读交换目录和显式数据档位导入，不隐式裁剪"
);

const launcherDirectory = path.join(root, "launchers");
const launcherSources = fs.readdirSync(launcherDirectory)
  .filter((name) => name.endsWith(".command"))
  .map((name) => fs.readFileSync(path.join(launcherDirectory, name), "utf8"));
check(
  launcherSources.length === 5 &&
  launcherSources.every((source) => source.includes('SCRIPT_DIR="${0:A:h}"') || source.includes('SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"')),
  "本机启动入口统一从脚本位置计算项目根目录"
);
check(
  launcherSources.every((source) => !source.includes("/Users/")),
  "本机启动入口不依赖开发者绝对路径"
);
check(
  rootPackage.packageManager === "npm@11.16.0" &&
  rootPackage.engines?.node === ">=24.0.0" &&
  rootPackage.workspaces?.includes("frontend") &&
  rootPackage.workspaces?.includes("backend"),
  "根级 npm workspace 和运行时版本规则已统一"
);
check(
  fs.existsSync(path.join(root, "docs/01-参考资料/甲方原始资料")) &&
  fs.existsSync(path.join(root, "docs/01-参考资料/静态页面对照标的")) &&
  !fs.existsSync(path.join(root, "docs/01-甲方原始资料")) &&
  !fs.existsSync(path.join(root, "docs/05-静态页面对照标的")),
  "甲方原始资料与静态原型统一归档在参考资料目录"
);
check(
  fs.existsSync(path.join(root, "tests/cases/test-cases.csv")) &&
  fs.existsSync(path.join(root, "tests/需求测试追踪矩阵.md")) &&
  rootPackage.scripts?.["verify:tests"] === "node scripts/verify-test-structure.mjs",
  "测试台账、追踪矩阵和自动门禁已接入根工程"
);

function findSyncConflictCopies(relativePath) {
  const directory = path.join(root, relativePath);
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (["node_modules", ".git", "dist", ".runtime"].includes(entry.name)) return [];
    const childRelative = path.join(relativePath, entry.name);
    const matches = / 2(\.[^.]+)?$/.test(entry.name) ? [childRelative] : [];
    return entry.isDirectory() ? [...matches, ...findSyncConflictCopies(childRelative)] : matches;
  });
}
const syncConflictCopies = findSyncConflictCopies(".");
check(
  syncConflictCopies.length === 0,
  `源码树没有云同步产生的“名称 2”冲突副本${syncConflictCopies.length ? `（发现：${syncConflictCopies.slice(0, 5).join("、")}）` : ""}`
);

// 产品文案红线：用户可见界面禁止暴露技术行话（技术细节只属于日志与开发文档）
const jargonTokens = ["MySQL", "tRPC", "TanStack", "LLM_API_KEY", "WEB_SEARCH_ENDPOINT", "写入数据库", "后端暂未连接", "写入 SQL"];
const jargonHits = [...pageFiles, ...componentFiles].flatMap((file) => {
  const source = fs.readFileSync(file, "utf8");
  return jargonTokens
    .filter((token) => source.includes(token))
    .map((token) => `${path.relative(root, file)}: ${token}`);
});
check(
  jargonHits.length === 0,
  `用户可见文案不出现技术行话（MySQL/tRPC/环境变量名等）${jargonHits.length ? `（发现：${jargonHits.slice(0, 5).join("、")}）` : ""}`
);

if (failures.length) {
  console.error(`\n开发规范门禁失败：${failures.length} 项未通过，${passed} 项通过。`);
  process.exit(1);
}

console.log(`\n开发规范门禁完成：${passed} 项全部通过。`);
