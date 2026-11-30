#!/usr/bin/env bash
# 高校图书馆学科智能体平台 · 一键部署
#
# 在一台装好 Docker 的服务器上，把整套系统跑起来。
# 用法：把整个项目文件夹放到服务器上，进入项目根目录执行：
#     bash deploy/一键部署.sh
#
# 脚本会做这些事，每一步都会告诉你结果：
#   1. 检查 Docker 是否可用
#   2. 首次运行时自动生成数据库密码和登录密钥（强随机，不用你想）
#   3. 构建并启动数据库、缓存、检索、隔离图片清洗、后端、前端和八个 worker（十四个常驻服务）
#   4. 建表（含最容易被漏掉的迁移镜像重建）
#   5. 导入目标期刊数据并初始化图谱，不创建演示账号或演示内容
#   6. 执行数据库、模型选择器、联网检索与静态资产功能验收
#
# 脚本可以重复执行，不会重复建库、不会覆盖已有密码。

set -euo pipefail

cd "$(dirname "$0")/.."
source deploy/lib/release-safety.sh
source deploy/lib/publication-safety.sh
COMPOSE_FILE="${COMPOSE_FILE:-deploy/docker-compose.production.yml}"
ENV_FILE="${ENV_FILE:-deploy/.env.production}"
BACKEND_IMAGE_OVERRIDE="${BACKEND_IMAGE:-}"
FRONTEND_IMAGE_OVERRIDE="${FRONTEND_IMAGE:-}"
WORD_WORKER_IMAGE_OVERRIDE="${WORD_WORKER_IMAGE:-}"
IMAGE_SANITIZER_IMAGE_OVERRIDE="${IMAGE_SANITIZER_IMAGE:-}"
SEARXNG_IMAGE_OVERRIDE="${SEARXNG_IMAGE:-}"
MYSQL_IMAGE_OVERRIDE="${MYSQL_IMAGE:-}"
ROLLBACK_STATE_DIR="${ROLLBACK_STATE_DIR:-deploy/.release-state}"
CONTAINER_SECURITY_EVIDENCE_DIR="${CONTAINER_SECURITY_EVIDENCE_DIR:-$ROLLBACK_STATE_DIR/container-security}"
RELEASE_COMPOSE_FILE=""

say()  { printf "\n\033[1;34m▸ %s\033[0m\n" "$1"; }
ok()   { printf "  \033[0;32m✓\033[0m %s\n" "$1"; }
warn() { printf "  \033[0;33m!\033[0m %s\n" "$1"; }
die()  { printf "\n\033[0;31m✗ %s\033[0m\n\n" "$1" >&2; exit 1; }

compose() {
  local backup_env_file backup_compose_file
  local -a compose_files=(-f "$COMPOSE_FILE")
  if [ -n "${RELEASE_COMPOSE_FILE:-}" ]; then
    compose_files+=(-f "$RELEASE_COMPOSE_FILE")
  fi
  backup_env_file="$(cd "$(dirname "$ENV_FILE")" && printf '%s/%s' "$PWD" "$(basename "$ENV_FILE")")" || return 1
  backup_compose_file="$(cd "$(dirname "$COMPOSE_FILE")" && printf '%s/%s' "$PWD" "$(basename "$COMPOSE_FILE")")" || return 1
  BACKUP_ENV_FILE="$backup_env_file" BACKUP_COMPOSE_FILE="$backup_compose_file" \
    docker compose "${compose_files[@]}" --env-file "$ENV_FILE" "$@"
}

command -v flock >/dev/null 2>&1 || die "缺少 flock，无法保证部署互斥；已拒绝并发发布。"
acquire_release_lock "$ROLLBACK_STATE_DIR/deploy.lock" || die "检测到另一个发布进程正在运行，已拒绝并发部署。"

MIGRATION_BACKUP_REF="backup-data:latest"

migration_ledger_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select if(exists(select 1 from information_schema.tables where table_schema=database() and table_name=\"__drizzle_migrations\"),(select count(*) from __drizzle_migrations),0);"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

migration_ledger_count_strict() {
  local table_exists value
  table_exists="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name=\"__drizzle_migrations\";"' 2>/dev/null)" \
    || return 1
  table_exists="$(printf '%s' "$table_exists" | tr -d '[:space:]')"
  case "$table_exists" in
    0) printf '0'; return 0 ;;
    1) ;;
    *) return 1 ;;
  esac
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from __drizzle_migrations;"' 2>/dev/null)" \
    || return 1
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) return 1 ;; *) printf '%s' "$value" ;; esac
}

PRODUCT_BATCH_PROCESSING_POLICY="research-eval-product-trace-batch.zero-external.v1"

product_batch_run_count_strict() {
  local table_exists value
  table_exists="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name=\"research_eval_runs\";"' 2>/dev/null)" \
    || return 1
  table_exists="$(printf '%s' "$table_exists" | tr -d '[:space:]')"
  case "$table_exists" in
    0) printf '0'; return 0 ;;
    1) ;;
    *) return 1 ;;
  esac
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from research_eval_runs where processing_policy_version=\"$1\";"' sh "$PRODUCT_BATCH_PROCESSING_POLICY" 2>/dev/null)" \
    || return 1
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) return 1 ;; *) printf '%s' "$value" ;; esac
}

persist_release_source_commit_evidence() {
  local temp_source_commit
  mkdir -p "$ROLLBACK_STATE_DIR"
  temp_source_commit="$(mktemp "$ROLLBACK_STATE_DIR/.source-commit-current.XXXXXX")" || return 1
  if ! printf '%s\n' "$DEPLOY_SOURCE_COMMIT" > "$temp_source_commit" \
    || ! chmod 600 "$temp_source_commit" \
    || ! mv "$temp_source_commit" "$ROLLBACK_STATE_DIR/source-commit-current"; then
    rm -f "$temp_source_commit"
    return 1
  fi
}

persist_forward_fix_evidence() {
  local current_migration_ledger_count="$1" current_product_batch_run_count="$2" temp_evidence
  mkdir -p "$ROLLBACK_STATE_DIR"
  temp_evidence="$(mktemp "$ROLLBACK_STATE_DIR/.forward-fix-required.XXXXXX")" || return 1
  if ! {
    printf 'failed_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'scope=FAIL_CLOSED\n'
    printf 'deploy_source_commit=%s\n' "${DEPLOY_SOURCE_COMMIT:-unknown}"
    printf 'migration_head=%s\n' "${RESEARCH_EVAL_MIGRATION_HEAD:-unknown}"
    printf 'runtime_image_digest=%s\n' "${RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST:-unknown}"
    printf 'migration_ledger_before=%s\n' "${ROLLBACK_MIGRATION_LEDGER_COUNT:-unknown}"
    printf 'migration_ledger_current=%s\n' "${current_migration_ledger_count:-unknown}"
    printf 'product_batch_before=%s\n' "${ROLLBACK_PRODUCT_BATCH_RUN_COUNT:-unknown}"
    printf 'product_batch_current=%s\n' "${current_product_batch_run_count:-unknown}"
    printf 'publication_before=%s\n' "${ROLLBACK_PUBLICATION_BEFORE:-unknown}"
    printf 'publication_current=%s\n' "${ROLLBACK_PUBLICATION_CURRENT:-unknown}"
    printf 'publication_rollback_capability=%s\n' "${ROLLBACK_PUBLICATION_CAPABILITY:-unknown}"
    printf 'publication_rollback_image_id=%s\n' "${ROLLBACK_PUBLICATION_IMAGE_ID:-unknown}"
  } > "$temp_evidence" \
    || ! chmod 600 "$temp_evidence" \
    || ! mv "$temp_evidence" "$ROLLBACK_STATE_DIR/forward-fix-required"; then
    rm -f "$temp_evidence"
    return 1
  fi
}

enforce_runtime_database_grants() {
  local privilege_shape
  compose exec -T mysql sh -c \
    'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" subject_agent < /docker-entrypoint-initdb.d/10-runtime-least-privilege.sql' \
    >/dev/null 2>&1 || return 1
  privilege_shape="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select concat((select count(*) from information_schema.schema_privileges where grantee=\"'\''subject_agent'\''@'\''%'\''\" and table_schema=\"subject_agent\" and privilege_type in (\"SELECT\",\"INSERT\",\"UPDATE\",\"DELETE\")),\":\",(select count(*) from information_schema.schema_privileges where grantee=\"'\''subject_agent'\''@'\''%'\''\" and table_schema=\"subject_agent\"));"' 2>/dev/null)" \
    || return 1
  privilege_shape="$(printf '%s' "$privilege_shape" | tr -d '[:space:]')"
  [ "$privilege_shape" = "4:4" ]
}

partial_migration_die() {
  ROLLBACK_PREEXISTING_PARTIAL=1
  die "$1"
}

revision_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select (select count(*) from information_schema.tables where table_schema=database() and table_name in (\"research_revision_jobs\",\"research_revision_patch_sets\",\"research_revision_patch_items\",\"research_revision_findings\",\"research_revision_patch_evidence\",\"research_revision_patch_decisions\")) + (select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name=\"claim_evidence_project_id_uidx\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

eval_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name in (\"research_eval_datasets\",\"research_eval_cases\",\"research_eval_runs\",\"research_eval_run_cases\",\"research_eval_model_calls\",\"research_eval_judge_pairs\",\"research_eval_metrics\",\"research_eval_case_traces\",\"research_eval_budget_reservations\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_revision_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(revision_migration_artifact_count)"
  if [ "$ledger_count" -lt 30 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0029 半迁移（账本 ${ledger_count}/30，修订表/约束痕迹 ${artifacts}/7）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

abort_partial_eval_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(eval_migration_artifact_count)"
  if [ "$ledger_count" -lt 31 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0030 半迁移（账本 ${ledger_count}/31，评测账本表 ${artifacts}/9）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

academic_achievement_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select (select count(*) from information_schema.columns where table_schema=database() and ((table_name=\"resources\" and column_name in (\"resource_rights_status\",\"verified_at\")) or (table_name=\"user_publications\" and column_name in (\"subject\",\"doi\",\"published_resource_id\")))) + (select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name=\"user_publications_published_resource_uidx\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_academic_achievement_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(academic_achievement_migration_artifact_count)"
  if [ "$ledger_count" -lt 32 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0031 半迁移（账本 ${ledger_count}/32，学术成果公开闭环列/约束 ${artifacts}/6）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

textbook_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"resources\" and column_name in (\"isbn\",\"publisher\",\"edition\",\"educational_level\",\"table_of_contents\",\"catalog_url\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_textbook_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(textbook_migration_artifact_count)"
  if [ "$ledger_count" -lt 33 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0032 半迁移（账本 ${ledger_count}/33，教材专属字段 ${artifacts}/6）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

video_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"resources\" and column_name in (\"course_duration_minutes\",\"course_language\",\"course_level\",\"course_syllabus\",\"course_access_mode\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_video_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(video_migration_artifact_count)"
  if [ "$ledger_count" -lt 34 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0033 半迁移（账本 ${ledger_count}/34，网课视频专属字段 ${artifacts}/5）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

journal_navigation_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"subject_databases\" and column_name in (\"eissn\",\"journal_scope\",\"author_guidelines_url\",\"indexing_info\",\"open_access_policy\",\"metadata_verified_at\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_journal_navigation_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(journal_navigation_migration_artifact_count)"
  if [ "$ledger_count" -lt 35 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0034 半迁移（账本 ${ledger_count}/35，期刊导航专属字段 ${artifacts}/6）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

academic_event_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"co_organizer\",\"official_url\",\"notice_url\",\"materials_url\",\"registration_deadline\",\"agenda\",\"guests\",\"participation_notes\",\"fee_info\",\"contact_info\",\"change_notice\",\"metadata_verified_at\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_academic_event_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(academic_event_migration_artifact_count)"
  if [ "$ledger_count" -lt 36 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0035 半迁移（账本 ${ledger_count}/36，学术活动专属字段 ${artifacts}/12）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

frontier_detail_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"frontier_news\" and column_name in (\"author\",\"body\",\"highlights\",\"official_document_url\",\"document_number\",\"version_label\",\"issuing_body\",\"effective_at\",\"methodology\",\"data_sources\",\"related_event_title\",\"related_event_url\",\"correction_notice\",\"evidence_sources\",\"rights_note\",\"metadata_verified_at\",\"status\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_frontier_detail_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(frontier_detail_migration_artifact_count)"
  if [ "$ledger_count" -lt 37 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0036 半迁移（账本 ${ledger_count}/37，前沿动态五类专属字段 ${artifacts}/17）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

expert_profile_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"experts\" and column_name in (\"institution_homepage_url\",\"academic_homepage_url\",\"profile_source_name\",\"profile_source_url\",\"rights_note\",\"metadata_verified_at\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_expert_profile_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(expert_profile_migration_artifact_count)"
  if [ "$ledger_count" -lt 38 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0037 半迁移（账本 ${ledger_count}/38，专家主页与来源核验字段 ${artifacts}/6）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

help_content_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select (select count(*) from information_schema.columns where table_schema=database() and table_name=\"faqs\" and column_name in (\"summary\",\"steps\",\"source_name\",\"source_url\",\"related_questions\",\"rights_note\",\"reviewed_at\",\"updated_at\")) + (select count(*) from information_schema.statistics where table_schema=database() and table_name=\"faqs\" and index_name=\"faqs_category_published_sort_idx\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_help_content_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(help_content_migration_artifact_count)"
  if [ "$ledger_count" -lt 39 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0038 半迁移（账本 ${ledger_count}/39，帮助内容字段/索引 ${artifacts}/11）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

journal_detail_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"subject_databases\" and column_name in (\"journal_access_mode\",\"license_name\",\"license_url\",\"access_note\",\"latest_issue_label\",\"latest_issue_published_at\",\"latest_issue_url\",\"latest_issue_contents\",\"metadata_source_name\",\"metadata_source_url\",\"rights_note\",\"updated_at\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_journal_detail_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(journal_detail_migration_artifact_count)"
  if [ "$ledger_count" -lt 40 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0039 半迁移（账本 ${ledger_count}/40，期刊访问许可、最新期次与来源字段 ${artifacts}/12）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

academic_competition_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"competition_tracks\",\"eligibility\",\"team_rules\",\"competition_schedule\",\"submission_requirements\",\"judging_criteria\",\"awards\",\"appeal_process\",\"source_name\",\"source_url\",\"rights_note\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_academic_competition_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(academic_competition_migration_artifact_count)"
  if [ "$ledger_count" -lt 41 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0040 半迁移（账本 ${ledger_count}/41，学术竞赛专属字段与来源权利字段 ${artifacts}/11）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

academic_salon_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"salon_theme\",\"salon_facilitators\",\"salon_capacity_note\",\"salon_discussion_rules\",\"salon_pre_reading_items\",\"salon_discussion_prompts\",\"salon_exchange_record_summary\",\"salon_exchange_record_url\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_academic_salon_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(academic_salon_migration_artifact_count)"
  if [ "$ledger_count" -lt 42 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0041 半迁移（账本 ${ledger_count}/42，学术沙龙主题、引导、规则、预读、讨论与交流记录字段 ${artifacts}/8）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

academic_forum_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"forum_theme\",\"forum_keynote\",\"forum_moderators\",\"forum_speakers\",\"forum_sessions\",\"forum_audience\",\"forum_capacity_note\",\"forum_registration_notes\",\"forum_interaction_rules\",\"forum_resource_links\",\"forum_outcome_summary\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_academic_forum_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(academic_forum_migration_artifact_count)"
  if [ "$ledger_count" -lt 43 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0042 半迁移（账本 ${ledger_count}/43，学术论坛主题、主旨、主持、嘉宾、分论坛、参会、互动、资源与成果字段 ${artifacts}/11）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

academic_seminar_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"seminar_research_questions\",\"seminar_participation_mode\",\"seminar_participant_criteria\",\"seminar_contributors\",\"seminar_pre_reading_items\",\"seminar_agenda_items\",\"seminar_discussion_rules\",\"seminar_documentation_policy\",\"seminar_minutes_summary\",\"seminar_minutes_url\",\"seminar_consensus_items\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_academic_seminar_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(academic_seminar_migration_artifact_count)"
  if [ "$ledger_count" -lt 44 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0043 半迁移（账本 ${ledger_count}/44，学术研讨会研究问题、参与、贡献者、预读、议程、规则、纪要与共识字段 ${artifacts}/11）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

academic_workshop_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"workshop_learning_objectives\",\"workshop_audience_level\",\"workshop_prerequisites\",\"workshop_instructors\",\"workshop_setup_items\",\"workshop_hands_on_tasks\",\"workshop_materials\",\"workshop_expected_outputs\",\"workshop_outcome_summary\",\"workshop_outcome_url\");"' 2>/dev/null || true)"
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$value" ;; esac
}

abort_partial_academic_workshop_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count)"
  artifacts="$(academic_workshop_migration_artifact_count)"
  if [ "$ledger_count" -lt 45 ] && [ "$artifacts" -gt 0 ]; then
    partial_migration_die "检测到 0044 半迁移（账本 ${ledger_count}/45，工作坊学习目标、程度、先修、讲师、准备、动手任务、材料与成果字段 ${artifacts}/10）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
}

research_eval_budget_governor_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select (select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_runs\" and column_name in (\"reserved_candidate_calls\",\"reserved_judge_calls\",\"reserved_input_tokens\",\"reserved_output_tokens\",\"reserved_cost_micros\")) + (select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"research_eval_budget_reservations_actual_lte_reserved_chk\",\"research_eval_runs_reserved_budget_chk\"));"' 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) return 1 ;; *) printf '%s' "$value" ;; esac
}

assert_migration_artifact_state() {
  local ledger_count="$1" target="$2" artifacts="$3" expected="$4" label="$5"
  if [ "$ledger_count" -lt "$target" ] && [ "$artifacts" -ne 0 ]; then
    partial_migration_die "检测到 ${label} 半迁移（账本 ${ledger_count}/${target}，持久痕迹 ${artifacts}/${expected}）。MySQL DDL 不会随镜像回滚自动撤销；已停止重跑。请从迁移前备份 ${MIGRATION_BACKUP_REF} 恢复到隔离库核验后再处理生产库。"
  fi
  if [ "$ledger_count" -ge "$target" ] && [ "$artifacts" -ne "$expected" ]; then
    partial_migration_die "检测到 ${label} 账本与持久结构漂移（账本 ${ledger_count}/${target}，持久痕迹 ${artifacts}/${expected}）。为防旧应用误读不完整 schema，已 fail-closed 停止发布。"
  fi
}

abort_partial_research_eval_budget_governor_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0045 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(research_eval_budget_governor_migration_artifact_count)" || partial_migration_die "无法可信读取 0045 的具名列与约束，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 46 "$artifacts" 7 "0045 科研评测预算 governor"
}

research_eval_retry_lineage_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select (select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_runs\" and column_name=\"retry_of_run_id\") + (select count(*) from information_schema.statistics where table_schema=database() and table_name=\"research_eval_runs\" and index_name=\"research_eval_runs_retry_of_uidx\" and non_unique=0) + (select count(*) from information_schema.referential_constraints where constraint_schema=database() and constraint_name=\"research_eval_runs_retry_of_fk\") + (select count(*) from information_schema.triggers where trigger_schema=database() and event_object_table=\"research_eval_runs\" and trigger_name in (\"research_eval_runs_retry_of_insert_trg\",\"research_eval_runs_retry_of_update_trg\"));"' 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) return 1 ;; *) printf '%s' "$value" ;; esac
}

abort_partial_research_eval_retry_lineage_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0046 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(research_eval_retry_lineage_migration_artifact_count)" || partial_migration_die "无法可信读取 0046 的具名列与约束，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 47 "$artifacts" 5 "0046 科研评测 retry lineage"
}

research_eval_judge_result_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select (select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_model_calls\" and column_name in (\"position_decision\",\"output_hash\")) + (select count(*) from information_schema.table_constraints where table_schema=database() and table_name=\"research_eval_model_calls\" and constraint_name=\"research_eval_model_calls_result_chk\" and constraint_type=\"CHECK\");"' 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) return 1 ;; *) printf '%s' "$value" ;; esac
}

abort_partial_research_eval_judge_result_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0047 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(research_eval_judge_result_migration_artifact_count)" || partial_migration_die "无法可信读取 0047 的具名列与约束，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 48 "$artifacts" 3 "0047 科研评测 Judge 输出账本"
}

research_eval_dispatch_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select (select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_model_calls\" and column_name in (\"dispatch_state\",\"dispatch_nonce\",\"provider_request_key\",\"dispatch_owner\",\"dispatch_started_at\",\"reconciliation_hash\",\"reconciled_at\",\"usage_source\")) + (select count(*) from information_schema.table_constraints where table_schema=database() and table_name=\"research_eval_model_calls\" and constraint_name=\"research_eval_model_calls_dispatch_chk\" and constraint_type=\"CHECK\");"' 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) return 1 ;; *) printf '%s' "$value" ;; esac
}

abort_partial_research_eval_dispatch_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0048 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(research_eval_dispatch_migration_artifact_count)" || partial_migration_die "无法可信读取 0048 的具名列与约束，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 49 "$artifacts" 9 "0048 科研评测一次性外发许可账本"
}

research_eval_product_lineage_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select (select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_case_traces\" and column_name in (\"trace_scope\",\"lineage_contract_version\",\"lineage_manifest_hash\",\"lineage_source_count\",\"lineage_claim_count\",\"lineage_evidence_count\",\"lineage_artifact_count\")) + (select count(*) from information_schema.table_constraints where table_schema=database() and table_name=\"research_eval_case_traces\" and constraint_name=\"research_eval_case_traces_lineage_chk\" and constraint_type=\"CHECK\");"' 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) return 1 ;; *) printf '%s' "$value" ;; esac
}

abort_partial_research_eval_product_lineage_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0049 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(research_eval_product_lineage_migration_artifact_count)" || partial_migration_die "无法可信读取 0049 的具名列与约束，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 50 "$artifacts" 8 "0049 科研评测完整产品血缘冻结账本"
}

research_eval_management_index_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from information_schema.statistics where table_schema=database() and table_name=\"research_eval_runs\" and index_name=\"research_eval_runs_created_at_idx\" and column_name=\"created_at\" and seq_in_index=1;"' 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '[:space:]')"
  case "$value" in ''|*[!0-9]*) return 1 ;; *) printf '%s' "$value" ;; esac
}

abort_partial_research_eval_management_index_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0050 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(research_eval_management_index_migration_artifact_count)" || partial_migration_die "无法可信读取 0050 的具名索引，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 51 "$artifacts" 1 "0050 科研评测管理聚合索引账本"
}

open_academic_resource_provenance_migration_artifact_count() {
  local value
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select (select count(*) from information_schema.columns where table_schema=database() and table_name=\"resources\" and column_name in (\"external_provider\",\"external_record_id\",\"external_snapshot_hash\",\"external_retrieved_at\")) + (select count(*) from (select index_name from information_schema.statistics where table_schema=database() and table_name=\"resources\" and index_name=\"resources_external_identity_uidx\" and non_unique=0 group by index_name having count(*)=2 and group_concat(column_name order by seq_in_index separator 0x2c)=0x65787465726e616c5f70726f76696465722c65787465726e616c5f7265636f72645f6964) as external_identity_indexes);"' 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '\r')"
  case "$value" in [0-5]) printf '%s' "$value" ;; *) return 1 ;; esac
}

abort_partial_open_academic_resource_provenance_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0052 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(open_academic_resource_provenance_migration_artifact_count)" || partial_migration_die "无法可信读取 0052 外部资源血缘字段，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 53 "$artifacts" 5 "0052 OpenAlex 外部资源来源血缘"
}

metadata_import_batches_migration_artifact_count() {
  local value query
  # 1 table + 11 columns + 3 enforced checks + 2 exact foreign keys + 3 indexes.
  query="$(cat <<'SQL'
select
  (select count(*) from information_schema.tables where table_schema=database() and table_name='metadata_import_batches')
  + (select count(*) from information_schema.columns where table_schema=database() and table_name='metadata_import_batches' and (
    (column_name='id' and column_type='int' and is_nullable='NO' and extra='auto_increment')
    or (column_name='source_name' and column_type='varchar(160)' and is_nullable='NO')
    or (column_name='input_hash' and column_type='varchar(64)' and is_nullable='NO')
    or (column_name in ('rules','plan') and data_type='json' and is_nullable='NO')
    or (column_name='status' and column_type="enum('validated','invalid','applied')" and is_nullable='NO')
    or (column_name='parent_batch_id' and column_type='int' and is_nullable='YES')
    or (column_name='created_by' and column_type='bigint unsigned' and is_nullable='NO')
    or (column_name='created_at' and data_type='timestamp' and is_nullable='NO' and lower(column_default) in ('now()','current_timestamp','current_timestamp()'))
    or (column_name='applied_at' and data_type='datetime' and is_nullable='YES')
    or (column_name='result' and data_type='json' and is_nullable='YES')))
  + (select count(*) from information_schema.table_constraints where table_schema=database() and table_name='metadata_import_batches'
    and constraint_type='CHECK' and enforced='YES'
    and constraint_name in ('metadata_import_batches_hash_chk','metadata_import_batches_plan_size_chk','metadata_import_batches_state_chk'))
  + (select count(*) from information_schema.referential_constraints r
    join information_schema.key_column_usage k on k.constraint_schema=r.constraint_schema and k.table_name=r.table_name and k.constraint_name=r.constraint_name
    where r.constraint_schema=database() and r.table_name='metadata_import_batches' and r.delete_rule='RESTRICT' and r.update_rule='NO ACTION'
    and k.referenced_table_schema=database() and k.referenced_column_name='id' and k.ordinal_position=1
    and ((r.constraint_name='metadata_import_batches_parent_fk' and k.column_name='parent_batch_id' and k.referenced_table_name='metadata_import_batches')
      or (r.constraint_name='metadata_import_batches_created_by_users_id_fk' and k.column_name='created_by' and k.referenced_table_name='users')))
  + (select count(*) from (
    select index_name from information_schema.statistics where table_schema=database() and table_name='metadata_import_batches'
      and index_name in ('PRIMARY','metadata_import_batches_created_idx','metadata_import_batches_parent_idx')
    group by index_name having count(sub_part)=0 and min(is_visible)='YES' and (
      (index_name='PRIMARY' and max(non_unique)=0 and count(*)=1 and group_concat(column_name order by seq_in_index separator ',')='id')
      or (index_name='metadata_import_batches_created_idx' and min(non_unique)=1 and count(*)=2 and group_concat(column_name order by seq_in_index separator ',')='created_at,id')
      or (index_name='metadata_import_batches_parent_idx' and min(non_unique)=1 and count(*)=1 and group_concat(column_name order by seq_in_index separator ',')='parent_batch_id'))
  ) as metadata_import_indexes);
SQL
)"
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '\r')"
  case "$value" in [0-9]|1[0-9]|20) printf '%s' "$value" ;; *) return 1 ;; esac
}

abort_partial_metadata_import_batches_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0053 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(metadata_import_batches_migration_artifact_count)" || partial_migration_die "无法可信读取 0053 元数据导入批次表、列、约束与索引，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 54 "$artifacts" 20 "0053 元数据导入质量批次"
}

graph_update_tasks_migration_artifact_count() {
  local value query
  # 2 presence markers + 2 table shapes + 30 columns + 6 checks + 4 FKs + 8 indexes.
  # Presence remains nonzero even for a malformed table/view before ledger commit.
  query="$(cat <<'SQL'
select
  (select count(*) from information_schema.tables where table_schema=database() and table_name in ('graph_update_tasks','graph_update_runs'))
  + (select count(*) from information_schema.tables t where t.table_schema=database()
    and t.table_name in ('graph_update_tasks','graph_update_runs') and t.table_type='BASE TABLE' and t.engine='InnoDB'
    and (select count(*) from information_schema.columns c where c.table_schema=t.table_schema and c.table_name=t.table_name)
      = case t.table_name when 'graph_update_tasks' then 12 else 18 end)
  + (select count(*) from information_schema.columns c join (
    select 'graph_update_tasks' tbl, 'id' col, 'int' typ, 'NO' nullable, null def, 'auto_increment' ext, 1 pos
    union all select 'graph_update_tasks','name','varchar(120)','NO',null,'',2
    union all select 'graph_update_tasks','mode',"enum('full','incremental')",'NO',null,'',3
    union all select 'graph_update_tasks','trigger',"enum('manual','scheduled')",'NO',null,'',4
    union all select 'graph_update_tasks','run_at','datetime(3)','NO',null,'',5
    union all select 'graph_update_tasks','repeat_minutes','int','YES',null,'',6
    union all select 'graph_update_tasks','next_run_at','datetime(3)','YES',null,'',7
    union all select 'graph_update_tasks','enabled','tinyint(1)','NO','1','',8
    union all select 'graph_update_tasks','created_by','bigint unsigned','NO',null,'',9
    union all select 'graph_update_tasks','request_key','varchar(36)','NO',null,'',10
    union all select 'graph_update_tasks','request_hash','varchar(64)','NO',null,'',11
    union all select 'graph_update_tasks','created_at','timestamp','NO','current_timestamp()','default_generated',12
    union all select 'graph_update_runs','id','int','NO',null,'auto_increment',1
    union all select 'graph_update_runs','task_id','int','NO',null,'',2
    union all select 'graph_update_runs','requested_by','bigint unsigned','NO',null,'',3
    union all select 'graph_update_runs','trigger',"enum('manual','scheduled','retry')",'NO',null,'',4
    union all select 'graph_update_runs','scheduled_for','datetime(3)','NO',null,'',5
    union all select 'graph_update_runs','status',"enum('queued','running','succeeded','failed','cancelled')",'NO','queued','',6
    union all select 'graph_update_runs','retry_of_id','int','YES',null,'',7
    union all select 'graph_update_runs','retry_number','int','NO','0','',8
    union all select 'graph_update_runs','retry_request_key','varchar(36)','YES',null,'',9
    union all select 'graph_update_runs','attempts','int','NO','0','',10
    union all select 'graph_update_runs','lease_owner','varchar(36)','YES',null,'',11
    union all select 'graph_update_runs','lease_expires_at','datetime(3)','YES',null,'',12
    union all select 'graph_update_runs','started_at','datetime(3)','YES',null,'',13
    union all select 'graph_update_runs','finished_at','datetime(3)','YES',null,'',14
    union all select 'graph_update_runs','graph_version','int','YES',null,'',15
    union all select 'graph_update_runs','result','json','YES',null,'',16
    union all select 'graph_update_runs','error_code','varchar(40)','YES',null,'',17
    union all select 'graph_update_runs','created_at','timestamp','NO','current_timestamp()','default_generated',18
  ) e on e.tbl=c.table_name and e.col=c.column_name
    where c.table_schema=database() and binary c.column_type=binary e.typ and c.is_nullable=e.nullable
    and (binary case when c.column_name='created_at' and lower(c.column_default) in ('now()','current_timestamp','current_timestamp()')
      then 'current_timestamp()' else c.column_default end <=> binary e.def)
    and lower(c.extra)=e.ext and c.ordinal_position=e.pos)
  + (select count(*) from information_schema.table_constraints tc
    join information_schema.check_constraints cc on cc.constraint_schema=tc.constraint_schema and cc.constraint_name=tc.constraint_name
    join (
      select 'graph_update_tasks' tbl, 'graph_update_tasks_schedule_chk' name,
        "(((trigger='manual')and(repeat_minutesisnull)and(next_run_atisnull)and(enabled=0))or((trigger='scheduled')and((repeat_minutesisnull)or(repeat_minutesbetween15and10080))))" clause
      union all select 'graph_update_tasks','graph_update_tasks_hash_chk',"regexp_like(request_hash,'^[0-9a-f]{64}$')"
      union all select 'graph_update_runs','graph_update_runs_attempts_chk',"((attemptsbetween0and3)and(retry_numberbetween0and3))"
      union all select 'graph_update_runs','graph_update_runs_retry_chk',"(((trigger='retry')and(retry_of_idisnotnull)and(retry_request_keyisnotnull)and(retry_number>0))or((trigger<>'retry')and(retry_of_idisnull)and(retry_request_keyisnull)and(retry_number=0)))"
      union all select 'graph_update_runs','graph_update_runs_state_chk',"(((status='running')and(lease_ownerisnotnull)and(lease_expires_atisnotnull)and(started_atisnotnull)and(finished_atisnull))or((status='queued')and(lease_ownerisnull)and(lease_expires_atisnull)and(finished_atisnull))or((statusin('succeeded','failed','cancelled'))and(lease_ownerisnull)and(lease_expires_atisnull)and(finished_atisnotnull)))"
      union all select 'graph_update_runs','graph_update_runs_result_chk',"(((status='succeeded')and(resultisnotnull)and(graph_versionisnotnull)and(error_codeisnull))or((status<>'succeeded')and(resultisnull)))"
    ) e on e.tbl=tc.table_name and e.name=tc.constraint_name
    where tc.table_schema=database() and tc.constraint_type='CHECK' and tc.enforced='YES'
      and binary regexp_replace(replace(replace(replace(replace(cc.check_clause,'`',''),'_utf8mb4',''),'_utf8mb3',''),0x5c27,0x27),'[[:space:]]+','')=binary e.clause)
  + (select count(*) from information_schema.referential_constraints r
    join information_schema.key_column_usage k on k.constraint_schema=r.constraint_schema and k.table_name=r.table_name and k.constraint_name=r.constraint_name
    where r.constraint_schema=database() and r.delete_rule='RESTRICT' and r.update_rule='NO ACTION'
      and r.unique_constraint_schema=database() and r.unique_constraint_name='PRIMARY'
      and k.referenced_table_schema=database() and k.referenced_column_name='id' and k.ordinal_position=1
      and (select count(*) from information_schema.key_column_usage all_k where all_k.constraint_schema=r.constraint_schema
        and all_k.table_name=r.table_name and all_k.constraint_name=r.constraint_name)=1
      and ((r.table_name='graph_update_tasks' and r.constraint_name='graph_update_tasks_created_by_users_id_fk' and k.column_name='created_by' and k.referenced_table_name='users')
        or (r.table_name='graph_update_runs' and r.constraint_name='graph_update_runs_task_id_graph_update_tasks_id_fk' and k.column_name='task_id' and k.referenced_table_name='graph_update_tasks')
        or (r.table_name='graph_update_runs' and r.constraint_name='graph_update_runs_requested_by_users_id_fk' and k.column_name='requested_by' and k.referenced_table_name='users')
        or (r.table_name='graph_update_runs' and r.constraint_name='graph_update_runs_retry_fk' and k.column_name='retry_of_id' and k.referenced_table_name='graph_update_runs')))
  + (select count(*) from (
    select table_name,index_name from information_schema.statistics
    where table_schema=database() and table_name in ('graph_update_tasks','graph_update_runs')
    group by table_name,index_name having count(sub_part)=0 and count(expression)=0 and min(is_visible)='YES'
      and min(index_type)='BTREE' and max(collation)='A' and (
        (index_name='PRIMARY' and max(non_unique)=0 and count(*)=1 and group_concat(column_name order by seq_in_index)='id')
        or (table_name='graph_update_tasks' and index_name='graph_update_tasks_request_uidx' and max(non_unique)=0 and count(*)=2 and group_concat(column_name order by seq_in_index)='created_by,request_key')
        or (table_name='graph_update_tasks' and index_name='graph_update_tasks_due_idx' and min(non_unique)=1 and count(*)=3 and group_concat(column_name order by seq_in_index)='enabled,next_run_at,id')
        or (table_name='graph_update_runs' and index_name='graph_update_runs_slot_uidx' and max(non_unique)=0 and count(*)=3 and group_concat(column_name order by seq_in_index)='task_id,scheduled_for,retry_number')
        or (table_name='graph_update_runs' and index_name='graph_update_runs_retry_uidx' and max(non_unique)=0 and count(*)=1 and group_concat(column_name order by seq_in_index)='retry_of_id')
        or (table_name='graph_update_runs' and index_name='graph_update_runs_queue_idx' and min(non_unique)=1 and count(*)=3 and group_concat(column_name order by seq_in_index)='status,scheduled_for,lease_expires_at')
        or (table_name='graph_update_runs' and index_name='graph_update_runs_task_idx' and min(non_unique)=1 and count(*)=2 and group_concat(column_name order by seq_in_index)='task_id,id'))
  ) as graph_update_indexes);
SQL
)"
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '\r')"
  case "$value" in [0-9]|[1-4][0-9]|5[0-2]) printf '%s' "$value" ;; *) return 1 ;; esac
}

abort_partial_graph_update_tasks_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0054 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(graph_update_tasks_migration_artifact_count)" || partial_migration_die "无法可信读取 0054 图谱更新任务表、列、约束与索引，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 55 "$artifacts" 52 "0054 图谱定时与手动更新"
}

# Presence is counted separately so malformed pre-ledger DDL cannot look absent.
research_index_jobs_migration_artifact_count() {
  local value query
  query="$(cat <<'SQL'
select
  (select count(*) from information_schema.tables where table_schema=database() and table_name='research_index_jobs')
  + (select count(*) from information_schema.tables t where t.table_schema=database()
    and t.table_name='research_index_jobs' and t.table_type='BASE TABLE' and t.engine='InnoDB'
    and (select count(*) from information_schema.columns c where c.table_schema=t.table_schema and c.table_name=t.table_name)=25)
  + (select count(*) from information_schema.columns c join (
    select 'id' col, 'int' typ, 'NO' nullable, null def, 'auto_increment' ext, 1 pos
    union all select 'public_id','varchar(36)','NO',null,'',2
    union all select 'project_id','int','NO',null,'',3
    union all select 'corpus_id','int','NO',null,'',4
    union all select 'ingestion_job_id','int','NO',null,'',5
    union all select 'created_by','int','NO',null,'',6
    union all select 'request_key','varchar(64)','NO',null,'',7
    union all select 'config_hash','varchar(64)','NO',null,'',8
    union all select 'active_key','varchar(100)','YES',null,'',9
    union all select 'status',"enum('queued','running','completed','failed','cancelled')",'NO','queued','',10
    union all select 'version','int','NO','1','',11
    union all select 'attempt','int','NO','0','',12
    union all select 'cursor_chunk_id','int','NO','0','',13
    union all select 'total_chunks','int','NO','0','',14
    union all select 'processed_chunks','int','NO','0','',15
    union all select 'embedded_chunks','int','NO','0','',16
    union all select 'reused_chunks','int','NO','0','',17
    union all select 'failed_chunks','int','NO','0','',18
    union all select 'lease_owner','varchar(80)','YES',null,'',19
    union all select 'lease_expires_at','datetime','YES',null,'',20
    union all select 'error_code','varchar(80)','YES',null,'',21
    union all select 'started_at','datetime','YES',null,'',22
    union all select 'completed_at','datetime','YES',null,'',23
    union all select 'created_at','timestamp','NO','current_timestamp()','default_generated',24
    union all select 'updated_at','timestamp','NO','current_timestamp()','default_generated on update current_timestamp()',25
  ) e on e.col=c.column_name
    where c.table_schema=database() and c.table_name='research_index_jobs'
    and binary c.column_type=binary e.typ and c.is_nullable=e.nullable
    and (binary case when c.column_name in ('created_at','updated_at')
      and lower(c.column_default) in ('now()','current_timestamp','current_timestamp()')
      then 'current_timestamp()' else c.column_default end <=> binary e.def)
    and (case when c.column_name='updated_at' and lower(c.extra)='default_generated on update current_timestamp'
      then 'default_generated on update current_timestamp()' else lower(c.extra) end)=e.ext and c.ordinal_position=e.pos)
  + (select count(*) from (
    select r.constraint_name from information_schema.referential_constraints r
    join information_schema.key_column_usage k on k.constraint_schema=r.constraint_schema
      and k.table_name=r.table_name and k.constraint_name=r.constraint_name
    where r.constraint_schema=database() and r.table_name='research_index_jobs'
      and r.delete_rule='RESTRICT' and r.update_rule='NO ACTION' and r.unique_constraint_schema=database()
    group by r.constraint_name
    having count(*)=2 and min(k.referenced_table_schema)=database() and max(k.referenced_table_schema)=database()
      and group_concat(k.referenced_column_name order by k.ordinal_position)='project_id,id'
      and group_concat(k.position_in_unique_constraint order by k.ordinal_position)='1,2'
      and (
        (r.constraint_name='research_index_jobs_ingestion_fk'
          and min(r.unique_constraint_name)='research_ingestion_jobs_project_id_uidx'
          and max(r.unique_constraint_name)='research_ingestion_jobs_project_id_uidx'
          and min(k.referenced_table_name)='research_ingestion_jobs' and max(k.referenced_table_name)='research_ingestion_jobs'
          and group_concat(k.column_name order by k.ordinal_position)='project_id,ingestion_job_id')
        or (r.constraint_name='research_index_jobs_corpus_fk'
          and min(r.unique_constraint_name)='research_corpora_project_id_uidx'
          and max(r.unique_constraint_name)='research_corpora_project_id_uidx'
          and min(k.referenced_table_name)='research_corpora' and max(k.referenced_table_name)='research_corpora'
          and group_concat(k.column_name order by k.ordinal_position)='project_id,corpus_id'))
  ) as research_index_foreign_keys)
  + (select count(*) from (
    select index_name from information_schema.statistics
    where table_schema=database() and table_name='research_index_jobs'
    group by index_name having count(sub_part)=0 and count(expression)=0 and min(is_visible)='YES'
      and min(index_type)='BTREE' and max(collation)='A' and (
        (index_name='PRIMARY' and max(non_unique)=0 and count(*)=1 and group_concat(column_name order by seq_in_index)='id')
        or (index_name='research_index_jobs_public_uidx' and max(non_unique)=0 and count(*)=1 and group_concat(column_name order by seq_in_index)='public_id')
        or (index_name='research_index_jobs_request_uidx' and max(non_unique)=0 and count(*)=3 and group_concat(column_name order by seq_in_index)='ingestion_job_id,created_by,request_key')
        or (index_name='research_index_jobs_active_uidx' and max(non_unique)=0 and count(*)=1 and group_concat(column_name order by seq_in_index)='active_key')
        or (index_name='research_index_jobs_claim_idx' and min(non_unique)=1 and count(*)=3 and group_concat(column_name order by seq_in_index)='status,lease_expires_at,id')
        or (index_name='research_index_jobs_corpus_idx' and min(non_unique)=1 and count(*)=3 and group_concat(column_name order by seq_in_index)='project_id,corpus_id,id'))
  ) as research_index_indexes);
SQL
)"
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '\r')"
  case "$value" in [0-9]|[12][0-9]|3[0-5]) printf '%s' "$value" ;; *) return 1 ;; esac
}

research_embedding_space_migration_artifact_count() {
  local value query
  query="$(cat <<'SQL'
select
  (select count(*) from information_schema.columns where table_schema=database()
    and table_name='research_chunk_embeddings' and column_name='space_hash')
  + (select count(*) from information_schema.columns where table_schema=database()
    and table_name='research_chunk_embeddings' and column_name='space_hash'
    and binary column_type=binary 'varchar(64)' and is_nullable='YES'
    and column_default is null and extra='' and generation_expression='');
SQL
)"
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '\r')"
  case "$value" in 0|1|2) printf '%s' "$value" ;; *) return 1 ;; esac
}

# Six independent artifacts: scope presence/shape, target change/shape, CHECK presence/shape.
# Only the exact legacy target definition counts as unchanged; malformed DDL stays nonzero.
# CHECK metadata escapes quotes; hex bytes keep unescaping independent of SQL mode.
research_replan_scope_migration_artifact_count() {
  local value query
  query="$(cat <<'SQL'
select
  (select count(*) from information_schema.columns where table_schema=database()
    and table_name='agent_run_replans' and column_name='scope')
  + (select count(*) from information_schema.columns where table_schema=database()
    and table_name='agent_run_replans' and column_name='scope'
    and binary column_type=binary "enum('node','plan')" and is_nullable='NO'
    and binary column_default=binary 'node' and extra='' and generation_expression='')
  + (select count(*) from information_schema.tables t where t.table_schema=database()
    and t.table_name='agent_run_replans' and not exists (
      select 1 from information_schema.columns c where c.table_schema=t.table_schema
        and c.table_name=t.table_name and c.column_name='target_node_key'
        and binary c.column_type=binary 'varchar(64)' and c.is_nullable='NO'
        and c.column_default is null and c.extra='' and c.generation_expression=''))
  + (select count(*) from information_schema.columns where table_schema=database()
    and table_name='agent_run_replans' and column_name='target_node_key'
    and binary column_type=binary 'varchar(64)' and is_nullable='YES'
    and column_default is null and extra='' and generation_expression='')
  + exists(select 1 from information_schema.table_constraints where constraint_schema=database()
    and constraint_name='agent_run_replans_scope_target_chk')
  + (select count(*) from information_schema.table_constraints tc
    join information_schema.check_constraints cc on cc.constraint_schema=tc.constraint_schema
      and cc.constraint_name=tc.constraint_name
    where tc.table_schema=database() and tc.constraint_schema=database() and tc.table_name='agent_run_replans'
      and tc.constraint_name='agent_run_replans_scope_target_chk' and tc.constraint_type='CHECK' and tc.enforced='YES'
      and (select count(*) from information_schema.table_constraints named where named.constraint_schema=database()
        and named.constraint_name='agent_run_replans_scope_target_chk')=1
      and binary replace(replace(replace(replace(replace(replace(replace(replace(replace(cc.check_clause,0x5c27,0x27),
        '`agent_run_replans`.`scope`','scope'),'`agent_run_replans`.`target_node_key`','target_node_key'),
        '`scope`','scope'),'`target_node_key`','target_node_key'),
        "_utf8mb4'node'","'node'"),"_utf8mb3'node'","'node'"),"_utf8mb4'plan'","'plan'"),"_utf8mb3'plan'","'plan'")
        =binary "(((scope = 'node') and (target_node_key is not null)) or ((scope = 'plan') and (target_node_key is null)))");
SQL
)"
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '\r')"
  case "$value" in [0-6]) printf '%s' "$value" ;; *) return 1 ;; esac
}

# Twelve artifacts: presence and exact shape for three columns, unique index, CHECK and self FK.
research_replan_operation_migration_artifact_count() {
  local value query
  query="$(cat <<'SQL'
select
  (select count(*) from information_schema.columns where table_schema=database()
    and table_name='agent_run_replans' and column_name in ('operation','replaces_replan_id','replaces_constraint_hash'))
  + (select count(*) from information_schema.columns where table_schema=database()
    and table_name='agent_run_replans' and column_name='operation'
    and binary column_type=binary "enum('append','replace')" and is_nullable='NO'
    and binary column_default=binary 'append' and extra='' and generation_expression='')
  + (select count(*) from information_schema.columns where table_schema=database()
    and table_name='agent_run_replans' and column_name='replaces_replan_id'
    and binary column_type=binary 'int' and is_nullable='YES'
    and column_default is null and extra='' and generation_expression='')
  + (select count(*) from information_schema.columns where table_schema=database()
    and table_name='agent_run_replans' and column_name='replaces_constraint_hash'
    and binary column_type=binary 'varchar(64)' and is_nullable='YES'
    and column_default is null and extra='' and generation_expression='')
  + exists(select 1 from information_schema.statistics where table_schema=database()
    and index_name='agent_run_replans_project_run_id_hash_uidx')
  + (select count(*) from (
    select index_name from information_schema.statistics where table_schema=database()
      and table_name='agent_run_replans' and index_name='agent_run_replans_project_run_id_hash_uidx'
    group by index_name having count(*)=4 and min(non_unique)=0 and max(non_unique)=0
      and sum(sub_part is not null or expression is not null or index_type<>'BTREE' or is_visible<>'YES' or collation<>'A')=0
      and binary group_concat(column_name order by seq_in_index separator ',')=binary 'project_id,run_id,id,constraint_hash'
  ) as replacement_identity)
  + exists(select 1 from information_schema.table_constraints where constraint_schema=database()
    and constraint_name='agent_run_replans_operation_chk')
  + (select count(*) from information_schema.table_constraints tc
    join information_schema.check_constraints cc on cc.constraint_schema=tc.constraint_schema
      and cc.constraint_name=tc.constraint_name
    where tc.table_schema=database() and tc.constraint_schema=database() and tc.table_name='agent_run_replans'
      and tc.constraint_name='agent_run_replans_operation_chk' and tc.constraint_type='CHECK' and tc.enforced='YES'
      and (select count(*) from information_schema.table_constraints named where named.constraint_schema=database()
        and named.constraint_name='agent_run_replans_operation_chk')=1
      and binary replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(cc.check_clause,0x5c27,0x27),'`agent_run_replans`.`operation`','operation'),'`operation`','operation'),'`agent_run_replans`.`scope`','scope'),'`scope`','scope'),'`agent_run_replans`.`target_node_key`','target_node_key'),'`target_node_key`','target_node_key'),'`agent_run_replans`.`replaces_replan_id`','replaces_replan_id'),'`replaces_replan_id`','replaces_replan_id'),'`agent_run_replans`.`replaces_constraint_hash`','replaces_constraint_hash'),'`replaces_constraint_hash`','replaces_constraint_hash'),"_utf8mb4'append'","'append'"),"_utf8mb3'append'","'append'"),"_utf8mb4'replace'","'replace'"),"_utf8mb3'replace'","'replace'"),"_utf8mb4'plan'","'plan'"),"_utf8mb3'plan'","'plan'")
        =binary "(((operation = 'append') and (replaces_replan_id is null) and (replaces_constraint_hash is null)) or ((operation = 'replace') and (scope = 'plan') and (target_node_key is null) and (replaces_replan_id is not null) and (replaces_constraint_hash is not null)))")
  + exists(select 1 from information_schema.table_constraints where constraint_schema=database()
    and constraint_name='agent_run_replans_replaces_fk')
  + (select count(*) from (
    select k.constraint_name from information_schema.key_column_usage k
      join information_schema.referential_constraints r on r.constraint_schema=k.constraint_schema
        and r.table_name=k.table_name and r.constraint_name=k.constraint_name
    where k.constraint_schema=database() and k.table_schema=database() and k.table_name='agent_run_replans'
      and k.constraint_name='agent_run_replans_replaces_fk'
      and r.update_rule='RESTRICT' and r.delete_rule='RESTRICT'
      and r.unique_constraint_schema=database() and r.unique_constraint_name='agent_run_replans_project_run_id_hash_uidx'
    group by k.constraint_name having count(*)=4
      and sum(k.referenced_table_schema<>database() or k.referenced_table_name<>'agent_run_replans'
        or k.position_in_unique_constraint<>k.ordinal_position)=0
      and binary group_concat(k.column_name order by k.ordinal_position separator ',')=binary 'project_id,run_id,replaces_replan_id,replaces_constraint_hash'
      and binary group_concat(k.referenced_column_name order by k.ordinal_position separator ',')=binary 'project_id,run_id,id,constraint_hash'
  ) as replacement_reference);
SQL
)"
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '\r')"
  case "$value" in [0-9]|1[0-2]) printf '%s' "$value" ;; *) return 1 ;; esac
}

# Forty-nine artifacts: table presence/shape, 35 columns, six indexes, five FKs and one enforced CHECK.
research_replan_generation_migration_artifact_count() {
  local value query
  query="$(cat <<'SQL'
select
  (select count(*) from information_schema.tables where table_schema=database()
    and table_name='research_replan_generation_jobs')
  + (select count(*) from information_schema.tables t where t.table_schema=database()
    and t.table_name='research_replan_generation_jobs' and t.table_type='BASE TABLE' and t.engine='InnoDB'
    and (select count(*) from information_schema.columns c where c.table_schema=t.table_schema and c.table_name=t.table_name)=35
    and (select count(*) from information_schema.table_constraints tc where tc.table_schema=t.table_schema
      and tc.table_name=t.table_name and tc.constraint_type='CHECK')=1
    and (select count(*) from information_schema.referential_constraints r where r.constraint_schema=t.table_schema
      and r.table_name=t.table_name)=5)
  + (select count(*) from information_schema.columns c join (
    select 'id' col,'int' typ,'NO' nullable,null def,'auto_increment' ext,1 pos
    union all select 'public_id','varchar(36)','NO',null,'',2
    union all select 'project_id','int','NO',null,'',3
    union all select 'run_id','int','NO',null,'',4
    union all select 'plan_id','int','NO',null,'',5
    union all select 'base_plan_version_id','int','NO',null,'',6
    union all select 'base_plan_content_hash','varchar(64)','NO',null,'',7
    union all select 'target_node_run_id','int','NO',null,'',8
    union all select 'base_run_version','int','NO',null,'',9
    union all select 'base_binding_version','int','NO',null,'',10
    union all select 'frozen_input','json','NO',null,'',11
    union all select 'input_hash','varchar(64)','NO',null,'',12
    union all select 'status',"enum('queued','running','ready','failed','cancelled','stale')",'NO','queued','',13
    union all select 'dispatch_state',"enum('unarmed','armed','received')",'NO','unarmed','',14
    union all select 'version','int','NO','1','',15
    union all select 'attempt','int','NO','0','',16
    union all select 'max_attempts','int','NO','3','',17
    union all select 'lease_epoch','int','NO','0','',18
    union all select 'lease_owner','varchar(64)','YES',null,'',19
    union all select 'lease_expires_at','datetime(3)','YES',null,'',20
    union all select 'heartbeat_at','datetime(3)','YES',null,'',21
    union all select 'call_step_id','int','YES',null,'',22
    union all select 'compiled_result','json','YES',null,'',23
    union all select 'compiled_result_hash','varchar(64)','YES',null,'',24
    union all select 'output_replan_id','int','YES',null,'',25
    union all select 'error_category','varchar(48)','YES',null,'',26
    union all select 'request_key','varchar(64)','NO',null,'',27
    union all select 'request_hash','varchar(64)','NO',null,'',28
    union all select 'created_by','int','NO',null,'',29
    union all select 'cancel_key','varchar(64)','YES',null,'',30
    union all select 'cancel_hash','varchar(64)','YES',null,'',31
    union all select 'started_at','datetime','YES',null,'',32
    union all select 'completed_at','datetime','YES',null,'',33
    union all select 'created_at','timestamp','NO','current_timestamp()','default_generated',34
    union all select 'updated_at','timestamp','NO','current_timestamp()','default_generated on update current_timestamp()',35
  ) e on e.col=c.column_name
    where c.table_schema=database() and c.table_name='research_replan_generation_jobs'
    and binary c.column_type=binary e.typ and c.is_nullable=e.nullable
    and (binary case when c.column_name in ('created_at','updated_at')
      and lower(c.column_default) in ('now()','current_timestamp','current_timestamp()')
      then 'current_timestamp()' else c.column_default end <=> binary e.def)
    and (case when c.column_name='updated_at' and lower(c.extra)='default_generated on update current_timestamp'
      then 'default_generated on update current_timestamp()' else lower(c.extra) end)=e.ext
    and c.ordinal_position=e.pos and c.generation_expression='')
  + (select count(*) from (
    select index_name from information_schema.statistics where table_schema=database()
      and table_name='research_replan_generation_jobs'
    group by index_name having
      sum(sub_part is not null or expression is not null or index_type<>'BTREE' or is_visible<>'YES' or collation<>'A')=0 and (
        (index_name='PRIMARY' and min(non_unique)=0 and max(non_unique)=0 and count(*)=1 and binary group_concat(column_name order by seq_in_index)=binary 'id')
        or (index_name='replan_generation_public_uidx' and min(non_unique)=0 and max(non_unique)=0 and count(*)=1 and binary group_concat(column_name order by seq_in_index)=binary 'public_id')
        or (index_name='replan_generation_request_uidx' and min(non_unique)=0 and max(non_unique)=0 and count(*)=2 and binary group_concat(column_name order by seq_in_index)=binary 'run_id,request_key')
        or (index_name='replan_generation_call_uidx' and min(non_unique)=0 and max(non_unique)=0 and count(*)=1 and binary group_concat(column_name order by seq_in_index)=binary 'call_step_id')
        or (index_name='replan_generation_preview_uidx' and min(non_unique)=0 and max(non_unique)=0 and count(*)=1 and binary group_concat(column_name order by seq_in_index)=binary 'output_replan_id')
        or (index_name='replan_generation_claim_idx' and min(non_unique)=1 and max(non_unique)=1 and count(*)=3 and binary group_concat(column_name order by seq_in_index)=binary 'status,lease_expires_at,created_at'))
  ) as generation_indexes)
  + (select count(*) from (
    select k.constraint_name from information_schema.key_column_usage k
      join information_schema.referential_constraints r on r.constraint_schema=k.constraint_schema
        and r.table_name=k.table_name and r.constraint_name=k.constraint_name
      join (
        select 'replan_generation_binding_fk' name,'agent_run_research_bindings' tbl,
          'agent_run_research_bindings_run_project_uidx' idx,'run_id,project_id' cols,'run_id,project_id' refs,2 arity
        union all select 'replan_generation_version_fk','research_plan_versions','research_plan_versions_exact_hash_uidx',
          'project_id,plan_id,base_plan_version_id,base_plan_content_hash','project_id,plan_id,id,content_hash',4
        union all select 'replan_generation_node_fk','research_plan_node_runs','research_plan_node_runs_project_run_id_uidx',
          'project_id,run_id,target_node_run_id','project_id,run_id,id',3
        union all select 'replan_generation_step_fk','agent_run_steps','PRIMARY','call_step_id','id',1
        union all select 'replan_generation_preview_fk','agent_run_replans','agent_run_replans_project_run_id_uidx',
          'project_id,run_id,output_replan_id','project_id,run_id,id',3
      ) e on e.name=k.constraint_name
    where k.constraint_schema=database() and k.table_schema=database() and k.table_name='research_replan_generation_jobs'
      and r.delete_rule='RESTRICT' and r.update_rule='NO ACTION' and r.unique_constraint_schema=database()
      and binary r.unique_constraint_name=binary e.idx
    group by k.constraint_name,e.tbl,e.cols,e.refs,e.arity
    having count(*)=e.arity
      and sum(k.referenced_table_schema<>database() or binary k.referenced_table_name<>binary e.tbl
        or k.position_in_unique_constraint<>k.ordinal_position)=0
      and binary group_concat(k.column_name order by k.ordinal_position)=binary e.cols
      and binary group_concat(k.referenced_column_name order by k.ordinal_position)=binary e.refs
  ) as generation_references)
  + (select count(*) from information_schema.table_constraints tc
    join information_schema.check_constraints cc on cc.constraint_schema=tc.constraint_schema
      and cc.constraint_name=tc.constraint_name
    where tc.table_schema=database() and tc.constraint_schema=database() and tc.table_name='research_replan_generation_jobs'
      and tc.constraint_name='replan_generation_shape_chk' and tc.constraint_type='CHECK' and tc.enforced='YES'
      and binary replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(cc.check_clause,0x5c27,0x27),'`research_replan_generation_jobs`.`version`','version'),'`version`','version'),'`research_replan_generation_jobs`.`base_run_version`','base_run_version'),'`base_run_version`','base_run_version'),'`research_replan_generation_jobs`.`base_binding_version`','base_binding_version'),'`base_binding_version`','base_binding_version'),'`research_replan_generation_jobs`.`attempt`','attempt'),'`attempt`','attempt'),'`research_replan_generation_jobs`.`max_attempts`','max_attempts'),'`max_attempts`','max_attempts'),'`research_replan_generation_jobs`.`lease_epoch`','lease_epoch'),'`lease_epoch`','lease_epoch'),'`research_replan_generation_jobs`.`status`','status'),'`status`','status'),'`research_replan_generation_jobs`.`completed_at`','completed_at'),'`completed_at`','completed_at'),'`research_replan_generation_jobs`.`lease_owner`','lease_owner'),'`lease_owner`','lease_owner'),'`research_replan_generation_jobs`.`lease_expires_at`','lease_expires_at'),'`lease_expires_at`','lease_expires_at'),'`research_replan_generation_jobs`.`heartbeat_at`','heartbeat_at'),'`heartbeat_at`','heartbeat_at'),'`research_replan_generation_jobs`.`dispatch_state`','dispatch_state'),'`dispatch_state`','dispatch_state'),'`research_replan_generation_jobs`.`call_step_id`','call_step_id'),'`call_step_id`','call_step_id'),'`research_replan_generation_jobs`.`compiled_result`','compiled_result'),'`compiled_result`','compiled_result'),'`research_replan_generation_jobs`.`compiled_result_hash`','compiled_result_hash'),'`compiled_result_hash`','compiled_result_hash'),'`research_replan_generation_jobs`.`output_replan_id`','output_replan_id'),'`output_replan_id`','output_replan_id'),'`research_replan_generation_jobs`.`cancel_key`','cancel_key'),'`cancel_key`','cancel_key'),'`research_replan_generation_jobs`.`cancel_hash`','cancel_hash'),'`cancel_hash`','cancel_hash'),"_utf8mb4'queued'","'queued'"),"_utf8mb3'queued'","'queued'"),"_utf8mb4'running'","'running'"),"_utf8mb3'running'","'running'"),"_utf8mb4'ready'","'ready'"),"_utf8mb3'ready'","'ready'"),"_utf8mb4'failed'","'failed'"),"_utf8mb3'failed'","'failed'"),"_utf8mb4'cancelled'","'cancelled'"),"_utf8mb3'cancelled'","'cancelled'"),"_utf8mb4'stale'","'stale'"),"_utf8mb3'stale'","'stale'"),"_utf8mb4'unarmed'","'unarmed'"),"_utf8mb3'unarmed'","'unarmed'"),"_utf8mb4'armed'","'armed'"),"_utf8mb3'armed'","'armed'"),"_utf8mb4'received'","'received'"),"_utf8mb3'received'","'received'")
        =binary "((version > 0) and (base_run_version > 0) and (base_binding_version > 0) and (attempt >= 0) and (attempt <= max_attempts) and (max_attempts = 3) and (lease_epoch >= attempt) and (((status in ('queued','running')) and (completed_at is null)) or ((status in ('ready','failed','cancelled','stale')) and (completed_at is not null))) and (((status = 'running') and (lease_owner is not null) and (lease_expires_at is not null) and (heartbeat_at is not null)) or ((status <> 'running') and (lease_owner is null) and (lease_expires_at is null))) and (((dispatch_state = 'unarmed') and (call_step_id is null)) or ((dispatch_state in ('armed','received')) and (call_step_id is not null))) and ((status <> 'queued') or (dispatch_state <> 'armed')) and (((compiled_result is null) and (compiled_result_hash is null)) or ((dispatch_state = 'received') and (compiled_result is not null) and (compiled_result_hash is not null))) and (((status = 'ready') and (output_replan_id is not null) and (compiled_result is not null)) or ((status <> 'ready') and (output_replan_id is null))) and (((cancel_key is null) and (cancel_hash is null)) or ((cancel_key is not null) and (cancel_hash is not null))))");
SQL
)"
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '\r')"
  case "$value" in [0-9]|[1-4][0-9]) printf '%s' "$value" ;; *) return 1 ;; esac
}

abort_partial_research_replan_generation_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0059 迁移账本，已拒绝推断数据库未变化。"
  [[ "$ledger_count" =~ ^(0|[1-9][0-9]{0,8})$ ]] || partial_migration_die "0059 迁移账本计数格式异常，已停止发布和旧应用恢复。"
  artifacts="$(research_replan_generation_migration_artifact_count)" || partial_migration_die "无法可信读取 0059 重做生成任务表、租约与调用状态、索引、外键和 CHECK，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 60 "$artifacts" 49 "0059 科研重做方案生成任务"
}

abort_partial_research_replan_operation_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0058 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(research_replan_operation_migration_artifact_count)" || partial_migration_die "无法可信读取 0058 operation、替换引用、唯一键、CHECK 与自引用外键，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 59 "$artifacts" 12 "0058 科研重规划约束替换"
}

abort_partial_research_index_jobs_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0055 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(research_index_jobs_migration_artifact_count)" || partial_migration_die "无法可信读取 0055 索引任务表、列、外键与索引，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 56 "$artifacts" 35 "0055 科研语料索引任务"
}

abort_partial_research_embedding_space_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0056 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(research_embedding_space_migration_artifact_count)" || partial_migration_die "无法可信读取 0056 向量空间标识列，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 57 "$artifacts" 2 "0056 科研向量空间标识"
}

abort_partial_research_replan_scope_migration() {
  local ledger_count artifacts
  ledger_count="$(migration_ledger_count_strict)" || partial_migration_die "无法可信读取 0057 迁移账本，已拒绝推断数据库未变化。"
  artifacts="$(research_replan_scope_migration_artifact_count)" || partial_migration_die "无法可信读取 0057 重规划 scope、target 与 CHECK 形状，已拒绝重启旧应用。"
  assert_migration_artifact_state "$ledger_count" 58 "$artifacts" 6 "0057 科研重规划全局约束范围"
}

RELEASE_ID="$(date -u +%Y%m%dT%H%M%SZ)"
ROLLBACK_BACKEND=""
ROLLBACK_FRONTEND=""
ROLLBACK_WORD_WORKER=""
ROLLBACK_IMAGE_SANITIZER=""
ROLLBACK_SEARXNG_SETTINGS=""
ROLLBACK_EVAL_SOURCE_COMMIT=""
ROLLBACK_EVAL_MIGRATION_HEAD=""
ROLLBACK_EVAL_RUNTIME_IMAGE_DIGEST=""
ROLLBACK_EVAL_IDENTITY_VALID=0
ROLLBACK_EVAL_RESTORED=0
ROLLBACK_MIGRATION_LEDGER_COUNT=""
ROLLBACK_DATABASE_UNCHANGED=0
ROLLBACK_PENDING_MIGRATIONS=0
ROLLBACK_MIGRATION_WINDOW_ENTERED=0
ROLLBACK_PREEXISTING_PARTIAL=0
ROLLBACK_PRODUCT_BATCH_RUN_COUNT=""
ROLLBACK_NEW_APPLICATION_STARTED=0
ROLLBACK_APPLICATION_SCOPE=""
ROLLBACK_PUBLICATION_BEFORE=""
ROLLBACK_PUBLICATION_CURRENT=""
ROLLBACK_PUBLICATION_CAPABILITY=""
ROLLBACK_PUBLICATION_IMAGE_ID=""
ROLLBACK_ARMED=0
ROLLBACK_DONE=0

container_env_value() {
  local container_id="$1" key="$2"
  docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$container_id" 2>/dev/null \
    | awk -F= -v wanted="$key" '$1 == wanted { sub(/^[^=]*=/, ""); print; exit }'
}

prepare_rollback_images() {
  local old_backend_container old_backend_image old_container old_image
  old_backend_container="$(compose ps -q backend 2>/dev/null || true)"
  if [ -n "$old_backend_container" ]; then
    old_backend_image="$(docker inspect --format '{{.Image}}' "$old_backend_container" 2>/dev/null || true)"
    ROLLBACK_EVAL_SOURCE_COMMIT="$(container_env_value "$old_backend_container" RESEARCH_EVAL_SOURCE_COMMIT || true)"
    ROLLBACK_EVAL_MIGRATION_HEAD="$(container_env_value "$old_backend_container" RESEARCH_EVAL_MIGRATION_HEAD || true)"
    ROLLBACK_EVAL_RUNTIME_IMAGE_DIGEST="$old_backend_image"
    if printf '%s' "$ROLLBACK_EVAL_SOURCE_COMMIT" | grep -Eq '^[0-9a-f]{40}$' \
      && printf '%s' "$ROLLBACK_EVAL_MIGRATION_HEAD" | grep -Eq '^[0-9]{4}_[A-Za-z0-9_]+$' \
      && printf '%s' "$ROLLBACK_EVAL_RUNTIME_IMAGE_DIGEST" | grep -Eq '^sha256:[0-9a-f]{64}$'; then
      ROLLBACK_EVAL_IDENTITY_VALID=1
    fi
  fi
  if [ -n "$old_backend_image" ] && docker image inspect "$old_backend_image" >/dev/null 2>&1; then
    ROLLBACK_BACKEND="subject-agent-rollback-backend:${RELEASE_ID}"
    docker tag "$old_backend_image" "$ROLLBACK_BACKEND"
  fi
  old_container="$(compose ps -q frontend 2>/dev/null || true)"
  old_image="$( [ -n "$old_container" ] && docker inspect --format '{{.Image}}' "$old_container" 2>/dev/null || true )"
  if [ -n "$old_image" ] && docker image inspect "$old_image" >/dev/null 2>&1; then
    ROLLBACK_FRONTEND="subject-agent-rollback-frontend:${RELEASE_ID}"
    docker tag "$old_image" "$ROLLBACK_FRONTEND"
  fi
  old_container="$(compose ps -q word-worker 2>/dev/null || true)"
  old_image="$( [ -n "$old_container" ] && docker inspect --format '{{.Image}}' "$old_container" 2>/dev/null || true )"
  if [ -n "$old_image" ] && docker image inspect "$old_image" >/dev/null 2>&1; then
    ROLLBACK_WORD_WORKER="subject-agent-rollback-word-worker:${RELEASE_ID}"
    docker tag "$old_image" "$ROLLBACK_WORD_WORKER"
  fi
  old_container="$(compose ps -q image-sanitizer 2>/dev/null || true)"
  old_image="$( [ -n "$old_container" ] && docker inspect --format '{{.Image}}' "$old_container" 2>/dev/null || true )"
  if [ -n "$old_image" ] && docker image inspect "$old_image" >/dev/null 2>&1; then
    ROLLBACK_IMAGE_SANITIZER="subject-agent-rollback-image-sanitizer:${RELEASE_ID}"
    docker tag "$old_image" "$ROLLBACK_IMAGE_SANITIZER"
  fi
  if [ -f "$ROLLBACK_STATE_DIR/searxng-settings.yml" ]; then
    ROLLBACK_SEARXNG_SETTINGS="$(mktemp)"
    cp "$ROLLBACK_STATE_DIR/searxng-settings.yml" "$ROLLBACK_SEARXNG_SETTINGS"
    chmod 600 "$ROLLBACK_SEARXNG_SETTINGS"
  elif [ -f deploy/searxng/settings.yml ]; then
    ROLLBACK_SEARXNG_SETTINGS="$(mktemp)"
    cp deploy/searxng/settings.yml "$ROLLBACK_SEARXNG_SETTINGS"
    chmod 600 "$ROLLBACK_SEARXNG_SETTINGS"
  fi
  # Only snapshot here. Build, pull and evidence failures must leave the old
  # services running; rollback is armed immediately before the first mutation.
}

rollback_startup_failed() {
  mkdir -p "$ROLLBACK_STATE_DIR"
  printf 'rollback_failed_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$ROLLBACK_STATE_DIR/rollback-failed"
  chmod 600 "$ROLLBACK_STATE_DIR/rollback-failed"
  if stop_application_services_fail_closed; then
    warn "部署前镜像未能恢复到健康状态；应用服务已 fail-closed 停止，详情请查 compose logs 与 ${ROLLBACK_STATE_DIR}/rollback-failed。"
  else
    warn "部署前镜像未能恢复，且无法确认所有应用服务均已停止；已保留失败标记，请立即检查 Docker/Compose 状态与 ${ROLLBACK_STATE_DIR}/rollback-failed。"
  fi
  return 1
}

stop_application_services_fail_closed() {
  local -a application_services=(frontend backend ingestion-worker index-worker summary-worker revision-worker eval-worker graph-update-worker word-worker image-worker image-sanitizer)
  local failed=0 service
  # Continue stopping the rest even if one service fails. Never treat paused or
  # restarting containers, or an unreadable Docker state, as safely stopped.
  for service in "${application_services[@]}"; do
    if ! compose stop "$service" >/dev/null 2>&1; then failed=1; fi
    if ! publication_service_is_stopped "$service"; then failed=1; fi
  done
  [ "$failed" -eq 0 ]
}

restore_rollback_images() {
  [ "$ROLLBACK_DONE" -eq 0 ] || return 0
  ROLLBACK_DONE=1
  ROLLBACK_EVAL_RESTORED=0
  warn "新版本未通过健康检查，正在恢复部署前镜像…"
  # The digest-only override pins the new release. It must not remain active
  # while rollback retags and recreates the previous release.
  local RELEASE_COMPOSE_FILE=""
  local current_migration_ledger_count current_product_batch_run_count
  # Freeze writers before inspecting either protocol or business data. Reading
  # first would allow an in-flight upload to cross the rollback boundary later.
  if ! stop_application_services_fail_closed; then
    persist_forward_fix_evidence "unknown" "unknown" || true
    rollback_startup_failed
    return 1
  fi
  ROLLBACK_PUBLICATION_CURRENT="$(publication_database_state_strict || true)"
  ROLLBACK_PUBLICATION_CAPABILITY=""
  if [ -n "$ROLLBACK_BACKEND" ]; then
    ROLLBACK_PUBLICATION_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$ROLLBACK_BACKEND" 2>/dev/null || true)"
    ROLLBACK_PUBLICATION_CAPABILITY="$(publication_protocol_for_image "$ROLLBACK_PUBLICATION_IMAGE_ID" || true)"
  fi
  current_migration_ledger_count="$(migration_ledger_count_strict || true)"
  if rollback_database_is_unchanged \
    "$ROLLBACK_MIGRATION_LEDGER_COUNT" "$current_migration_ledger_count" \
    "$ROLLBACK_MIGRATION_WINDOW_ENTERED" "$ROLLBACK_PENDING_MIGRATIONS" \
    "$ROLLBACK_PREEXISTING_PARTIAL"; then
    ROLLBACK_DATABASE_UNCHANGED=1
  else
    ROLLBACK_DATABASE_UNCHANGED=0
    ROLLBACK_EVAL_IDENTITY_VALID=0
  fi
  current_product_batch_run_count="$ROLLBACK_PRODUCT_BATCH_RUN_COUNT"
  if [ "$ROLLBACK_DATABASE_UNCHANGED" -eq 1 ] && [ "$ROLLBACK_NEW_APPLICATION_STARTED" -eq 1 ]; then
    current_product_batch_run_count="$(product_batch_run_count_strict || true)"
  fi
  ROLLBACK_APPLICATION_SCOPE="$(classify_application_rollback_scope \
    "$ROLLBACK_DATABASE_UNCHANGED" "$ROLLBACK_NEW_APPLICATION_STARTED" \
    "$ROLLBACK_PRODUCT_BATCH_RUN_COUNT" "$current_product_batch_run_count" || true)"
  case "$ROLLBACK_APPLICATION_SCOPE" in
    FULL|FAIL_CLOSED) ;;
    *) ROLLBACK_APPLICATION_SCOPE="FAIL_CLOSED" ;;
  esac
  if ! publication_rollback_is_compatible "$ROLLBACK_PUBLICATION_CAPABILITY" "$ROLLBACK_PUBLICATION_CURRENT"; then
    ROLLBACK_APPLICATION_SCOPE="FAIL_CLOSED"
  fi
  if [ "$ROLLBACK_APPLICATION_SCOPE" = "FAIL_CLOSED" ]; then
    # Schema, product batches and upload publication each have an independent
    # compatibility boundary. None is inferred from a no-op migration.
    persist_forward_fix_evidence "$current_migration_ledger_count" "$current_product_batch_run_count" \
      || warn "无法写入前向修复证据文件；仍将优先停止所有应用服务。"
    if ! stop_application_services_fail_closed; then
      rollback_startup_failed
      return 1
    fi
    if [ "$ROLLBACK_DATABASE_UNCHANGED" -ne 1 ]; then
      warn "数据库已进入本次迁移窗口（部署前账本 ${ROLLBACK_MIGRATION_LEDGER_COUNT:-未知}，当前 ${current_migration_ledger_count:-未知}）；为避免旧镜像误读新 schema，应用服务已 fail-closed 停止。请前向修复，或使用同批备份恢复数据库与对象后再启动旧镜像。"
    elif ! publication_rollback_is_compatible "$ROLLBACK_PUBLICATION_CAPABILITY" "$ROLLBACK_PUBLICATION_CURRENT"; then
      warn "上传发布状态与回滚镜像无法证明兼容（目标 ${ROLLBACK_PUBLICATION_CAPABILITY:-未知}，状态 ${ROLLBACK_PUBLICATION_CURRENT:-未知}）；数据库与对象保持原样，所有应用已停止，请前向修复或从同批备份成对恢复。"
    else
      warn "product batch 已跨越首次写入边界，或无法可信证明其未跨越（部署前 ${ROLLBACK_PRODUCT_BATCH_RUN_COUNT:-未知}，当前 ${current_product_batch_run_count:-未知}）；未验收的新 backend/workers 不会继续公开，应用服务已 fail-closed 停止，请保留发布证据并前向修复。"
    fi
    return 0
  fi
  # 评测账本的发布身份与运行镜像同属一个不可拆分版本束。回滚旧镜像前必须
  # 恢复旧容器实际使用的三元身份；取证不完整时清空身份并停掉 eval-worker，
  # 绝不能让旧代码以本次失败发布的新 commit/migration/image 身份写报告。
  if [ "$ROLLBACK_EVAL_IDENTITY_VALID" -eq 1 ]; then
    RESEARCH_EVAL_SOURCE_COMMIT="$ROLLBACK_EVAL_SOURCE_COMMIT"
    RESEARCH_EVAL_MIGRATION_HEAD="$ROLLBACK_EVAL_MIGRATION_HEAD"
    RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST="$ROLLBACK_EVAL_RUNTIME_IMAGE_DIGEST"
  else
    RESEARCH_EVAL_SOURCE_COMMIT=""
    RESEARCH_EVAL_MIGRATION_HEAD=""
    RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST=""
  fi
  export RESEARCH_EVAL_SOURCE_COMMIT RESEARCH_EVAL_MIGRATION_HEAD RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST
  if [ -n "$ROLLBACK_BACKEND" ]; then
    if ! docker tag "$ROLLBACK_BACKEND" "$BACKEND_IMAGE"; then rollback_startup_failed; return 1; fi
  fi
  if [ -n "$ROLLBACK_FRONTEND" ]; then
    if ! docker tag "$ROLLBACK_FRONTEND" "$FRONTEND_IMAGE"; then rollback_startup_failed; return 1; fi
  fi
  if [ -n "$ROLLBACK_WORD_WORKER" ]; then
    if ! docker tag "$ROLLBACK_WORD_WORKER" "$WORD_WORKER_IMAGE"; then rollback_startup_failed; return 1; fi
  fi
  if [ -n "$ROLLBACK_IMAGE_SANITIZER" ]; then
    if ! docker tag "$ROLLBACK_IMAGE_SANITIZER" "$IMAGE_SANITIZER_IMAGE"; then rollback_startup_failed; return 1; fi
  fi
  if [ -n "$ROLLBACK_SEARXNG_SETTINGS" ] && [ -f "$ROLLBACK_SEARXNG_SETTINGS" ]; then
    if ! cp "$ROLLBACK_SEARXNG_SETTINGS" deploy/searxng/settings.yml; then rollback_startup_failed; return 1; fi
    if ! compose up -d --no-build --force-recreate searxng >/dev/null 2>&1; then
      rollback_startup_failed
      return 1
    fi
  fi
  if [ -n "$ROLLBACK_BACKEND" ] || [ -n "$ROLLBACK_FRONTEND" ] || [ -n "$ROLLBACK_WORD_WORKER" ] || [ -n "$ROLLBACK_IMAGE_SANITIZER" ]; then
    local -a rollback_services=()
    if [ -n "$ROLLBACK_BACKEND" ]; then
      rollback_services+=(backend)
    else
      compose stop backend >/dev/null 2>&1 || true
    fi
    if [ -z "$ROLLBACK_FRONTEND" ]; then
      compose stop frontend >/dev/null 2>&1 || true
    fi
    # API/ingestion use the already-probed protocol as one pair; the remaining
    # worker types retain their independent legacy-entrypoint checks below.
    if [ -n "$ROLLBACK_BACKEND" ] && publication_rollback_is_compatible \
      "$ROLLBACK_PUBLICATION_CAPABILITY" "$ROLLBACK_PUBLICATION_CURRENT"; then
      rollback_services+=(ingestion-worker)
    else
      compose stop ingestion-worker >/dev/null 2>&1 || true
    fi
    if [ -n "$ROLLBACK_BACKEND" ] && docker run --rm --network none --entrypoint sh "$ROLLBACK_BACKEND" \
      -c 'test -f /app/backend/dist/index-worker.js' >/dev/null 2>&1; then
      rollback_services+=(index-worker)
    else
      if ! compose stop index-worker >/dev/null 2>&1; then rollback_startup_failed; return 1; fi
    fi
    if [ -n "$ROLLBACK_BACKEND" ] && docker run --rm --entrypoint sh "$ROLLBACK_BACKEND" \
      -c 'test -f /app/backend/dist/summary-worker.js' >/dev/null 2>&1; then
      rollback_services+=(summary-worker)
    else
      compose stop summary-worker >/dev/null 2>&1 || true
    fi
    if [ -n "$ROLLBACK_BACKEND" ] && docker run --rm --entrypoint sh "$ROLLBACK_BACKEND" \
      -c 'test -f /app/backend/dist/revision-worker.js' >/dev/null 2>&1; then
      rollback_services+=(revision-worker)
    else
      compose stop revision-worker >/dev/null 2>&1 || true
    fi
    if [ "$ROLLBACK_EVAL_IDENTITY_VALID" -eq 1 ] && [ -n "$ROLLBACK_BACKEND" ] && docker run --rm --entrypoint sh "$ROLLBACK_BACKEND" \
      -c 'test -f /app/backend/dist/eval-worker.js' >/dev/null 2>&1; then
      rollback_services+=(eval-worker)
      ROLLBACK_EVAL_RESTORED=1
    else
      compose stop eval-worker >/dev/null 2>&1 || true
    fi
    if [ -n "$ROLLBACK_BACKEND" ] && docker run --rm --network none --entrypoint sh "$ROLLBACK_BACKEND" \
      -c 'test -f /app/backend/dist/graph-update-worker.js' >/dev/null 2>&1; then
      rollback_services+=(graph-update-worker)
    else
      if ! compose stop graph-update-worker >/dev/null 2>&1; then rollback_startup_failed; return 1; fi
    fi
    if [ -n "$ROLLBACK_WORD_WORKER" ] && docker run --rm --entrypoint sh "$ROLLBACK_WORD_WORKER" \
      -c 'test -f /app/backend/dist/word-worker.js && command -v soffice >/dev/null' >/dev/null 2>&1; then
      rollback_services+=(word-worker)
    else
      compose stop word-worker >/dev/null 2>&1 || true
    fi
    if [ -n "$ROLLBACK_BACKEND" ] && docker run --rm --entrypoint sh "$ROLLBACK_BACKEND" \
      -c 'test -f /app/backend/dist/image-worker.js' >/dev/null 2>&1; then
      rollback_services+=(image-worker)
    else
      compose stop image-worker >/dev/null 2>&1 || true
    fi
    if [ -n "$ROLLBACK_IMAGE_SANITIZER" ] && docker run --rm --entrypoint sh "$ROLLBACK_IMAGE_SANITIZER" \
      -c 'test -f /app/backend/dist/image-sanitizer-service.js && command -v vipsthumbnail >/dev/null' >/dev/null 2>&1; then
      rollback_services+=(image-sanitizer)
    else
      compose stop image-sanitizer >/dev/null 2>&1 || true
    fi
    if [ "${#rollback_services[@]}" -gt 0 ]; then
      if ! compose up --no-start --no-build --no-deps --force-recreate "${rollback_services[@]}" >/dev/null 2>&1; then
        rollback_startup_failed
        return 1
      fi
      if ! publication_staged_pair_is_bound "$ROLLBACK_PUBLICATION_IMAGE_ID"; then
        rollback_startup_failed
        return 1
      fi
      if ! compose start "${rollback_services[@]}" >/dev/null 2>&1; then
        rollback_startup_failed
        return 1
      fi
      if ! verify_publication_runtime_pair "$ROLLBACK_PUBLICATION_IMAGE_ID" "$ROLLBACK_PUBLICATION_CAPABILITY"; then
        rollback_startup_failed
        return 1
      fi
      if [ -n "$ROLLBACK_FRONTEND" ]; then
        if ! compose up -d --no-build --no-deps --force-recreate frontend >/dev/null 2>&1; then
          rollback_startup_failed
          return 1
        fi
        rollback_services+=(frontend)
      fi
      local rollback_ready=0
      for _ in $(seq 1 45); do
        local all_healthy=1 service container_id state health
        for service in "${rollback_services[@]}"; do
          container_id="$(compose ps -q "$service")"
          if [ -z "$container_id" ]; then all_healthy=0; break; fi
          state="$(docker inspect -f '{{.State.Status}}' "$container_id" 2>/dev/null || true)"
          health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container_id" 2>/dev/null || true)"
          if [ "$state" != "running" ] || { [ "$health" != "none" ] && [ "$health" != "healthy" ]; }; then
            all_healthy=0
            break
          fi
        done
        if [ "$all_healthy" -eq 1 ]; then
          case " ${rollback_services[*]} " in
            *" backend "*" frontend "*)
              if compose exec -T frontend wget -qO- http://127.0.0.1/api-health/ready 2>/dev/null | grep -q '"ok":true'; then
                rollback_ready=1
                break
              fi
              ;;
            *) rollback_ready=1; break ;;
          esac
        fi
        sleep 2
      done
      if [ "$rollback_ready" -ne 1 ]; then
        rollback_startup_failed
        return 1
      fi
      rm -f "$ROLLBACK_STATE_DIR/rollback-failed"
      if [ "$ROLLBACK_EVAL_RESTORED" -ne 1 ]; then
        warn "部署前应用已恢复，但旧版缺少可信评测身份；eval-worker 按 fail-closed 保持停止，不能宣称十四个服务完整恢复。"
      fi
    fi
  else
    # 首次部署没有旧镜像可恢复，不让未验收的新容器继续对外提供服务。
    if ! stop_application_services_fail_closed; then
      rollback_startup_failed
      return 1
    fi
    warn "首次部署没有可恢复的部署前镜像；新容器已停止。"
    return 1
  fi
}

on_exit() {
  local code=$?
  if [ "$code" -ne 0 ] && [ "$ROLLBACK_ARMED" -eq 1 ]; then
    restore_rollback_images || true
  elif [ "$code" -eq 0 ] && [ -f deploy/searxng/settings.yml ]; then
    mkdir -p "$ROLLBACK_STATE_DIR"
    cp deploy/searxng/settings.yml "$ROLLBACK_STATE_DIR/searxng-settings.yml"
    chmod 600 "$ROLLBACK_STATE_DIR/searxng-settings.yml"
  fi
  if [ -n "$ROLLBACK_SEARXNG_SETTINGS" ] && [ -f "$ROLLBACK_SEARXNG_SETTINGS" ]; then
    rm -f "$ROLLBACK_SEARXNG_SETTINGS"
  fi
  return "$code"
}
trap on_exit EXIT

# ── 1. 环境检查 ────────────────────────────────────────────────
say "第 1 步：检查运行环境"
command -v docker >/dev/null 2>&1 || die "没有找到 Docker。请先安装 Docker，再重新运行本脚本。"
docker info >/dev/null 2>&1 || die "Docker 没有启动。请先启动 Docker 服务（或打开 Docker Desktop），再重新运行。"
docker compose version >/dev/null 2>&1 || die "Docker 版本过旧，缺少 compose 功能。请升级 Docker 到较新版本。"
detected_container_architecture="$(docker version --format '{{.Server.Arch}}' 2>/dev/null || true)"
case "$detected_container_architecture" in
  386|amd64|arm|arm64|ppc64le|riscv64|s390x) ;;
  *) die "无法确定 Docker Server 的目标架构（当前：${detected_container_architecture:-空}），已拒绝生成无法校验的发布配置。" ;;
esac
ok "Docker 可用"

# ── 2. 配置文件 ────────────────────────────────────────────────
say "第 2 步：准备配置"
if [ -f "$ENV_FILE" ]; then
  chmod 600 "$ENV_FILE" || die "无法将既有生产配置权限收紧为 600：${ENV_FILE}"
  ok "已有配置文件，沿用现有密码（${ENV_FILE}）"
else
  command -v openssl >/dev/null 2>&1 || die "缺少 openssl，无法生成安全密码。请安装 openssl 后重试。"
  generated_mysql_root_password="$(openssl rand -hex 20)"
  generated_mysql_app_password="$(openssl rand -hex 20)"
  generated_jwt_secret="$(openssl rand -hex 32)"
  generated_deepseek_scope_secret="$(openssl rand -hex 32)"
  generated_searxng_runtime_secret="$(openssl rand -hex 32)"
  generated_image_sanitizer_secret="$(openssl rand -hex 32)"
  # 目标环境通过变量注入，不在仓库中写死任何服务器 IP 或域名。
  # 示例：PUBLIC_ORIGIN=http://203.0.113.10 HTTP_PORT=80 bash deploy/一键部署.sh
  PORT_TO_USE="${HTTP_PORT:-8080}"
  PUBLIC_ORIGIN_TO_USE="${PUBLIC_ORIGIN:-http://127.0.0.1:${PORT_TO_USE}}"
  case "$PUBLIC_ORIGIN_TO_USE" in
    http://*|https://*) ;;
    *) die "PUBLIC_ORIGIN 必须是包含 http:// 或 https:// 的完整来源地址。" ;;
  esac
  cat > "$ENV_FILE" <<EOF
# 本文件由「一键部署」脚本自动生成，包含数据库与登录密钥，请勿外传、勿提交到代码仓库。
HTTP_PORT=${PORT_TO_USE}
PUBLIC_ORIGIN=${PUBLIC_ORIGIN_TO_USE}
CONTAINER_SECURITY_EXPECTED_ARCHITECTURE=${detected_container_architecture}

MYSQL_ROOT_PASSWORD=${generated_mysql_root_password}
MYSQL_APP_PASSWORD=${generated_mysql_app_password}
JWT_SECRET=${generated_jwt_secret}
DEEPSEEK_USER_SCOPE_SECRET=${generated_deepseek_scope_secret}
SEARXNG_SECRET=${generated_searxng_runtime_secret}
RESEARCH_IMAGE_SANITIZER_SHARED_SECRET=${generated_image_sanitizer_secret}

# 学校统一身份认证：拿到参数后把 false 改成 true 并填写下面各项
OAUTH_ENABLED=false
OAUTH_PROVIDER_NAME=学校统一认证
OAUTH_AUTHORIZE_URL=
OAUTH_TOKEN_URL=
OAUTH_USERINFO_URL=
OAUTH_CLIENT_ID=
OAUTH_CLIENT_SECRET=
OAUTH_REDIRECT_URI=
OAUTH_SCOPES=openid profile email

# AI 模型：留空时智能问答会提示"正在接入中"，其余功能全部正常
LLM_API_KEY=
# 独立 Claude 通道；真实密钥只由服务器自有环境文件填写。
CLAUDE_API_KEY=
# 端点与模型为可替换的非敏感部署元数据。
CLAUDE_BASE_URL=https://main.weiye.xyz/v1
CLAUDE_MODEL=claude-opus-5
CLAUDE_INCLUDE_STREAM_USAGE=false
# 独立 GPT 通道；真实密钥只由服务器自有环境文件填写。
OPENAI_API_KEY=
# 端点、模型和展示名为可替换的非敏感部署元数据。
OPENAI_BASE_URL=https://aixlau.me/v1
OPENAI_MODEL=gpt-5.6
OPENAI_TRANSPORT=openai_chat_completions
OPENAI_LABEL=GPT-5.6
OPENAI_FAMILY=OpenAI
OPENAI_HINT=高质量复杂研究、推理与长程任务
OPENAI_REASONING=false
OPENAI_INCLUDE_STREAM_USAGE=false
SILICONFLOW_API_KEY=
# DeepSeek 与其他 provider 密钥同样保持空值，由服务器环境填写。
DEEPSEEK_API_KEY=
# 自定义通道的端点、模型和展示信息均为非敏感配置。
CUSTOM_LLM_BASE_URL=
CUSTOM_LLM_MODEL=
CUSTOM_LLM_API_KEY=
# 真实自定义通道密钥不写入该模板。
CUSTOM_LLM_LABEL=
CUSTOM_LLM_FAMILY=
CUSTOM_LLM_HINT=
CUSTOM_LLM_REASONING=false
CUSTOM_LLM_INCLUDE_STREAM_USAGE=false
LLM_BASE_URL=
LLM_MODEL=
LLM_EMBED_MODEL=

# 联网搜索：留空时自动使用本编排内的 SearXNG
WEB_SEARCH_ENDPOINT=
WEB_SEARCH_API_KEY=
WEB_SEARCH_TIMEOUT_MS=12000
WEB_SEARCH_HEALTH_TIMEOUT_MS=15000
WEB_SEARCH_MAX_ATTEMPTS=3
WEB_SEARCH_BREAKER_THRESHOLD=3
WEB_SEARCH_BREAKER_COOLDOWN_MS=30000
SEARXNG_IMAGE=

# 数据档位：production-real 导入小规模基础夹具 + 可核验真实期刊，不导入本地千级压测数据。
DEPLOY_DATA_PROFILE=production-real
DEPLOY_JOURNAL_IMPORT_FILE=samples/journals-real.csv
CROSSREF_CONTACT_EMAIL=
OPENALEX_API_KEY=
OPENALEX_MAILTO=

# 长文献私有对象存储与独立摄取 worker
RESEARCH_UPLOAD_MAX_BYTES=67108864
RESEARCH_INGESTION_POLL_MS=1000
RATE_LIMIT_RESEARCH_UPLOAD_PER_MIN=30

# 运行参数，一般不用改
LLM_TIMEOUT_MS=180000
LLM_MAX_CONCURRENCY=4
LLM_QUEUE_LIMIT=40
LLM_DAILY_QUOTA=50
EOF
  chmod 600 "$ENV_FILE"
  ok "已生成配置文件并自动设置了强密码：$ENV_FILE"
  warn "AI 模型暂时留空。等拿到接口后按《替换说明书》填写即可，现在不影响部署。"
fi

# 旧部署文件不会因脚本升级自动获得新增变量；只补缺失键，不覆盖任何已有值或密钥。
if ! grep -q '^CONTAINER_SECURITY_EXPECTED_ARCHITECTURE=' "$ENV_FILE"; then
  printf '\n# 容器候选与运行门按 Docker Server 实际架构校验\nCONTAINER_SECURITY_EXPECTED_ARCHITECTURE=%s\n' \
    "$detected_container_architecture" >> "$ENV_FILE"
  ok "已为旧配置补充容器目标架构（${detected_container_architecture}）"
fi
if ! grep -q '^DEEPSEEK_API_KEY=' "$ENV_FILE"; then
  printf '\n# DeepSeek 官方开放平台\nDEEPSEEK_API_KEY=\n' >> "$ENV_FILE"
  ok "已为旧配置补充 DEEPSEEK_API_KEY（值保持为空，等待安全配置）"
fi
if ! grep -Eq '^DEEPSEEK_USER_SCOPE_SECRET=.{32,}$' "$ENV_FILE"; then
  command -v openssl >/dev/null 2>&1 || die "缺少 openssl，无法生成 DeepSeek 匿名隔离密钥。"
  generated_deepseek_scope_secret="$(openssl rand -hex 32)"
  temp_env_file="$(mktemp)"
  grep -v '^DEEPSEEK_USER_SCOPE_SECRET=' "$ENV_FILE" > "$temp_env_file"
  printf '\n# DeepSeek 匿名 user_id 的 HMAC 隔离密钥\nDEEPSEEK_USER_SCOPE_SECRET=%s\n' "$generated_deepseek_scope_secret" >> "$temp_env_file"
  chmod 600 "$temp_env_file"
  mv "$temp_env_file" "$ENV_FILE"
  ok "已为 DeepSeek 生成独立的匿名用户隔离密钥"
fi
if ! grep -Eq '^SEARXNG_SECRET=.{32,}$' "$ENV_FILE"; then
  command -v openssl >/dev/null 2>&1 || die "缺少 openssl，无法生成 SearXNG 运行密钥。"
  generated_searxng_secret="$(openssl rand -hex 32)"
  temp_env_file="$(mktemp)"
  grep -v '^SEARXNG_SECRET=' "$ENV_FILE" > "$temp_env_file"
  printf '\n# SearXNG 私网服务运行密钥\nSEARXNG_SECRET=%s\n' "$generated_searxng_secret" >> "$temp_env_file"
  chmod 600 "$temp_env_file"
  mv "$temp_env_file" "$ENV_FILE"
  ok "已为 SearXNG 生成独立的运行密钥"
fi
if ! grep -Eq '^RESEARCH_IMAGE_SANITIZER_SHARED_SECRET=.{32,}$' "$ENV_FILE"; then
  command -v openssl >/dev/null 2>&1 || die "缺少 openssl，无法生成图片清洗服务共享密钥。"
  generated_image_sanitizer_secret="$(openssl rand -hex 32)"
  temp_env_file="$(mktemp)"
  grep -v '^RESEARCH_IMAGE_SANITIZER_SHARED_SECRET=' "$ENV_FILE" > "$temp_env_file"
  printf '\n# backend 与隔离图片清洗服务之间的 HMAC 共享密钥\nRESEARCH_IMAGE_SANITIZER_SHARED_SECRET=%s\n' "$generated_image_sanitizer_secret" >> "$temp_env_file"
  chmod 600 "$temp_env_file"
  mv "$temp_env_file" "$ENV_FILE"
  ok "已为隔离图片清洗服务生成独立 HMAC 密钥"
fi

# shell 显式覆盖优先，其次读取 env 文件，最后使用与历史部署兼容的固定镜像名。
# 解析结果再导出给 Compose 与嵌套构建器，避免两边各自选了不同镜像。
configured_backend_image="$(grep '^BACKEND_IMAGE=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
configured_frontend_image="$(grep '^FRONTEND_IMAGE=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
configured_word_worker_image="$(grep '^WORD_WORKER_IMAGE=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
configured_image_sanitizer_image="$(grep '^IMAGE_SANITIZER_IMAGE=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
configured_searxng_image="$(grep '^SEARXNG_IMAGE=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
configured_mysql_image="$(grep '^MYSQL_IMAGE=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
configured_npm_registry="$(grep '^SUBJECT_AGENT_NPM_REGISTRY=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
configured_apk_mirror="$(grep '^SUBJECT_AGENT_APK_MIRROR=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
BACKEND_IMAGE="${BACKEND_IMAGE_OVERRIDE:-${configured_backend_image:-deploy-backend:latest}}"
FRONTEND_IMAGE="${FRONTEND_IMAGE_OVERRIDE:-${configured_frontend_image:-deploy-frontend:latest}}"
WORD_WORKER_IMAGE="${WORD_WORKER_IMAGE_OVERRIDE:-${configured_word_worker_image:-deploy-word-worker:latest}}"
IMAGE_SANITIZER_IMAGE="${IMAGE_SANITIZER_IMAGE_OVERRIDE:-${configured_image_sanitizer_image:-deploy-image-sanitizer:latest}}"
MYSQL_IMAGE="${MYSQL_IMAGE_OVERRIDE:-${configured_mysql_image:-subject-agent-mysql:8.0}}"
SEARXNG_IMAGE="${SEARXNG_IMAGE_OVERRIDE:-${configured_searxng_image:-subject-agent-searxng:latest}}"
export BACKEND_IMAGE FRONTEND_IMAGE WORD_WORKER_IMAGE IMAGE_SANITIZER_IMAGE MYSQL_IMAGE SEARXNG_IMAGE

select_npm_registry() {
  local candidate
  local -a candidates
  if [ -n "${SUBJECT_AGENT_NPM_REGISTRY:-}" ]; then
    candidates=("$SUBJECT_AGENT_NPM_REGISTRY")
  elif [ -n "$configured_npm_registry" ]; then
    candidates=("$configured_npm_registry")
  else
    # 官方源优先；仅在服务器无法建立连接时回退到国内镜像。package-lock 的
    # integrity 哈希仍由 npm 强制校验，镜像源不能静默替换依赖内容。
    candidates=("https://registry.npmjs.org" "https://registry.npmmirror.com")
  fi
  for candidate in "${candidates[@]}"; do
    if command -v curl >/dev/null 2>&1; then
      curl -fsS --connect-timeout 5 --max-time 8 "${candidate%/}/-/ping" >/dev/null 2>&1 || continue
    elif command -v wget >/dev/null 2>&1; then
      wget -q -T 8 -O /dev/null "${candidate%/}/-/ping" >/dev/null 2>&1 || continue
    fi
    SUBJECT_AGENT_NPM_REGISTRY="${candidate%/}"
    export SUBJECT_AGENT_NPM_REGISTRY
    ok "依赖构建源可用（${SUBJECT_AGENT_NPM_REGISTRY}）"
    return 0
  done
  die "npm 官方源与备用镜像均不可用。请检查服务器外网或在 ${ENV_FILE} 中配置 SUBJECT_AGENT_NPM_REGISTRY。"
}

select_apk_mirror() {
  local candidate speed speed_int best_speed=0 best_candidate=""
  local -a candidates
  if [ -n "${SUBJECT_AGENT_APK_MIRROR:-}" ]; then
    candidates=("$SUBJECT_AGENT_APK_MIRROR")
  elif [ -n "$configured_apk_mirror" ]; then
    candidates=("$configured_apk_mirror")
  else
    # 下载一个公开 APK 索引实测速率，而不是只判断 TCP 可连接；跨境链路常见的
    # “能连但每个包等几十秒”会让 LibreOffice 冷构建耗时数小时。
    candidates=("https://dl-cdn.alpinelinux.org/alpine" "https://mirrors.aliyun.com/alpine")
  fi
  for candidate in "${candidates[@]}"; do
    candidate="${candidate%/}"
    if command -v curl >/dev/null 2>&1; then
      speed="$(curl -fsSL --connect-timeout 5 --max-time 15 -o /dev/null -w '%{speed_download}' \
        "${candidate}/latest-stable/main/x86_64/APKINDEX.tar.gz" 2>/dev/null || printf '0')"
      speed_int="${speed%%.*}"
    elif command -v wget >/dev/null 2>&1; then
      wget -q -T 15 -O /dev/null "${candidate}/latest-stable/main/x86_64/APKINDEX.tar.gz" \
        >/dev/null 2>&1 || continue
      speed_int=1
    else
      speed_int=1
    fi
    case "$speed_int" in ''|*[!0-9]*) speed_int=0 ;; esac
    if [ "$speed_int" -gt "$best_speed" ]; then
      best_speed="$speed_int"
      best_candidate="$candidate"
    fi
  done
  [ -n "$best_candidate" ] \
    || die "Alpine 官方源与备用镜像均不可用。请检查服务器外网或在 ${ENV_FILE} 中配置 SUBJECT_AGENT_APK_MIRROR。"
  SUBJECT_AGENT_APK_MIRROR="$best_candidate"
  export SUBJECT_AGENT_APK_MIRROR
  ok "Word 系统包构建源可用（${SUBJECT_AGENT_APK_MIRROR}）"
}

select_searxng_image() {
  case "$SEARXNG_IMAGE" in
    docker.io/searxng/searxng:latest|ghcr.io/searxng/searxng:latest)
      die "禁止使用浮动 SearXNG latest 镜像；请使用本地构建的 subject-agent-searxng:latest 或已扫描的固定镜像。"
      ;;
  esac
  if docker image inspect "$SEARXNG_IMAGE" >/dev/null 2>&1; then
    ok "复用/重建已指定的 SearXNG 候选（${SEARXNG_IMAGE}）"
  else
    ok "将从固定上游摘要构建 SearXNG 候选（${SEARXNG_IMAGE}）"
  fi
}

# ── 3. 构建与启动 ──────────────────────────────────────────────
say "第 3 步：构建并启动服务（首次安装 LibreOffice、中文字体与 libvips 可需 10-30 分钟）"
# DEPLOY_SOURCE_COMMIT 必须由 rsync/发布调用方从最终本地提交显式传入；运行时身份
# 若另有注入也必须与它相等。拒绝读取远端旧 .git 或上一次 source-commit-current。
DEPLOY_SOURCE_COMMIT="${DEPLOY_SOURCE_COMMIT:-}"
RUNTIME_SOURCE_COMMIT="${RESEARCH_EVAL_SOURCE_COMMIT:-$DEPLOY_SOURCE_COMMIT}"
release_source_commit_is_bound "$DEPLOY_SOURCE_COMMIT" "$RUNTIME_SOURCE_COMMIT" \
  || die "正式评测必须由发布调用方设置本次最终源码的 DEPLOY_SOURCE_COMMIT（40 位小写十六进制），且 RESEARCH_EVAL_SOURCE_COMMIT 不得与其不同。"
RESEARCH_EVAL_SOURCE_COMMIT="$DEPLOY_SOURCE_COMMIT"
select_npm_registry
select_apk_mirror
select_searxng_image
prepare_rollback_images
compose build mysql backend word-worker image-sanitizer searxng
bash deploy/build-frontend-resilient.sh
compose --profile tools build migrate ops >/dev/null 2>&1 || compose --profile tools build migrate ops
compose pull --policy missing redis
if ! CONTAINER_SECURITY_EVIDENCE_DIR="$CONTAINER_SECURITY_EVIDENCE_DIR" \
  bash deploy/verify-container-security.sh --mode candidate; then
  # No service or migration has started yet. Preserve the running site and the
  # rollback snapshots; a failed evidence check must not restart old containers.
  ROLLBACK_ARMED=0
  die "候选镜像安全证据未通过；现有运行容器保持。请按实际 Image ID 收集完整漏洞报告和 SBOM、处理阻断项后重新部署。"
fi
RELEASE_COMPOSE_FILE="$(cd "$CONTAINER_SECURITY_EVIDENCE_DIR" && pwd -P)/release-images.json"
[ -f "$RELEASE_COMPOSE_FILE" ] && [ ! -L "$RELEASE_COMPOSE_FILE" ] \
  || die "候选安全门通过但 digest-only Compose 覆盖文件缺失或为符号链接；已停止发布。"
export CONTAINER_SECURITY_EVIDENCE_DIR RELEASE_COMPOSE_FILE
ok "后续迁移、工具容器和应用启动统一使用已扫描的不可变 Image ID"
RESEARCH_EVAL_MIGRATION_HEAD="$(find backend/drizzle -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]_*.sql' -print | sort | tail -1 | xargs basename | sed 's/\.sql$//')"
RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST="$(docker image inspect "$BACKEND_IMAGE" --format '{{.Id}}')"
case "$RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST" in sha256:[0-9a-f][0-9a-f]*) ;; *) die "无法取得 backend 运行镜像摘要，已停止发布。" ;; esac
[ "$(publication_protocol_for_image "$RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST" || true)" = V1 ] \
  || die "目标镜像未能证明 API 与摄取 worker 均支持上传发布协议 v1，已停止发布。"
export DEPLOY_SOURCE_COMMIT RESEARCH_EVAL_SOURCE_COMMIT RESEARCH_EVAL_MIGRATION_HEAD RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST
ok "镜像构建完成"
# MySQL/Redis 保持原容器与持久卷；SearXNG 必须重建进程才能重新读取挂载的
# settings.yml。只执行普通 up 会让新配置已落盘但运行时仍沿用旧引擎池。
ROLLBACK_ARMED=1
compose up -d mysql redis >/dev/null
compose up -d --force-recreate searxng >/dev/null
ok "数据库、缓存与联网检索已启动，等待其就绪…"
for i in $(seq 1 60); do
  if compose exec -T mysql sh -c 'mysqladmin ping -uroot -p"$MYSQL_ROOT_PASSWORD"' >/dev/null 2>&1; then
    ok "数据库已就绪"; break
  fi
  [ "$i" -eq 60 ] && die "数据库 60 秒内没有就绪。请执行 docker compose -f $COMPOSE_FILE --env-file $ENV_FILE logs mysql 查看原因。"
  sleep 2
done
enforce_runtime_database_grants \
  || die "无法把数据库运行账号收敛为 SELECT/INSERT/UPDATE/DELETE 最小权限；已在任何新 DDL 前停止发布。"
ok "数据库运行账号已收敛为最小 DML 权限；DDL 仅由迁移容器持有"

# MySQL 就绪后、任何 DDL 之前读取可信账本。查询失败不能用 0 冒充旧头。
ROLLBACK_MIGRATION_LEDGER_COUNT="$(migration_ledger_count_strict || true)"
case "$ROLLBACK_MIGRATION_LEDGER_COUNT" in ''|*[!0-9]*) die "无法读取部署前迁移账本，已停止发布。" ;; esac
SOURCE_MIGRATION_COUNT="$(find backend/drizzle -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]_*.sql' | wc -l | tr -d '[:space:]')"
case "$SOURCE_MIGRATION_COUNT" in ''|*[!0-9]*) die "无法读取源码迁移数量，已停止发布。" ;; esac
SOURCE_MIGRATION_HASHES="$(find backend/drizzle -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]_*.sql' -print | sort | while IFS= read -r migration; do sha256sum "$migration" | cut -d ' ' -f 1; done)"
APPLIED_MIGRATION_HASHES=""
if [ "$ROLLBACK_MIGRATION_LEDGER_COUNT" -gt 0 ]; then
  APPLIED_MIGRATION_HASHES="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select hash from __drizzle_migrations order by created_at,id;"' 2>/dev/null | tr -d '\r')" \
    || die "无法读取部署前迁移哈希，已停止发布。"
fi
MIGRATION_PLAN="$(classify_migration_plan "$SOURCE_MIGRATION_COUNT" "$ROLLBACK_MIGRATION_LEDGER_COUNT" "$SOURCE_MIGRATION_HASHES" "$APPLIED_MIGRATION_HASHES" || true)"
case "$MIGRATION_PLAN" in
  PENDING) ROLLBACK_PENDING_MIGRATIONS=1 ;;
  NOOP) ;;
  *) die "源码迁移不是生产账本的完整哈希前缀，已拒绝回退、改写或遗漏迁移的发布。" ;;
esac
ROLLBACK_PRODUCT_BATCH_RUN_COUNT="$(product_batch_run_count_strict || true)"
case "$ROLLBACK_PRODUCT_BATCH_RUN_COUNT" in
  ''|*[!0-9]*) die "无法读取部署前 product batch 运行数，已在切换新应用前停止发布。" ;;
esac

# 旧数据库如果在本次发布前就已存在半迁移，必须在备份或迁移镜像构建失败之前
# 识别出来。否则退出回滚会误把 window=0 当作“数据库未变”并重新拉起旧应用。
abort_partial_revision_migration
abort_partial_eval_migration
abort_partial_academic_achievement_migration
abort_partial_textbook_migration
abort_partial_video_migration
abort_partial_journal_navigation_migration
abort_partial_academic_event_migration
abort_partial_frontier_detail_migration
abort_partial_expert_profile_migration
abort_partial_help_content_migration
abort_partial_journal_detail_migration
abort_partial_academic_competition_migration
abort_partial_academic_salon_migration
abort_partial_academic_forum_migration
abort_partial_academic_seminar_migration
abort_partial_academic_workshop_migration
abort_partial_research_eval_budget_governor_migration
abort_partial_research_eval_retry_lineage_migration
abort_partial_research_eval_judge_result_migration
abort_partial_research_eval_dispatch_migration
abort_partial_research_eval_product_lineage_migration
abort_partial_research_eval_management_index_migration
abort_partial_open_academic_resource_provenance_migration
abort_partial_metadata_import_batches_migration
abort_partial_graph_update_tasks_migration
abort_partial_research_index_jobs_migration
abort_partial_research_embedding_space_migration
abort_partial_research_replan_scope_migration

abort_partial_research_replan_operation_migration

abort_partial_research_replan_generation_migration

# 0045 会把旧 reservation 明细回填到 run 汇总，0046 会冻结 retry lineage，
# 0047 会拒绝无法重建真实输出 hash/呈现位置决策的历史 succeeded Judge 调用，
# 0048 会冻结一次性外发许可、未知用量悲观结算与后续对账状态，0049 会在既有
# case trace 上冻结完整产品血缘 hash 与安全计数，0050 为跨项目评测管理聚合建立
# 全局创建时间索引。
# 迁移窗口内旧 backend/eval-worker 继续写入会在回填之后制造账实漂移，因此在备份和
# 第一条 DDL 前先停掉这两个唯一会写评测运行/预算的旧进程。DDL 尚未开始时任何失败
# 都会由统一回滚逻辑重新拉起部署前镜像；DDL 开始后仍按既有规则 fail-closed。
quiesce_publication_writers \
  || die "无法确认入口、上传 API 与旧摄取 worker 已按顺序停止，已拒绝切换版本。"
ROLLBACK_PUBLICATION_BEFORE="$(publication_database_state_strict || true)"
publication_rollback_is_compatible V1 "$ROLLBACK_PUBLICATION_BEFORE" \
  || die "无法可信读取上传发布状态或存在不支持的协议，已停止发布并保留数据库与对象。"
WRITER_QUIESCE_SERVICES="$(release_writer_quiesce_scope "$MIGRATION_PLAN" || true)"
case "$WRITER_QUIESCE_SERVICES" in
  "eval-worker"|"eval-worker backend") ;;
  *) die "无法判定旧评测写入进程的暂停范围，已停止发布。" ;;
esac
read -r -a writer_quiesce_services <<< "$WRITER_QUIESCE_SERVICES"
writer_quiesce_services+=(graph-update-worker)
writer_quiesce_services+=(index-worker)
compose stop "${writer_quiesce_services[@]}" >/dev/null 2>&1 \
  || die "无法暂停旧评测、图谱或向量索引写入进程，已拒绝让新 backend 与旧 worker 并存。"
if [ "$MIGRATION_PLAN" = "PENDING" ]; then
  ok "旧 backend、eval-worker、graph-update-worker 与 index-worker 已暂停，迁移进入无写入窗口"
else
  ok "本次无 DDL；旧 backend 保持在线，旧 eval-worker、graph-update-worker 与 index-worker 已暂停并等待原子切换"
fi

# ── 4. 建表 ────────────────────────────────────────────────────
say "第 4 步：建立数据表"
# 每次迁移前自动做一份一致性备份到 backup-data 命名卷。应用镜像可以自动回滚；
# 数据库遇到极端迁移事故时也有可恢复底稿，不再靠人临时想起先导出。
if MIGRATION_BACKUP_OUTPUT="$(compose --profile backup run --rm --entrypoint sh backup /usr/local/bin/backup.sh 2>&1)"; then
  parsed_backup_ref="$(printf '%s\n' "$MIGRATION_BACKUP_OUTPUT" | sed -n 's/^备份完成：\([^（]*\).*/\1/p' | tail -1)"
  [ -z "$parsed_backup_ref" ] || MIGRATION_BACKUP_REF="$parsed_backup_ref"
else
  die "迁移前数据库备份失败，已停止发布，未执行任何迁移。"
fi
ok "迁移前数据库备份已写入 backup-data 卷（${MIGRATION_BACKUP_REF}）"
# 注意：迁移服务属于 tools 分组，不会随后端一起重建。
# 漏了这一步会出现"提示成功但表没建出来"，是最容易踩的坑。
abort_partial_revision_migration
abort_partial_eval_migration
abort_partial_academic_achievement_migration
abort_partial_textbook_migration
abort_partial_video_migration
abort_partial_journal_navigation_migration
abort_partial_academic_event_migration
abort_partial_frontier_detail_migration
abort_partial_expert_profile_migration
abort_partial_help_content_migration
abort_partial_journal_detail_migration
abort_partial_academic_competition_migration
abort_partial_academic_salon_migration
abort_partial_academic_forum_migration
abort_partial_academic_seminar_migration
abort_partial_academic_workshop_migration
abort_partial_research_eval_budget_governor_migration
abort_partial_research_eval_retry_lineage_migration
abort_partial_research_eval_judge_result_migration
abort_partial_research_eval_dispatch_migration
abort_partial_research_eval_product_lineage_migration
abort_partial_research_eval_management_index_migration
# 0052 可能在镜像重建后、迁移执行前已留下部分外部资源血缘字段；先于第一条 DDL 再核验一次。
abort_partial_open_academic_resource_provenance_migration
abort_partial_metadata_import_batches_migration
abort_partial_graph_update_tasks_migration
abort_partial_research_index_jobs_migration
abort_partial_research_embedding_space_migration
abort_partial_research_replan_scope_migration

abort_partial_research_replan_operation_migration
abort_partial_research_replan_generation_migration
# 0022 为全文证据引入强约束。历史版本曾允许客户端伪造 fulltext；如果数据库里
# 已存在无法溯源的旧记录，必须先人工核验，不能让迁移脚本静默赋予可信身份。
EVIDENCE_REGION_TABLE_EXISTS=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name=\"evidence_regions\";"' 2>/dev/null | tr -d '[:space:]')
CLAIM_EVIDENCE_TABLE_EXISTS=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name=\"claim_evidence\";"' 2>/dev/null | tr -d '[:space:]')
if [ "${EVIDENCE_REGION_TABLE_EXISTS:-0}" = "0" ] && [ "${CLAIM_EVIDENCE_TABLE_EXISTS:-0}" = "1" ]; then
  LEGACY_FULLTEXT_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select count(*) from claim_evidence where evidence_kind=\"fulltext\";"' 2>/dev/null | tr -d '[:space:]')
  [ "${LEGACY_FULLTEXT_COUNT:-0}" = "0" ] || die "发现 ${LEGACY_FULLTEXT_COUNT} 条未绑定真实分片的历史全文证据。请先人工核验/迁移，已拒绝静默升级。"
fi
# 所有备份和半迁移预检均已完成。从这条语句开始，迁移容器可能执行第一个
# ALTER；即使账本尚未增加，image-only rollback 也不再安全。
ROLLBACK_MIGRATION_WINDOW_ENTERED=1
if ! compose run --rm migrate >/dev/null 2>&1; then
  abort_partial_revision_migration
  abort_partial_eval_migration
  abort_partial_academic_achievement_migration
  abort_partial_textbook_migration
  abort_partial_video_migration
  abort_partial_journal_navigation_migration
  abort_partial_academic_event_migration
  abort_partial_frontier_detail_migration
  abort_partial_expert_profile_migration
  abort_partial_help_content_migration
  abort_partial_journal_detail_migration
  abort_partial_academic_competition_migration
  abort_partial_academic_salon_migration
  abort_partial_academic_forum_migration
  abort_partial_academic_seminar_migration
  abort_partial_academic_workshop_migration
  abort_partial_research_eval_budget_governor_migration
  abort_partial_research_eval_retry_lineage_migration
  abort_partial_research_eval_judge_result_migration
  abort_partial_research_eval_dispatch_migration
  abort_partial_research_eval_product_lineage_migration
  abort_partial_research_eval_management_index_migration
  abort_partial_open_academic_resource_provenance_migration
  abort_partial_metadata_import_batches_migration
  abort_partial_graph_update_tasks_migration
  abort_partial_research_index_jobs_migration
  abort_partial_research_embedding_space_migration
  abort_partial_research_replan_scope_migration
  abort_partial_research_replan_operation_migration
  abort_partial_research_replan_generation_migration
  die "数据库迁移命令失败。镜像回滚不等于数据库回滚；请先使用迁移前备份 ${MIGRATION_BACKUP_REF} 在隔离库核验，再查看 migrate 详细日志，禁止直接重复执行。"
fi
abort_partial_metadata_import_batches_migration
abort_partial_graph_update_tasks_migration
abort_partial_research_index_jobs_migration
abort_partial_research_embedding_space_migration
abort_partial_research_replan_scope_migration
abort_partial_research_replan_operation_migration
abort_partial_research_replan_generation_migration
TABLE_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\";"' 2>/dev/null | tr -d '[:space:]')
[ "${TABLE_COUNT:-0}" = "107" ] || die "生产数据库表基线异常（当前 ${TABLE_COUNT:-0} 张，应为 106 张应用表 + 1 张迁移账本 = 107 张）。请查看迁移输出。"
RESEARCH_TABLE_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name in (\"manuscript_proposals\",\"manuscript_proposal_sections\",\"agent_run_research_bindings\",\"agent_run_research_sources\",\"manuscript_drafts\",\"manuscript_draft_sections\");"' 2>/dev/null | tr -d '[:space:]')
[ "${RESEARCH_TABLE_COUNT:-0}" = "6" ] || die "科研建议、自动草稿与 Agent 血缘六表未完整迁移（当前 ${RESEARCH_TABLE_COUNT:-0}/6）。"
PLAN_TABLE_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name in (\"research_plans\",\"research_plan_versions\",\"research_plan_node_runs\",\"agent_run_commands\");"' 2>/dev/null | tr -d '[:space:]')
[ "${PLAN_TABLE_COUNT:-0}" = "4" ] || die "研究计划控制面四表未完整迁移（当前 ${PLAN_TABLE_COUNT:-0}/4）。"
REPLAN_TABLE_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name in (\"agent_run_replans\",\"agent_run_replan_nodes\");"' 2>/dev/null | tr -d '[:space:]')
[ "${REPLAN_TABLE_COUNT:-0}" = "2" ] || die "运行中约束修订两表未完整迁移（当前 ${REPLAN_TABLE_COUNT:-0}/2）。"
EVIDENCE_REGION_TABLE_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name=\"evidence_regions\";"' 2>/dev/null | tr -d '[:space:]')
[ "${EVIDENCE_REGION_TABLE_COUNT:-0}" = "1" ] || die "全文证据区域表未完整迁移。"
WORD_TABLE_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name in (\"research_word_artifacts\",\"research_word_jobs\",\"research_word_artifact_versions\");"' 2>/dev/null | tr -d '[:space:]')
[ "${WORD_TABLE_COUNT:-0}" = "3" ] || die "Word Artifact 三表未完整迁移（当前 ${WORD_TABLE_COUNT:-0}/3）。"
IMAGE_TABLE_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name in (\"project_attachments\",\"attachment_pages\",\"observation_runs\",\"observations\");"' 2>/dev/null | tr -d '[:space:]')
[ "${IMAGE_TABLE_COUNT:-0}" = "4" ] || die "科研图片附件与观察四表未完整迁移（当前 ${IMAGE_TABLE_COUNT:-0}/4）。"
CODE_TABLE_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name in (\"research_code_artifacts\",\"research_code_artifact_revisions\");"' 2>/dev/null | tr -d '[:space:]')
[ "${CODE_TABLE_COUNT:-0}" = "2" ] || die "科研代码 Artifact 两表未完整迁移（当前 ${CODE_TABLE_COUNT:-0}/2）。"
REVISION_TABLE_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name in (\"research_revision_jobs\",\"research_revision_patch_sets\",\"research_revision_patch_items\",\"research_revision_findings\",\"research_revision_patch_evidence\",\"research_revision_patch_decisions\");"' 2>/dev/null | tr -d '[:space:]')
[ "${REVISION_TABLE_COUNT:-0}" = "6" ] || die "证据约束修订六表未完整迁移（当前 ${REVISION_TABLE_COUNT:-0}/6）。"
EVAL_TABLE_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from information_schema.tables where table_schema=\"subject_agent\" and table_name in (\"research_eval_datasets\",\"research_eval_cases\",\"research_eval_runs\",\"research_eval_run_cases\",\"research_eval_model_calls\",\"research_eval_judge_pairs\",\"research_eval_metrics\",\"research_eval_case_traces\",\"research_eval_budget_reservations\");"' 2>/dev/null | tr -d '[:space:]')
[ "${EVAL_TABLE_COUNT:-0}" = "9" ] || die "科研评测权威账本九表未完整迁移（当前 ${EVAL_TABLE_COUNT:-0}/9）。"
ok "数据表已建好（${TABLE_COUNT} 张）"

# ── 5. 生产数据档位 ────────────────────────────────────────────
say "第 5 步：确认生产数据档位"
DATA_PROFILE="$(grep '^DEPLOY_DATA_PROFILE=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
DATA_PROFILE="${DATA_PROFILE:-production-real}"
case "$DATA_PROFILE" in
  production-real|customer) ;;
  *) die "DEPLOY_DATA_PROFILE 仅支持 production-real 或 customer；千级合成压测数据不得部署到生产（当前：${DATA_PROFILE}）" ;;
esac
ok "数据档位已明确：${DATA_PROFILE}（不会按磁盘大小隐式裁剪）"
# 模型配置读取有内置默认值，模型切换/管理端保存会按需建记录。
# 开发种子同时创建默认账号和演示内容，任何生产数据档位都不调用它。
ok "不导入演示账号或演示内容；正式管理员通过 create-admin 工具显式创建"

# ── 5.5 期刊数据 ───────────────────────────────────────────────
say "第 5 步之二：导入期刊数据"
# production-real 使用仓库内可核验期刊；customer 使用挂载到 /data/import 的甲方清单。
JOURNAL_IMPORT_FILE="$(grep '^DEPLOY_JOURNAL_IMPORT_FILE=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
JOURNAL_IMPORT_FILE="${JOURNAL_IMPORT_FILE:-samples/journals-real.csv}"
JOURNAL_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from subject_agent.subject_databases;"' 2>/dev/null | tr -d '[:space:]')
if [ "$DATA_PROFILE" = "customer" ]; then
  case "$JOURNAL_IMPORT_FILE" in
    /data/import/*) ;;
    *) die "customer 数据档位的 DEPLOY_JOURNAL_IMPORT_FILE 必须位于 /data/import/ 下。请把甲方 CSV 放进 deploy/import。" ;;
  esac
  compose run --rm --entrypoint test ops -r "$JOURNAL_IMPORT_FILE" >/dev/null 2>&1 \
    || die "甲方期刊清单不可读：${JOURNAL_IMPORT_FILE}。请检查 deploy/import 挂载与文件名。"
  if compose run --rm --entrypoint node ops backend/dist/tools/journal-import.js "$JOURNAL_IMPORT_FILE" >/dev/null 2>&1; then
    JOURNAL_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from subject_agent.subject_databases;"' 2>/dev/null | tr -d '[:space:]')
    ok "甲方期刊清单已幂等导入（当前共 ${JOURNAL_COUNT} 种）"
  else
    die "甲方期刊清单导入失败；为防止带错数据上线，发布已停止。"
  fi
elif [ "${JOURNAL_COUNT:-0}" -lt 100 ]; then
  if compose run --rm --entrypoint node ops backend/dist/tools/journal-import.js "$JOURNAL_IMPORT_FILE" >/dev/null 2>&1; then
    JOURNAL_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from subject_agent.subject_databases;"' 2>/dev/null | tr -d '[:space:]')
    ok "内置真实期刊数据已导入（共 ${JOURNAL_COUNT} 种）"
  else
    warn "期刊数据导入失败，网站仍可使用，可稍后在后台手动导入"
  fi
else
  ok "期刊数据已存在（共 ${JOURNAL_COUNT} 种），跳过导入"
fi

# ── 5.4 知识图谱首次初始化 ─────────────────────────────────────
say "第 5 步之三：初始化知识图谱"
GRAPH_ACTIVE_COUNT=$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select count(*) from subject_agent.graph_builds where status=\"active\";"' 2>/dev/null | tr -d '[:space:]')
if [ "${GRAPH_ACTIVE_COUNT:-0}" -eq 0 ]; then
  compose run --rm --entrypoint node ops backend/dist/tools/build-graph.js \
    || die "知识图谱首次构建失败。发布已停止，请查看图谱构建日志。"
  ok "知识图谱首次版本已构建并激活"
else
  ok "知识图谱已有 active 版本，跳过首次构建"
fi

# ── 5.6 问答模型 ───────────────────────────────────────────────
say "第 5 步之四：设置问答模型"
# 只有允许自动路由的普通模型才可写入默认配置。Claude、GPT 和学校自定义
# 通道都是手选付费/定制通道，不能因为配了密钥就静默接管默认问答。
if grep -Eq '^(LLM_API_KEY|SILICONFLOW_API_KEY|DEEPSEEK_API_KEY)=.+' "$ENV_FILE"; then
  if MODEL_PROBE_OUTPUT="$(compose run --rm --entrypoint node ops backend/dist/tools/llm-switch.js --preset auto 2>&1)"; then
    ok "已按配置的密钥自动选定可用模型"
  else
    printf '%s\n' "$MODEL_PROBE_OUTPUT" | tail -20 >&2
    if [ "${ALLOW_DEGRADED_LLM:-false}" = "true" ]; then
      warn "模型供应商未通过真实调用探测；已按 ALLOW_DEGRADED_LLM=true 继续发布"
    else
      die "已配置模型密钥，但没有任何普通问答模型通过真实调用。为避免上线后全部不可用，发布已停止；确认是外部供应商故障且仍需发布时可显式设置 ALLOW_DEGRADED_LLM=true。"
    fi
  fi
elif grep -Eq '^(CLAUDE_API_KEY|OPENAI_API_KEY|CUSTOM_LLM_API_KEY)=.+' "$ENV_FILE"; then
  ok "已配置手动选择的 Claude/GPT/学校模型通道，保留既有默认模型不变"
else
  warn "未配置任何模型密钥，智能问答会提示「正在接入中」；其余功能不受影响"
fi

# ── 6. 启动应用并自检 ──────────────────────────────────────────
say "第 6 步：启动网站"
# backend 重建后 Compose 会分配新的私网 IP；同名 latest 标签不会让 Compose 自动
# 重建配置未变化的 frontend，旧 Nginx 因而可能继续缓存已失效的 backend IP 并持续 502。
# API、前端、清洗服务与八个 worker 必须作为同一发布单元强制重建，
# 确保同一后端镜像里的迁移契约、worker 二进制和服务发现同时生效。
application_internal_services=(image-sanitizer backend ingestion-worker index-worker summary-worker revision-worker eval-worker graph-update-worker word-worker image-worker)
compose up --no-start --no-build --no-deps --force-recreate "${application_internal_services[@]}" >/dev/null \
  || die "无法创建候选应用容器；入口保持关闭，进入受控回滚。"
publication_staged_pair_is_bound "$RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST" \
  || die "候选 API/worker 镜像、启动命令、停止状态或数据挂载不符合发布契约；拒绝启动，进入受控回滚。"
ROLLBACK_NEW_APPLICATION_STARTED=1
if ! compose start "${application_internal_services[@]}" >/dev/null; then
  restore_rollback_images || die "新版本容器启动失败，且部署前镜像也未恢复健康；应用已 fail-closed 停止。"
  if [ "$ROLLBACK_APPLICATION_SCOPE" = "FAIL_CLOSED" ]; then
    die "新版本容器启动失败，且已触发不可回退边界；所有应用已 fail-closed 停止，请保留发布证据并前向修复。"
  fi
  die "新版本容器启动失败，已尝试恢复部署前镜像。请查看 compose logs。"
fi
verify_publication_runtime_pair "$RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST" \
  || die "新 API/摄取 worker 的实际镜像或上传协议不一致；入口保持关闭，进入受控回滚。"
compose up -d --no-build --no-deps --force-recreate frontend >/dev/null \
  || die "新前端启动失败，进入受控回滚。"
# Shell 覆盖是 Compose 的最高优先级，完成提示必须与实际绑定端口使用同一真源；
# 否则复用旧 env 文件做隔离/迁移部署时，网站已在新端口运行却提示旧地址。
PORT="${HTTP_PORT:-$(grep '^HTTP_PORT=' "$ENV_FILE" | cut -d= -f2-)}"
PUBLIC_ADDRESS="${PUBLIC_ORIGIN:-$(grep '^PUBLIC_ORIGIN=' "$ENV_FILE" | cut -d= -f2-)}"
READY=0
for i in $(seq 1 45); do
  if compose exec -T frontend wget -qO- http://127.0.0.1/api-health/ready >/dev/null 2>&1; then
    READY=1
    ok "后端自检通过"; break
  fi
  sleep 2
done
if [ "$READY" -ne 1 ] || ! compose exec -T frontend wget -qO /dev/null http://127.0.0.1/; then
  restore_rollback_images || die "新版本未通过就绪探针，且部署前镜像也未恢复健康；应用已 fail-closed 停止。"
  if [ "$ROLLBACK_APPLICATION_SCOPE" = "FAIL_CLOSED" ]; then
    die "新版本未通过就绪探针，且已触发不可回退边界；所有应用已 fail-closed 停止，请保留发布证据并前向修复。"
  fi
  die "新版本 90 秒内未通过就绪探针，已尝试恢复部署前镜像。请查看 backend/frontend 日志。"
fi
ok "网站首页可以打开"
say "第 7 步：执行生产发布验收"
if ! bash deploy/verify-release.sh; then
  restore_rollback_images || die "新版本验收失败，且部署前镜像也未恢复健康；应用已 fail-closed 停止。"
  if [ "$ROLLBACK_APPLICATION_SCOPE" = "FULL" ]; then
    if [ "$ROLLBACK_EVAL_RESTORED" -eq 1 ]; then
      die "新版本未通过生产功能验收，已完整恢复部署前镜像。请查看 verify-release 输出后修复再发布。"
    fi
    die "新版本未通过生产功能验收；部署前网站已恢复，但 eval-worker 因旧版缺少可信发布身份保持停止。请修复后前向发布。"
  elif [ "$ROLLBACK_DATABASE_UNCHANGED" -eq 1 ]; then
    die "新版本未通过生产功能验收，且产品批次或上传发布协议不满足回滚条件；所有应用已 fail-closed 停止，请保留发布证据并前向修复。"
  fi
  die "新版本未通过生产功能验收，且数据库已进入迁移窗口；为避免旧应用误读新 schema，应用服务已停止。请执行前向修复，或使用同批数据库与对象备份成对恢复后再启动。"
fi
ok "数据库、文献摄取/摘要/证据修订/图谱更新/Word/图片 worker、隔离图片清洗、静态资产、模型选择器与联网检索均通过"
persist_release_source_commit_evidence \
  || die "新版本虽通过验收，但无法原子记录其源码提交证据；已进入安全回滚/前向修复路径。"
rm -f "$ROLLBACK_STATE_DIR/forward-fix-required"
ROLLBACK_ARMED=0
if [ -n "$ROLLBACK_BACKEND" ] || [ -n "$ROLLBACK_FRONTEND" ] || [ -n "$ROLLBACK_WORD_WORKER" ] || [ -n "$ROLLBACK_IMAGE_SANITIZER" ]; then
  ok "部署前回滚镜像已保留（版本 ${RELEASE_ID}）"
fi

# ── 完成 ───────────────────────────────────────────────────────
cat <<EOF

════════════════════════════════════════════════════════
  部署完成
════════════════════════════════════════════════════════

  配置的访问地址： ${PUBLIC_ADDRESS}
  本机测试： http://localhost:${PORT}

  首次部署后创建独立管理员（使用密码管理器生成强密码）：

     (
       set +x
       set -e
       read -r -p '正式管理员账号: ' ADMIN_USER
       read -r -s -p '正式管理员强密码: ' ADMIN_PASSWORD
       printf '\\n'
       export ADMIN_USER ADMIN_PASSWORD
       docker compose -f "$COMPOSE_FILE" -f "$RELEASE_COMPOSE_FILE" --env-file "$ENV_FILE" \\
         run --rm --no-deps -e ADMIN_USER -e ADMIN_PASSWORD \\
         --entrypoint node ops backend/dist/tools/create-admin.js
     )

  本次部署未创建默认账号，也不会自动删除既有账号。
  若旧环境曾使用开发种子，先备份并预览测试账号清理范围，再人工确认处理：

     docker compose -f "$COMPOSE_FILE" -f "$RELEASE_COMPOSE_FILE" --env-file "$ENV_FILE" \\
       run --rm --no-deps -e CONFIRM= --entrypoint node ops \\
       backend/dist/tools/cleanup-test-data.js

  要接入学校的 AI 模型、数据库或换服务器，看这份文档：
     docs/delivery/deployment.md

════════════════════════════════════════════════════════

EOF
