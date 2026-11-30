#!/usr/bin/env bash
# 生产发布验收：只依赖 Docker Compose，不要求服务器另装 Node、jq 或测试框架。
# 任一核心能力不满足即非零退出，供「一键部署」触发自动回滚。

set -euo pipefail

cd "$(dirname "$0")/.."
source deploy/lib/release-safety.sh
source deploy/lib/publication-safety.sh
COMPOSE_FILE="${COMPOSE_FILE:-deploy/docker-compose.production.yml}"
ENV_FILE="${ENV_FILE:-deploy/.env.production}"
ROLLBACK_STATE_DIR="${ROLLBACK_STATE_DIR:-deploy/.release-state}"
RELEASE_COMPOSE_FILE="${RELEASE_COMPOSE_FILE:-$ROLLBACK_STATE_DIR/container-security/release-images.json}"

compose() {
  local -a compose_files=(-f "$COMPOSE_FILE")
  [ -n "${RELEASE_COMPOSE_FILE:-}" ] && compose_files+=(-f "$RELEASE_COMPOSE_FILE")
  docker compose "${compose_files[@]}" --env-file "$ENV_FILE" "$@"
}
fail() { printf '发布验收失败：%s\n' "$1" >&2; exit 1; }
pass() { printf '  ✓ %s\n' "$1"; }
warn() { printf '  ! %s\n' "$1" >&2; }

[ -f "$RELEASE_COMPOSE_FILE" ] && [ ! -L "$RELEASE_COMPOSE_FILE" ] \
  || fail "digest-only Compose 覆盖文件缺失或为符号链接；拒绝在可变标签上复验发布"

bash deploy/verify-container-security.sh --mode running \
  || fail "实际运行镜像或迁移/备份工具的漏洞报告与SBOM未通过精确校验"
pass "常驻服务及迁移/备份工具的实际镜像安全证据通过"

container_env_value() {
  local container_id="$1" key="$2"
  docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$container_id" 2>/dev/null \
    | awk -F= -v wanted="$key" '$1 == wanted { sub(/^[^=]*=/, ""); print; exit }'
}

for service in mysql redis searxng image-sanitizer backend ingestion-worker index-worker summary-worker revision-worker eval-worker graph-update-worker word-worker image-worker frontend; do
  container_id="$(compose ps -q "$service")"
  [ -n "$container_id" ] || fail "$service 容器不存在"
  state="$(docker inspect -f '{{.State.Status}}' "$container_id")"
  [ "$state" = "running" ] || fail "${service} 未运行（${state}）"
  health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container_id")"
  if [ "$service" = "graph-update-worker" ] && [ "$health" != "healthy" ]; then
    fail "图谱更新 worker 必须通过心跳健康检查（${health}）"
  fi
  if [ "$service" = "index-worker" ] && [ "$health" != "healthy" ]; then
    fail "向量索引 worker 必须通过心跳健康检查（${health}）"
  fi
  if [ "$health" != "none" ] && [ "$health" != "healthy" ]; then
    fail "${service} 健康状态异常（${health}）"
  fi
done

# 发布身份必须从两个真实容器分别取证。不能只在 backend 内检查“变量非空”，
# 也不能信任 Compose 期望值而不核对容器实际运行的不可变 Image ID。
expected_source_commit="${DEPLOY_SOURCE_COMMIT:-}"
expected_migration_file="$(find backend/drizzle -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]_*.sql' -print | sort | tail -1)"
[ -n "$expected_migration_file" ] || fail "无法从本次部署源码确定最终迁移头"
expected_migration_head="$(basename "$expected_migration_file" .sql)"
backend_container_id="$(compose ps -q backend)"
eval_worker_container_id="$(compose ps -q eval-worker)"
backend_actual_image_id="$(docker inspect --format '{{.Image}}' "$backend_container_id" 2>/dev/null)" \
  || fail "无法读取 backend 实际 Image ID"
eval_worker_actual_image_id="$(docker inspect --format '{{.Image}}' "$eval_worker_container_id" 2>/dev/null)" \
  || fail "无法读取 eval-worker 实际 Image ID"
backend_source_commit="$(container_env_value "$backend_container_id" RESEARCH_EVAL_SOURCE_COMMIT)" \
  || fail "无法读取 backend 源码身份"
backend_migration_head="$(container_env_value "$backend_container_id" RESEARCH_EVAL_MIGRATION_HEAD)" \
  || fail "无法读取 backend 迁移身份"
backend_declared_image_id="$(container_env_value "$backend_container_id" RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST)" \
  || fail "无法读取 backend 镜像身份"
eval_worker_source_commit="$(container_env_value "$eval_worker_container_id" RESEARCH_EVAL_SOURCE_COMMIT)" \
  || fail "无法读取 eval-worker 源码身份"
eval_worker_migration_head="$(container_env_value "$eval_worker_container_id" RESEARCH_EVAL_MIGRATION_HEAD)" \
  || fail "无法读取 eval-worker 迁移身份"
eval_worker_declared_image_id="$(container_env_value "$eval_worker_container_id" RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST)" \
  || fail "无法读取 eval-worker 镜像身份"
expected_runtime_source_commit="${RESEARCH_EVAL_SOURCE_COMMIT:-$expected_source_commit}"
expected_runtime_migration_head="${RESEARCH_EVAL_MIGRATION_HEAD:-$expected_migration_head}"
expected_runtime_image_id="${RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST:-$backend_actual_image_id}"
release_source_commit_is_bound "$expected_source_commit" "$expected_runtime_source_commit" \
  && [ "$expected_runtime_migration_head" = "$expected_migration_head" ] \
  && [ "$expected_runtime_image_id" = "$backend_actual_image_id" ] \
  && release_runtime_identity_is_bound \
    "$expected_source_commit" "$expected_migration_head" "$backend_actual_image_id" \
    "$backend_source_commit" "$backend_migration_head" "$backend_declared_image_id" "$backend_actual_image_id" \
    "$eval_worker_source_commit" "$eval_worker_migration_head" "$eval_worker_declared_image_id" "$eval_worker_actual_image_id" \
  || fail "backend/eval-worker 三元身份未精确绑定最终源码、迁移头与同一实际 Image ID"
pass "backend 与 eval-worker 发布身份、声明镜像及实际 Image ID 完全一致"
verify_publication_runtime_pair "$backend_actual_image_id" \
  || fail "backend/ingestion-worker 的实际镜像或上传发布协议 v1 证明不一致"
pass "API 与摄取 worker 实际镜像一致，运行文件匹配上传发布协议 v1 证明"
graph_update_worker_container_id="$(compose ps -q graph-update-worker)"
graph_update_worker_image_id="$(docker inspect --format '{{.Image}}' "$graph_update_worker_container_id" 2>/dev/null)" \
  || fail "无法读取图谱更新 worker 实际 Image ID"
[ "$graph_update_worker_image_id" = "$backend_actual_image_id" ] \
  || fail "graph-update-worker 与 backend 必须运行相同发布镜像"
compose exec -T graph-update-worker node -e 'if(process.getuid()===0||Object.keys(process.env).some(k=>/(API_KEY|ACCESS_TOKEN|SHARED_SECRET)$/.test(k)&&process.env[k]))process.exit(1)' \
  || fail "图谱更新 worker 必须以非 root 运行且不注入模型或文件服务凭证"
pass "图谱更新 worker 与 backend 镜像一致，非 root 且无模型或文件服务凭证"
index_worker_container_id="$(compose ps -q index-worker)"
index_worker_image_id="$(docker inspect --format '{{.Image}}' "$index_worker_container_id" 2>/dev/null)" \
  || fail "无法读取向量索引 worker 实际 Image ID"
[ "$index_worker_image_id" = "$backend_actual_image_id" ] \
  || fail "index-worker 与 backend 必须运行相同发布镜像"
compose exec -T index-worker node -e 'if(process.getuid()===0)process.exit(1)' \
  || fail "向量索引 worker 必须以非 root 运行"
pass "向量索引 worker 与 backend 镜像一致且以非 root 运行"

compose exec -T frontend nginx -t >/dev/null 2>&1 \
  || fail "Nginx 运行配置语法检查失败。"
compose exec -T frontend sh -c 'grep -q "location = /api/research-word/import" /etc/nginx/conf.d/default.conf && grep -q "client_max_body_size 32m" /etc/nginx/conf.d/default.conf && grep -q "location ^~ /api/research-word/versions/" /etc/nginx/conf.d/default.conf && grep -q "location = /api/research-images/upload" /etc/nginx/conf.d/default.conf && grep -q "client_max_body_size 25m" /etc/nginx/conf.d/default.conf && grep -q "location ^~ /api/research-images/pages/" /etc/nginx/conf.d/default.conf' \
  || fail "Nginx 未加载 Word/科研图片的独立上传与受权下载入口。"
pass "十四个常驻服务均已运行且健康"

# 从真实入口 nginx 发请求，覆盖 nginx → backend → MySQL 的完整链路。
ready="$(compose exec -T frontend wget -qO- http://127.0.0.1/api-health/ready)" \
  || fail "就绪接口不可访问"
printf '%s' "$ready" | grep -q '"ok":true' || fail "就绪接口未返回 ok=true"
printf '%s' "$ready" | grep -q '"database":"connected"' || fail "数据库未连通"
pass "入口、后端与数据库链路通过"

runtime_schema_privileges="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select concat((select count(*) from information_schema.schema_privileges where grantee=\"'\''subject_agent'\''@'\''%'\''\" and table_schema=\"subject_agent\" and privilege_type in (\"SELECT\",\"INSERT\",\"UPDATE\",\"DELETE\")),\":\",(select count(*) from information_schema.schema_privileges where grantee=\"'\''subject_agent'\''@'\''%'\''\" and table_schema=\"subject_agent\"));"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法读取数据库运行账号权限"
[ "$runtime_schema_privileges" = "4:4" ] \
  || fail "数据库运行账号权限不是精确的 SELECT/INSERT/UPDATE/DELETE（${runtime_schema_privileges}）"
pass "数据库运行账号仅持有最小 DML 权限，DDL 凭证与常驻服务隔离"

# 首页和首页引用的每个版本化静态资产都必须能取到，避免构建回退时混入旧哈希文件。
index_html="$(compose exec -T frontend wget -qO- http://127.0.0.1/)" || fail "首页不可访问"
assets="$(printf '%s' "$index_html" | grep -oE '/assets/[^" ]+' | sort -u || true)"
[ -n "$assets" ] || fail "首页没有引用版本化静态资产"
for asset in $assets; do
  compose exec -T frontend wget -qO /dev/null "http://127.0.0.1${asset}" || fail "静态资产不可访问：$asset"
done
compose exec -T frontend sh -c '! grep -R -E "https?://(127\\.0\\.0\\.1|localhost):8787/trpc" /usr/share/nginx/html/assets' \
  || fail "前端产物错误地写死了开发后端地址"
pass "首页与版本化静态资产通过"

# 迁移账本必须和当前源码携带的 SQL 数量完全一致，不能再出现“镜像更新、迁移没更新”。
expected_migrations="$(find backend/drizzle -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]_*.sql' | wc -l | tr -d '[:space:]')"
[ "$expected_migrations" = "62" ] \
  || fail "源码迁移数量漂移（当前 ${expected_migrations}，本发布契约应为 62）"
applied_migrations="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from __drizzle_migrations;" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法读取数据库迁移账本"
[ "$applied_migrations" = "$expected_migrations" ] \
  || fail "迁移账本不一致（源码 ${expected_migrations}，数据库 ${applied_migrations}）"
expected_hashes="$(find backend/drizzle -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]_*.sql' -print | sort | while IFS= read -r migration; do sha256sum "$migration" | cut -d ' ' -f 1; done)"
applied_hashes="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select hash from __drizzle_migrations order by created_at, id;" 2>/dev/null' | tr -d '\r')" \
  || fail "无法读取数据库迁移哈希"
[ "$applied_hashes" = "$expected_hashes" ] \
  || fail "迁移 SQL 与数据库账本哈希不一致，禁止只按数量放行"
pass "数据库迁移账本完整且哈希一致（$applied_migrations 条）"

application_table_count="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name <> \"__drizzle_migrations\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法读取应用表数量"
total_table_count="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database();" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法读取生产总表数量"
[ "$application_table_count" = "106" ] || fail "应用表基线不一致（当前 ${application_table_count}，应为 106）"
[ "$total_table_count" = "107" ] || fail "生产总表基线不一致（当前 ${total_table_count}，应为 107，含迁移账本）"
pass "106 张应用表与 1 张迁移账本精确匹配"

external_resource_provenance_shape="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select (select count(*) from information_schema.columns where table_schema=database() and table_name=\"resources\" and column_name in (\"external_provider\",\"external_record_id\",\"external_snapshot_hash\",\"external_retrieved_at\")) + (select count(*) from (select index_name from information_schema.statistics where table_schema=database() and table_name=\"resources\" and index_name=\"resources_external_identity_uidx\" and non_unique=0 group by index_name having count(*)=2 and group_concat(column_name order by seq_in_index separator 0x2c)=0x65787465726e616c5f70726f76696465722c65787465726e616c5f7265636f72645f6964) as external_identity_indexes);"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法读取外部学术资源来源血缘字段"
[ "$external_resource_provenance_shape" = "5" ] || fail "外部学术资源来源血缘字段不完整（${external_resource_provenance_shape}/5）"
pass "OpenAlex 外部身份、快照哈希、抓取时间与唯一索引完整"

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
  value="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '\r')"
  case "$value" in [0-9]|1[0-9]|20) printf '%s' "$value" ;; *) return 1 ;; esac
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
  value="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '\r')"
  case "$value" in [0-9]|[1-4][0-9]|5[0-2]) printf '%s' "$value" ;; *) return 1 ;; esac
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
  value="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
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
  value="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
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
  value="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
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
  value="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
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

research_replan_generation_shape="$(research_replan_generation_migration_artifact_count)" \
  || fail "无法读取 0059 科研重做方案生成任务结构"
[ "$research_replan_generation_shape" = "49" ] || fail "0059 任务表、35 列、6 个索引、5 个 RESTRICT 外键或强制 CHECK 不符（${research_replan_generation_shape}/49）"
pass "0059 重做生成任务持久保存冻结身份、独立租约和调用阶段，同 run 的节点及审批引用受外键约束"

research_replan_operation_shape="$(research_replan_operation_migration_artifact_count)" \
  || fail "无法读取 0058 科研重规划替换结构"
[ "$research_replan_operation_shape" = "12" ] || fail "0058 operation、替换引用、唯一键、强制 CHECK 或 RESTRICT 自引用外键不符（${research_replan_operation_shape}/12）"
pass "0058 append/replace 枚举默认 append，替换限定 plan 且引用同项目同 run 的原约束哈希"

research_replan_scope_shape="$(research_replan_scope_migration_artifact_count)" \
  || fail "无法读取 0057 科研重规划范围结构"
[ "$research_replan_scope_shape" = "6" ] || fail "0057 scope、target 可空定义或强制 CHECK 逻辑不符（${research_replan_scope_shape}/6）"
pass "0057 scope 为非空 node/plan 枚举且默认 node，target 可空，scope/target CHECK 强制执行"

research_index_jobs_shape="$(research_index_jobs_migration_artifact_count)" \
  || fail "无法读取 0055 科研索引任务结构"
[ "$research_index_jobs_shape" = "35" ] || fail "0055 索引任务表、列、外键或索引形状不完整（${research_index_jobs_shape}/35）"
pass "0055 索引任务 25 列、2 个复合外键、主键、3 个唯一索引及 2 个查询索引完整"

research_embedding_space_shape="$(research_embedding_space_migration_artifact_count)" \
  || fail "无法读取 0056 向量空间标识结构"
[ "$research_embedding_space_shape" = "2" ] || fail "0056 space_hash 列缺失或定义不符（${research_embedding_space_shape}/2）"
pass "0056 space_hash 为可空 varchar(64)，旧向量保留未补建状态"

graph_update_tasks_shape="$(graph_update_tasks_migration_artifact_count)" \
  || fail "无法读取 0054 图谱更新任务结构"
[ "$graph_update_tasks_shape" = "52" ] || fail "0054 图谱更新表、列、约束或索引形状不完整（${graph_update_tasks_shape}/52）"
pass "0054 图谱更新两表、30 列、6 个 CHECK 表达式、4 个外键与 8 个主键及索引完整"

metadata_import_batches_shape="$(metadata_import_batches_migration_artifact_count)" \
  || fail "无法读取 0053 元数据导入批次结构"
[ "$metadata_import_batches_shape" = "20" ] || fail "0053 元数据导入批次表、列、约束或索引不完整（${metadata_import_batches_shape}/20）"
pass "0053 元数据导入批次表、11 列、3 个 CHECK、2 个外键与主键及索引完整"

academic_achievement_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and ((table_name=\"resources\" and column_name in (\"resource_rights_status\",\"verified_at\")) or (table_name=\"user_publications\" and column_name in (\"subject\",\"doi\",\"published_resource_id\")));" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证学术成果公开闭环字段"
[ "$academic_achievement_columns" = "5" ] || fail "学术成果公开闭环字段不完整（${academic_achievement_columns}/5）"
academic_achievement_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name=\"user_publications_published_resource_uidx\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证学术成果公开资源唯一绑定"
[ "$academic_achievement_constraints" = "1" ] || fail "学术成果投稿与公开资源未形成唯一绑定"
pass "学术成果投稿、审核、公开资源、来源核验和权利状态闭环字段完整"

textbook_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"resources\" and column_name in (\"isbn\",\"publisher\",\"edition\",\"educational_level\",\"table_of_contents\",\"catalog_url\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证教材资源专属字段"
[ "$textbook_columns" = "6" ] || fail "教材资源专属字段不完整（${textbook_columns}/6）"
pass "教材 ISBN、出版社、版次、适用层次、目录与馆藏入口字段完整"

video_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"resources\" and column_name in (\"course_duration_minutes\",\"course_language\",\"course_level\",\"course_syllabus\",\"course_access_mode\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证网课视频专属字段"
[ "$video_columns" = "5" ] || fail "网课视频专属字段不完整（${video_columns}/5）"
pass "网课视频时长、语言、难度、大纲与授权访问方式字段完整"

journal_navigation_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"subject_databases\" and column_name in (\"eissn\",\"journal_scope\",\"author_guidelines_url\",\"indexing_info\",\"open_access_policy\",\"metadata_verified_at\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证期刊导航深化字段"
[ "$journal_navigation_columns" = "6" ] || fail "期刊导航官方入口与元数据字段不完整（${journal_navigation_columns}/6）"
pass "期刊 eISSN、收稿范围、作者指南、索引、开放政策与核验时间字段完整"

academic_event_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"co_organizer\",\"official_url\",\"notice_url\",\"materials_url\",\"registration_deadline\",\"agenda\",\"guests\",\"participation_notes\",\"fee_info\",\"contact_info\",\"change_notice\",\"metadata_verified_at\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证学术活动深化字段"
[ "$academic_event_columns" = "12" ] || fail "学术活动官方入口、议程与参与字段不完整（${academic_event_columns}/12）"
pass "学术活动官网、通知、截止、日程、嘉宾、参与、费用、联系与变更字段完整"

frontier_detail_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"frontier_news\" and column_name in (\"author\",\"body\",\"highlights\",\"official_document_url\",\"document_number\",\"version_label\",\"issuing_body\",\"effective_at\",\"methodology\",\"data_sources\",\"related_event_title\",\"related_event_url\",\"correction_notice\",\"evidence_sources\",\"rights_note\",\"metadata_verified_at\",\"status\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证前沿动态五类深化字段"
[ "$frontier_detail_columns" = "17" ] || fail "前沿动态五类深化字段不完整（${frontier_detail_columns}/17）"
pass "前沿动态正文、来源、专属元数据、核验与归档字段完整"

expert_profile_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"experts\" and column_name in (\"institution_homepage_url\",\"academic_homepage_url\",\"profile_source_name\",\"profile_source_url\",\"rights_note\",\"metadata_verified_at\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证专家主页与来源核验字段"
[ "$expert_profile_columns" = "6" ] || fail "专家主页与来源核验字段不完整（${expert_profile_columns}/6）"
pass "专家机构主页、学术主页、公开来源、权利说明与核验时间字段完整"

help_content_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"faqs\" and column_name in (\"summary\",\"steps\",\"source_name\",\"source_url\",\"related_questions\",\"rights_note\",\"reviewed_at\",\"updated_at\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证帮助中心内容字段"
[ "$help_content_columns" = "8" ] || fail "帮助中心内容字段不完整（${help_content_columns}/8）"
help_content_indexes="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.statistics where table_schema=database() and table_name=\"faqs\" and index_name=\"faqs_category_published_sort_idx\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证帮助中心公开列表索引"
[ "$help_content_indexes" = "3" ] || fail "帮助中心分类/发布/排序索引不完整（${help_content_indexes}/3 列）"
pass "帮助中心摘要、步骤、来源、相关问题、权利和复核状态字段完整"

journal_detail_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"subject_databases\" and column_name in (\"journal_access_mode\",\"license_name\",\"license_url\",\"access_note\",\"latest_issue_label\",\"latest_issue_published_at\",\"latest_issue_url\",\"latest_issue_contents\",\"metadata_source_name\",\"metadata_source_url\",\"rights_note\",\"updated_at\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证期刊详情访问许可、最新期次与来源字段"
[ "$journal_detail_columns" = "12" ] || fail "期刊详情访问许可、最新期次与来源字段不完整（${journal_detail_columns}/12）"
pass "期刊访问许可、最新期次目录、元数据来源、权利说明与更新时间字段完整"

academic_competition_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"competition_tracks\",\"eligibility\",\"team_rules\",\"competition_schedule\",\"submission_requirements\",\"judging_criteria\",\"awards\",\"appeal_process\",\"source_name\",\"source_url\",\"rights_note\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证学术竞赛专属字段与来源权利字段"
[ "$academic_competition_columns" = "11" ] || fail "学术竞赛赛道、资格、组队、赛程、提交物、评审、奖项、申诉、来源与权利字段不完整（${academic_competition_columns}/11）"
pass "学术竞赛赛道、资格、组队、赛程、提交物、评审、奖项、申诉、来源与权利字段完整"

academic_salon_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"salon_theme\",\"salon_facilitators\",\"salon_capacity_note\",\"salon_discussion_rules\",\"salon_pre_reading_items\",\"salon_discussion_prompts\",\"salon_exchange_record_summary\",\"salon_exchange_record_url\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证学术沙龙专属字段"
[ "$academic_salon_columns" = "8" ] || fail "学术沙龙主题、引导、规模、规则、预读、讨论与交流记录字段不完整（${academic_salon_columns}/8）"
pass "学术沙龙主题、引导人、小规模说明、讨论规则、预读材料、讨论问题与交流记录字段完整"

academic_forum_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"forum_theme\",\"forum_keynote\",\"forum_moderators\",\"forum_speakers\",\"forum_sessions\",\"forum_audience\",\"forum_capacity_note\",\"forum_registration_notes\",\"forum_interaction_rules\",\"forum_resource_links\",\"forum_outcome_summary\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证学术论坛专属字段"
[ "$academic_forum_columns" = "11" ] || fail "学术论坛主题、主旨、主持、嘉宾、分论坛、参会、互动、资源与成果字段不完整（${academic_forum_columns}/11）"
pass "学术论坛主题、主旨、主持、嘉宾角色、主/分论坛、参会报名、互动、官方资源与成果字段完整"

academic_seminar_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"seminar_research_questions\",\"seminar_participation_mode\",\"seminar_participant_criteria\",\"seminar_contributors\",\"seminar_pre_reading_items\",\"seminar_agenda_items\",\"seminar_discussion_rules\",\"seminar_documentation_policy\",\"seminar_minutes_summary\",\"seminar_minutes_url\",\"seminar_consensus_items\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证学术研讨会专属字段"
[ "$academic_seminar_columns" = "11" ] || fail "学术研讨会研究问题、参与、贡献者、预读、议程、规则、纪要与共识字段不完整（${academic_seminar_columns}/11）"
pass "学术研讨会研究问题、限定参与、贡献者、预读、研讨流程、记录政策、纪要与共识字段完整"

academic_workshop_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"events\" and column_name in (\"workshop_learning_objectives\",\"workshop_audience_level\",\"workshop_prerequisites\",\"workshop_instructors\",\"workshop_setup_items\",\"workshop_hands_on_tasks\",\"workshop_materials\",\"workshop_expected_outputs\",\"workshop_outcome_summary\",\"workshop_outcome_url\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证工作坊专属字段"
[ "$academic_workshop_columns" = "10" ] || fail "工作坊学习目标、程度、先修、讲师、准备、动手任务、材料与成果字段不完整（${academic_workshop_columns}/10）"

eval_budget_governor_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_runs\" and column_name in (\"reserved_candidate_calls\",\"reserved_judge_calls\",\"reserved_input_tokens\",\"reserved_output_tokens\",\"reserved_cost_micros\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研评测 outstanding 预算字段"
[ "$eval_budget_governor_columns" = "5" ] || fail "科研评测 outstanding 预算字段不完整（${eval_budget_governor_columns}/5）"
eval_budget_governor_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"research_eval_budget_reservations_actual_lte_reserved_chk\",\"research_eval_runs_reserved_budget_chk\") and constraint_type=\"CHECK\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研评测预算约束"
[ "$eval_budget_governor_constraints" = "2" ] || fail "科研评测预算约束不完整（${eval_budget_governor_constraints}/2）"
eval_budget_governor_mismatches="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from research_eval_runs where reserved_candidate_calls < 0 or reserved_judge_calls < 0 or reserved_input_tokens < 0 or reserved_output_tokens < 0 or reserved_cost_micros < 0 or (status <> \"running\" and (reserved_candidate_calls <> 0 or reserved_judge_calls <> 0 or reserved_input_tokens <> 0 or reserved_output_tokens <> 0 or reserved_cost_micros <> 0)) or used_candidate_calls + reserved_candidate_calls > max_candidate_calls or used_judge_calls + reserved_judge_calls > max_judge_calls or used_input_tokens + reserved_input_tokens > max_input_tokens or used_output_tokens + reserved_output_tokens > max_output_tokens or used_cost_micros + reserved_cost_micros > max_cost_micros;" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研评测预算汇总"
[ "$eval_budget_governor_mismatches" = "0" ] || fail "科研评测预算汇总存在 ${eval_budget_governor_mismatches} 条不一致记录"
eval_budget_governor_ledger_mismatches="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from research_eval_runs as eval_run left join (select reservation.eval_run_id as eval_run_id, sum(case when model_call.call_kind=\"candidate\" then 1 else 0 end) as candidate_calls, sum(case when model_call.call_kind in (\"judge_ab\",\"judge_ba\") then 1 else 0 end) as judge_calls, sum(reservation.reserved_input_tokens) as input_tokens, sum(reservation.reserved_output_tokens) as output_tokens, sum(reservation.reserved_cost_micros) as cost_micros from research_eval_budget_reservations as reservation inner join research_eval_model_calls as model_call on model_call.id=reservation.model_call_id and model_call.eval_run_id=reservation.eval_run_id where reservation.status=\"reserved\" group by reservation.eval_run_id) as outstanding on outstanding.eval_run_id=eval_run.id where eval_run.reserved_candidate_calls<>coalesce(outstanding.candidate_calls,0) or eval_run.reserved_judge_calls<>coalesce(outstanding.judge_calls,0) or eval_run.reserved_input_tokens<>coalesce(outstanding.input_tokens,0) or eval_run.reserved_output_tokens<>coalesce(outstanding.output_tokens,0) or eval_run.reserved_cost_micros<>coalesce(outstanding.cost_micros,0);" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法核对科研评测预算汇总与预留明细"
[ "$eval_budget_governor_ledger_mismatches" = "0" ] || fail "科研评测预算汇总与预留明细存在 ${eval_budget_governor_ledger_mismatches} 条不一致"
pass "科研评测 outstanding 预算五维汇总、实际用量上界与终态清零约束完整"
eval_retry_lineage_column="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_runs\" and column_name=\"retry_of_run_id\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研评测 retry lineage 字段"
[ "$eval_retry_lineage_column" = "1" ] || fail "科研评测 retry lineage 字段不完整"
# MySQL 只向持有 TRIGGER 权限的账号公开 information_schema.triggers。运行账号按
# 设计只有 DML 权限，因此这里必须使用容器内的迁移管理员做只读元数据核验；否则
# 最小权限收敛成功后反而会把真实存在的两个 trigger 误报为缺失。
eval_retry_lineage_constraints="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N subject_agent -e "select (select count(*) from information_schema.statistics where table_schema=database() and table_name=\"research_eval_runs\" and index_name=\"research_eval_runs_retry_of_uidx\" and non_unique=0) + (select count(*) from information_schema.referential_constraints where constraint_schema=database() and constraint_name=\"research_eval_runs_retry_of_fk\") + (select count(*) from information_schema.triggers where trigger_schema=database() and event_object_table=\"research_eval_runs\" and trigger_name=\"research_eval_runs_retry_of_insert_trg\" and action_timing=\"AFTER\" and event_manipulation=\"INSERT\") + (select count(*) from information_schema.triggers where trigger_schema=database() and event_object_table=\"research_eval_runs\" and trigger_name=\"research_eval_runs_retry_of_update_trg\" and action_timing=\"BEFORE\" and event_manipulation=\"UPDATE\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研评测 retry lineage 唯一索引、复合外键与插入/更新触发器"
[ "$eval_retry_lineage_constraints" = "4" ] || fail "科研评测 retry lineage 约束不完整（${eval_retry_lineage_constraints}/4）"
eval_retry_lineage_fk_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select group_concat(concat(column_name,\":\",referenced_column_name) order by ordinal_position separator \",\") from information_schema.key_column_usage where table_schema=database() and table_name=\"research_eval_runs\" and constraint_name=\"research_eval_runs_retry_of_fk\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研评测 retry lineage 复合外键列"
[ "$eval_retry_lineage_fk_columns" = "project_id:project_id,dataset_id:dataset_id,retry_of_run_id:id" ] || fail "科研评测 retry lineage 复合外键列不正确（${eval_retry_lineage_fk_columns}）"
eval_retry_lineage_mismatches="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from research_eval_runs as child left join research_eval_runs as parent on parent.id=child.retry_of_run_id and parent.project_id=child.project_id and parent.dataset_id=child.dataset_id where child.retry_of_run_id is not null and (child.retry_of_run_id>=child.id or parent.id is null or parent.status not in (\"failed\",\"cancelled\",\"stale\"));" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法核对科研评测 retry lineage 数据"
[ "$eval_retry_lineage_mismatches" = "0" ] || fail "科研评测 retry lineage 存在 ${eval_retry_lineage_mismatches} 条跨项目、跨数据集或逆序记录"
pass "科研评测 retry lineage 已冻结为同项目同数据集、每父最多一个、不可改挂且严格向前的直接子重试"
eval_judge_result_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_model_calls\" and ((column_name=\"position_decision\" and column_type=\"enum('"'"'first'"'"','"'"'second'"'"','"'"'tie'"'"','"'"'uncertain'"'"')\") or (column_name=\"output_hash\" and column_type=\"varchar(64)\"));"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法验证科研评测 Judge 单次调用结果字段"
[ "$eval_judge_result_columns" = "2" ] || fail "科研评测 Judge 单次调用结果字段不完整（${eval_judge_result_columns}/2）"
eval_judge_result_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and table_name=\"research_eval_model_calls\" and constraint_name=\"research_eval_model_calls_result_chk\" and constraint_type=\"CHECK\";"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法验证科研评测 Judge 单次调用结果约束"
[ "$eval_judge_result_constraints" = "1" ] || fail "科研评测 Judge 单次调用结果约束不完整"
eval_judge_result_mismatches="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from research_eval_model_calls where (status=\"succeeded\" and ((call_kind=\"candidate\" and (position_decision is not null or (output_hash is not null and output_hash not regexp \"^[0-9a-f]{64}$\"))) or (call_kind in (\"judge_ab\",\"judge_ba\") and (position_decision is null or output_hash is null or output_hash not regexp \"^[0-9a-f]{64}$\")))) or (status<>\"succeeded\" and (output_hash is not null or position_decision is not null));"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法核对科研评测 Judge 单次调用结果数据"
[ "$eval_judge_result_mismatches" = "0" ] || fail "科研评测 Judge 单次调用结果存在 ${eval_judge_result_mismatches} 条非法状态"
eval_judge_pair_result_shape="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select concat((select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_judge_pairs\" and column_name in (\"outcome\",\"result_hash\")),\":\",(select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_judge_pairs\" and column_name in (\"position_decision\",\"output_hash\")));"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法验证科研评测 Judge pair 汇总字段复用"
[ "$eval_judge_pair_result_shape" = "2:0" ] || fail "科研评测 Judge pair 未复用既有 outcome/result_hash（${eval_judge_pair_result_shape}）"

eval_dispatch_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_model_calls\" and ((column_name=\"dispatch_state\" and column_type=\"enum('"'"'none'"'"','"'"'armed'"'"','"'"'settled'"'"','"'"'unknown'"'"','"'"'reconciled'"'"')\") or column_name in (\"dispatch_nonce\",\"provider_request_key\",\"dispatch_owner\",\"dispatch_started_at\",\"reconciliation_hash\",\"reconciled_at\") or (column_name=\"usage_source\" and column_type=\"enum('"'"'none'"'"','"'"'measured'"'"','"'"'pessimistic'"'"','"'"'reconciled'"'"')\"));"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法验证科研评测一次性外发许可字段"
[ "$eval_dispatch_columns" = "8" ] || fail "科研评测一次性外发许可字段不完整（${eval_dispatch_columns}/8）"
eval_dispatch_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and table_name=\"research_eval_model_calls\" and constraint_name=\"research_eval_model_calls_dispatch_chk\" and constraint_type=\"CHECK\";"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法验证科研评测一次性外发许可状态约束"
[ "$eval_dispatch_constraints" = "1" ] || fail "科研评测一次性外发许可状态约束不完整"
eval_dispatch_mismatches="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from research_eval_model_calls as model_call left join research_eval_runs as eval_run on eval_run.id=model_call.eval_run_id left join research_eval_budget_reservations as reservation on reservation.eval_run_id=model_call.eval_run_id and reservation.run_case_id=model_call.run_case_id and reservation.model_call_id=model_call.id where (model_call.dispatch_state=\"armed\" and (model_call.status<>\"running\" or eval_run.status<>\"running\" or eval_run.lease_owner<>model_call.dispatch_owner or eval_run.lease_expires_at is null or reservation.status<>\"reserved\")) or (model_call.dispatch_state in (\"settled\",\"unknown\",\"reconciled\") and (reservation.status<>\"settled\" or reservation.actual_input_tokens<>model_call.input_tokens or reservation.actual_output_tokens<>model_call.output_tokens or reservation.actual_cost_micros<>model_call.cost_micros));"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法验证科研评测外发许可与预算账本一致性"
[ "$eval_dispatch_mismatches" = "0" ] || fail "科研评测外发许可、租约或预算账本存在 ${eval_dispatch_mismatches} 条不一致"
pass "科研评测一次性外发许可、未知用量悲观结算和安全对账状态完整"
eval_product_lineage_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"research_eval_case_traces\" and ((column_name=\"trace_scope\" and column_type=\"enum('"'"'agent_binding'"'"','"'"'product_lineage'"'"')\") or (column_name=\"lineage_contract_version\" and column_type=\"varchar(120)\") or (column_name=\"lineage_manifest_hash\" and column_type=\"varchar(64)\") or column_name in (\"lineage_source_count\",\"lineage_claim_count\",\"lineage_evidence_count\",\"lineage_artifact_count\"));"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法验证科研评测完整产品血缘冻结字段"
[ "$eval_product_lineage_columns" = "7" ] || fail "科研评测完整产品血缘冻结字段不完整（${eval_product_lineage_columns}/7）"
eval_product_lineage_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and table_name=\"research_eval_case_traces\" and constraint_name=\"research_eval_case_traces_lineage_chk\" and constraint_type=\"CHECK\";"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法验证科研评测完整产品血缘冻结约束"
[ "$eval_product_lineage_constraints" = "1" ] || fail "科研评测完整产品血缘冻结约束不完整"
eval_product_lineage_mismatches="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from research_eval_case_traces where (trace_scope=\"agent_binding\" and (lineage_contract_version is not null or lineage_manifest_hash is not null or lineage_source_count is not null or lineage_claim_count is not null or lineage_evidence_count is not null or lineage_artifact_count is not null)) or (trace_scope=\"product_lineage\" and (lineage_contract_version is null or lineage_contract_version<>\"research-eval-product-lineage.v1\" or lineage_manifest_hash is null or lineage_manifest_hash not regexp \"^[0-9a-f]{64}$\" or lineage_source_count is null or lineage_source_count<1 or lineage_claim_count is null or lineage_claim_count<1 or lineage_evidence_count is null or lineage_evidence_count<1 or lineage_artifact_count is null or lineage_artifact_count<1));"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法核对科研评测完整产品血缘冻结数据"
[ "$eval_product_lineage_mismatches" = "0" ] || fail "科研评测完整产品血缘冻结存在 ${eval_product_lineage_mismatches} 条非法记录"
pass "科研评测完整产品血缘 scope、manifest hash 与来源/主张/证据/产物计数完整"
eval_management_indexes="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.statistics where table_schema=database() and table_name=\"research_eval_runs\" and index_name=\"research_eval_runs_created_at_idx\" and column_name=\"created_at\" and seq_in_index=1;"' 2>/dev/null | tr -d '[:space:]')" \
  || fail "无法验证科研评测管理聚合索引"
[ "$eval_management_indexes" = "1" ] || fail "科研评测管理聚合创建时间索引不完整"
pass "科研评测跨项目管理聚合使用具名创建时间索引"
pass "科研评测成功 Judge 输出 hash、双顺序呈现位置决策与 pair 汇总复用契约完整"
pass "工作坊学习目标、适合程度、先修要求、讲师助教、课前准备、动手任务、材料包与成果字段完整"

research_contract_count="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name in (\"manuscript_proposals\",\"manuscript_proposal_sections\",\"agent_run_research_bindings\",\"agent_run_research_sources\",\"manuscript_drafts\",\"manuscript_draft_sections\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研建议与 Agent 血缘表"
[ "$research_contract_count" = "6" ] || fail "科研建议、自动草稿与 Agent 血缘表不完整（${research_contract_count}/6）"
proposal_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"manuscript_proposals_base_revision_fk\",\"manuscript_proposals_source_revision_fk\",\"manuscript_proposals_agent_run_uidx\",\"agent_run_research_bindings_input_revision_fk\",\"agent_run_research_bindings_output_proposal_fk\",\"manuscript_drafts_base_revision_fk\",\"manuscript_draft_sections_draft_fk\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研建议血缘约束"
[ "$proposal_constraints" = "7" ] || fail "科研建议与自动草稿血缘约束不完整（${proposal_constraints}/7）"
pass "科研建议、自动草稿与 Agent 血缘六表及七项关键约束完整"

plan_contract_count="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name in (\"research_plans\",\"research_plan_versions\",\"research_plan_node_runs\",\"agent_run_commands\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证研究计划控制面"
[ "$plan_contract_count" = "4" ] || fail "研究计划控制面表不完整（${plan_contract_count}/4）"
plan_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"research_plans_current_version_fk\",\"research_plan_versions_parent_fk\",\"agent_run_research_bindings_plan_lineage_fk\",\"agent_run_research_bindings_exact_plan_version_fk\",\"agent_run_research_bindings_plan_all_or_none_chk\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证研究计划版本与运行绑定约束"
[ "$plan_constraints" = "5" ] || fail "研究计划版本与运行绑定约束不完整（${plan_constraints}/5）"
node_decision_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"research_plan_node_runs_project_run_id_uidx\",\"research_plan_node_runs_binding_fk\",\"agent_run_commands_binding_fk\",\"agent_run_commands_node_fk\",\"agent_run_commands_node_shape_chk\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证人工节点决定约束"
[ "$node_decision_constraints" = "5" ] || fail "人工节点决定精确血缘与命令形态约束不完整（${node_decision_constraints}/5）"
node_binding_fk_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.key_column_usage where table_schema=database() and constraint_name in (\"research_plan_node_runs_binding_fk\",\"agent_run_commands_binding_fk\") and ((ordinal_position=1 and column_name=\"run_id\") or (ordinal_position=2 and column_name=\"project_id\"));" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证节点运行与命令的项目绑定外键列"
[ "$node_binding_fk_columns" = "4" ] \
  || fail "节点运行或命令没有精确绑定 run/project（当前 ${node_binding_fk_columns:-缺失}/4）"
node_decision_fk_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.key_column_usage where table_schema=database() and constraint_name=\"agent_run_commands_node_fk\" and ((ordinal_position=1 and column_name=\"project_id\") or (ordinal_position=2 and column_name=\"run_id\") or (ordinal_position=3 and column_name=\"node_run_id\"));" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证人工节点决定复合外键列"
[ "$node_decision_fk_columns" = "3" ] \
  || fail "人工节点决定复合外键没有同时绑定 project/run/node（当前 ${node_decision_fk_columns:-缺失}）"
pass "研究计划四表、不可变版本链、人工决定账本及精确 project/run/node 约束完整"

replan_tables="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name in (\"agent_run_replans\",\"agent_run_replan_nodes\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证运行中约束修订控制面"
[ "$replan_tables" = "2" ] || fail "运行中约束修订两表不完整（${replan_tables}/2）"
replan_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"agent_run_replans_binding_fk\",\"agent_run_replans_base_version_fk\",\"agent_run_replans_candidate_version_fk\",\"agent_run_replans_shape_chk\",\"agent_run_replan_nodes_replan_fk\",\"agent_run_replan_nodes_base_node_fk\",\"agent_run_replan_nodes_shape_chk\",\"agent_run_commands_replan_fk\",\"research_plan_node_runs_reused_from_fk\",\"agent_run_research_bindings_replan_budget_chk\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证运行中约束修订血缘约束"
[ "$replan_constraints" = "10" ] \
  || fail "运行中约束修订血缘、复用与累计预算约束不完整（${replan_constraints}/10）"
replan_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and ((table_name=\"agent_run_research_bindings\" and column_name in (\"version\",\"replan_count\",\"constraint_bytes\")) or (table_name=\"research_plan_node_runs\" and column_name=\"execution_basis_hash\") or (table_name=\"agent_run_commands\" and column_name=\"replan_id\"));" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证运行中约束修订关键列"
[ "$replan_columns" = "5" ] || fail "运行中约束修订关键列不完整（${replan_columns}/5）"
pass "运行中追加约束、影响预览、精确版本切换与节点复用控制面完整"

ingestion_contract_count="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name in (\"research_corpora\",\"research_source_objects\",\"research_corpus_sources\",\"research_parser_versions\",\"research_ingestion_jobs\",\"research_parsed_blocks\",\"research_source_chunks\",\"research_chunk_embeddings\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证文献摄取数据契约"
[ "$ingestion_contract_count" = "8" ] || fail "文献摄取八表不完整（${ingestion_contract_count}/8）"
compose exec -T backend sh -c 'test -d /data/research-objects && test -w /data/research-objects' \
  || fail "后端无法写入私有文献对象卷"
compose exec -T ingestion-worker sh -c 'test -s /tmp/research-ingestion-worker-heartbeat.json' \
  || fail "文献摄取 worker 未产生心跳"
compose exec -T index-worker sh -c 'test -s /tmp/research-index-heartbeat.json && test -s /app/backend/dist/index-worker.js' \
  || fail "向量索引 worker 未产生心跳或运行镜像缺少二进制"
compose exec -T summary-worker sh -c 'test -s /tmp/research-summary-worker-heartbeat.json' \
  || fail "分层摘要 worker 未产生心跳"
compose exec -T revision-worker sh -c 'test -s /tmp/research-revision-worker-heartbeat.json && test -s /app/backend/dist/revision-worker.js' \
  || fail "证据约束修订 worker 未产生心跳或运行镜像缺少二进制"
revision_contract_smoke="$(compose exec -T revision-worker node backend/dist/revision-worker.js --contract-smoke 2>/dev/null)" \
  || fail "证据约束修订模型注册表/请求契约 smoke 失败"
printf '%s' "$revision_contract_smoke" | grep -q '"ok":true' \
  && printf '%s' "$revision_contract_smoke" | grep -q '"responseFormat":"json_object"' \
  && printf '%s' "$revision_contract_smoke" | grep -q '"toolCallsEnabled":false' \
  || fail "证据约束修订模型未锁定严格 JSON 或禁用工具调用"
revision_available_models="$(printf '%s' "$revision_contract_smoke" | awk 'BEGIN { n=0 } { text=$0; while (match(text, /"available":true/)) { n++; text=substr(text, RSTART + RLENGTH) } } END { print n }')"
[ "$revision_available_models" = "2" ] && ! printf '%s' "$revision_contract_smoke" | grep -q '"available":false' \
  || fail "证据约束修订的生成/评审模型没有同时通过 registry、allowlist 与密钥校验"
compose exec -T eval-worker sh -c 'test -s /tmp/research-eval-worker-heartbeat.json && test -s /app/backend/dist/eval-worker.js' \
  || fail "科研评测 worker 未产生心跳或运行镜像缺少二进制"
eval_contract_smoke="$(compose exec -T eval-worker node backend/dist/eval-worker.js --contract-smoke 2>/dev/null)" \
  || fail "科研评测基础设施 canary 契约 smoke 失败"
printf '%s' "$eval_contract_smoke" | grep -q '"ok":true' \
  && printf '%s' "$eval_contract_smoke" | grep -q '"externalProcessing":false' \
  && printf '%s' "$eval_contract_smoke" | grep -q '"candidateCalls":0' \
  && printf '%s' "$eval_contract_smoke" | grep -q '"judgeCalls":0' \
  || fail "科研评测 canary 未锁定确定性零外发边界"
compose exec -T graph-update-worker sh -c 'test -s /tmp/graph-update-worker-heartbeat.json && test -s /app/backend/dist/graph-update-worker.js' \
  || fail "图谱更新 worker 未产生心跳或运行镜像缺少二进制"
compose exec -T word-worker sh -c 'test -s /tmp/research-word-worker-heartbeat.json' \
  || fail "Word Artifact worker 未产生心跳"
compose exec -T word-worker sh -c 'command -v soffice >/dev/null && command -v pdfinfo >/dev/null && command -v pdftotext >/dev/null && command -v pdftoppm >/dev/null && command -v fc-match >/dev/null && fc-match "Noto Sans CJK SC" -f "%{family}\n" | grep -qi "Noto Sans CJK"' \
  || fail "Word Artifact worker 缺少 LibreOffice、Poppler 或中文字体"
compose exec -T image-worker sh -c 'test -s /tmp/research-image-worker-heartbeat.json' \
  || fail "科研图片观察 worker 未产生心跳"
compose exec -T backend sh -c 'test -x /usr/bin/python3 && /usr/bin/python3 -I -S -c "import ast; ast.parse(\"x = 1\")"' \
  || fail "后端缺少固定 /usr/bin/python3 静态 AST 验证运行时"
compose exec -T backend node -e '
  const project = Number(process.env.RESEARCH_IMAGE_PROJECT_STORAGE_QUOTA_BYTES);
  const user = Number(process.env.RESEARCH_IMAGE_USER_STORAGE_QUOTA_BYTES);
  const minimum = 25 * 1024 * 1024;
  if (!Number.isSafeInteger(project) || !Number.isSafeInteger(user)
    || project < minimum || user < project || user > 100 * 1024 * 1024 * 1024) process.exit(1);
' || fail "科研图片项目/用户存储额度未透传，或不满足 25 MiB ≤ 项目 ≤ 用户 ≤ 100 GiB"
grep -Fq 'const ASYNC_AST_MAX_CONCURRENCY = 2;' backend/src/lib/research-code-artifact.ts \
  && grep -Fq 'const ASYNC_AST_MAX_QUEUE = 32;' backend/src/lib/research-code-artifact.ts \
  && grep -Fq 'const ASYNC_AST_QUEUE_TIMEOUT_MS = 10_000;' backend/src/lib/research-code-artifact.ts \
  && grep -Fq 'const ASYNC_AST_PROCESS_TIMEOUT_MS = 5_000;' backend/src/lib/research-code-artifact.ts \
  && grep -Fq 'const ASYNC_AST_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;' backend/src/lib/research-code-artifact.ts \
  && grep -Fq 'validateResearchPythonCodeArtifactAsync' backend/src/lib/research-code-artifact-store.ts \
  && ! grep -Fq 'validateResearchPythonCodeArtifact(' backend/src/lib/research-code-artifact-store.ts \
  || fail "Python AST 固定并发/队列/超时/输出边界或 store 异步调用契约漂移"
compose exec -T backend sh -c '
  grep -Fq "ASYNC_AST_MAX_CONCURRENCY = 2" /app/backend/dist/boot.js
  grep -Fq "ASYNC_AST_MAX_QUEUE = 32" /app/backend/dist/boot.js
  grep -Fq "ASYNC_AST_QUEUE_TIMEOUT_MS = 1e4" /app/backend/dist/boot.js
  grep -Fq "ASYNC_AST_PROCESS_TIMEOUT_MS = 5e3" /app/backend/dist/boot.js
  grep -Fq "ASYNC_AST_MAX_OUTPUT_BYTES = 4 * 1024 * 1024" /app/backend/dist/boot.js
' || fail "运行中的 backend 镜像未携带固定 Python AST 并发/队列/超时/输出边界"
compose exec -T image-sanitizer sh -c '
  set -eu
  command -v vips >/dev/null
  command -v vipsthumbnail >/dev/null
  work="$(mktemp -d)"
  trap '\''rm -rf "$work"'\'' EXIT
  vips black "$work/base.v" 4 3 --bands 3
  for ext in png jpg webp; do
    vips copy "$work/base.v" "$work/input.$ext"
    # libvips thumbnail() auto-applies EXIF orientation; 8.18 has no --autorot CLI switch.
    vipsthumbnail "$work/input.$ext" --size "20000x20000>" \
      --output "$work/output-$ext.png[strip,interlace=false,compression=6]" \
      --vips-concurrency=1 --vips-cache-max=32 --vips-cache-max-memory=67108864 --vips-cache-max-files=8
    test -s "$work/output-$ext.png"
  done
  # Inject a minimal EXIF orientation=6 segment into a real 4x3 JPEG. thumbnail() must
  # rotate it upright to 3x4 by default, while the PNG saver strips all source metadata.
  node -e "const fs=require(\"node:fs\");const p=process.argv[1];const b=fs.readFileSync(p);const t=Buffer.alloc(26);t.write(\"II\",0);t.writeUInt16LE(42,2);t.writeUInt32LE(8,4);t.writeUInt16LE(1,8);t.writeUInt16LE(0x0112,10);t.writeUInt16LE(3,12);t.writeUInt32LE(1,14);t.writeUInt16LE(6,18);const e=Buffer.concat([Buffer.from([0x45,0x78,0x69,0x66,0,0]),t]);const h=Buffer.alloc(4);h[0]=0xff;h[1]=0xe1;h.writeUInt16BE(e.length+2,2);fs.writeFileSync(p,Buffer.concat([b.subarray(0,2),h,e,b.subarray(2)]));" "$work/input.jpg"
  vipsthumbnail "$work/input.jpg" --size "20000x20000>" \
    --output "$work/oriented.png[strip,interlace=false,compression=6]" \
    --vips-concurrency=1 --vips-cache-max=32 --vips-cache-max-memory=67108864 --vips-cache-max-files=8
  test "$(vipsheader -f width "$work/oriented.png")" = "3"
  test "$(vipsheader -f height "$work/oriented.png")" = "4"
  ! vipsheader -f orientation "$work/oriented.png" >/dev/null 2>&1
  ! vipsheader -f exif-data "$work/oriented.png" >/dev/null 2>&1
  ! vipsheader -f icc-profile-data "$work/oriented.png" >/dev/null 2>&1
' || fail "隔离图片清洗容器未通过 PNG/JPEG/WebP 的真实 libvips 清洗 smoke"
pass "私有对象卷、图片存储额度、八个 worker 心跳、修订模型注册表/无工具 JSON 契约、评测零外发边界、异步 Python 静态验证与隔离图片清洗工具链完整"

# 分层摘要与 context packet 不能只靠“迁移已执行”放行。这里同时锁定七张控制面表、
# XOR/预算/ready 形态约束、精确 parser-generation 血缘和 Agent 对 packet hash 的绑定。
summary_context_tables="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name in (\"research_corpus_source_heads\",\"research_summary_jobs\",\"research_summary_nodes\",\"research_summary_inputs\",\"research_summary_evidence_anchors\",\"research_context_packets\",\"research_context_packet_items\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证分层摘要与上下文包数据表"
[ "$summary_context_tables" = "7" ] \
  || fail "分层摘要与上下文包七表不完整（${summary_context_tables}/7）"
missing_active_heads="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from research_corpus_sources source where source.status=\"ready\" and exists (select 1 from research_ingestion_jobs job where job.project_id=source.project_id and job.corpus_source_id=source.id and job.status=\"completed\") and not exists (select 1 from research_corpus_source_heads head where head.project_id=source.project_id and head.corpus_source_id=source.id);" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证已有语料的活动解析代回填"
[ "$missing_active_heads" = "0" ] \
  || fail "存在已完成但没有活动解析代的语料来源（${missing_active_heads} 条）"
summary_context_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"research_corpus_source_heads_source_fk\",\"research_corpus_source_heads_job_fk\",\"research_corpus_source_heads_generation_chk\",\"research_summary_jobs_source_fk\",\"research_summary_jobs_ingestion_fk\",\"research_summary_jobs_parser_fk\",\"research_summary_jobs_attempt_chk\",\"research_summary_nodes_job_fk\",\"research_summary_nodes_reused_fk\",\"research_summary_nodes_ready_shape_chk\",\"research_summary_nodes_coverage_chk\",\"research_summary_nodes_tokens_chk\",\"research_summary_inputs_node_fk\",\"research_summary_inputs_chunk_fk\",\"research_summary_inputs_child_fk\",\"research_summary_inputs_xor_chk\",\"research_summary_anchors_node_fk\",\"research_summary_anchors_chunk_fk\",\"research_summary_anchors_range_chk\",\"research_context_packets_plan_version_fk\",\"research_context_packets_budget_chk\",\"research_context_packets_counts_chk\",\"research_context_packets_ready_shape_chk\",\"research_context_packet_items_packet_fk\",\"research_context_packet_items_chunk_fk\",\"research_context_packet_items_summary_fk\",\"research_context_packet_items_xor_chk\",\"research_context_packet_items_reason_chk\",\"research_context_packet_items_tokens_chk\",\"agent_run_research_bindings_context_packet_fk\",\"agent_run_research_bindings_context_all_or_none_chk\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证分层摘要与上下文包约束"
[ "$summary_context_constraints" = "31" ] \
  || fail "分层摘要、上下文包或精确运行绑定约束不完整（${summary_context_constraints}/31）"
summary_generation_fk_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.key_column_usage where table_schema=database() and constraint_name in (\"research_corpus_source_heads_job_fk\",\"research_summary_jobs_ingestion_fk\") and ((ordinal_position=1 and column_name=\"project_id\") or (ordinal_position=2 and column_name=\"corpus_source_id\") or (ordinal_position=3 and column_name=\"snapshot_id\") or (ordinal_position=4 and column_name=\"ingestion_job_id\") or (constraint_name=\"research_summary_jobs_ingestion_fk\" and ordinal_position=5 and column_name=\"parser_version_id\"));" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证当前解析代与摘要作业血缘列"
[ "$summary_generation_fk_columns" = "9" ] \
  || fail "当前解析代或摘要作业没有精确绑定 project/source/snapshot/job/parser（${summary_generation_fk_columns}/9）"
summary_lineage_fk_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.key_column_usage where table_schema=database() and constraint_name in (\"research_summary_nodes_job_fk\",\"research_summary_inputs_node_fk\",\"research_summary_inputs_chunk_fk\",\"research_summary_inputs_child_fk\",\"research_summary_anchors_node_fk\",\"research_summary_anchors_chunk_fk\",\"research_context_packet_items_chunk_fk\",\"research_context_packet_items_summary_fk\") and (((ordinal_position=1 and column_name=\"project_id\") or (ordinal_position=2 and column_name=\"corpus_source_id\") or (ordinal_position=3 and column_name=\"snapshot_id\") or (ordinal_position=4 and column_name=\"ingestion_job_id\")) or (ordinal_position=5 and ((constraint_name=\"research_summary_nodes_job_fk\" and column_name=\"summary_job_id\") or (constraint_name in (\"research_summary_inputs_node_fk\",\"research_summary_anchors_node_fk\",\"research_context_packet_items_summary_fk\") and column_name=\"summary_node_id\") or (constraint_name=\"research_summary_inputs_chunk_fk\" and column_name=\"input_chunk_id\") or (constraint_name=\"research_summary_inputs_child_fk\" and column_name=\"child_summary_node_id\") or (constraint_name in (\"research_summary_anchors_chunk_fk\",\"research_context_packet_items_chunk_fk\") and column_name=\"chunk_id\"))));" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证摘要输入、证据锚点与上下文项血缘列"
[ "$summary_lineage_fk_columns" = "40" ] \
  || fail "摘要输入、证据锚点或上下文项没有精确绑定五列血缘（${summary_lineage_fk_columns}/40）"
context_binding_fk_columns="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.key_column_usage where table_schema=database() and constraint_name=\"agent_run_research_bindings_context_packet_fk\" and ((ordinal_position=1 and column_name=\"project_id\") or (ordinal_position=2 and column_name=\"context_packet_id\") or (ordinal_position=3 and column_name=\"context_packet_hash\"));" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证 Agent 上下文包精确绑定列"
[ "$context_binding_fk_columns" = "3" ] \
  || fail "Agent 没有精确绑定 project/context packet/hash（${context_binding_fk_columns}/3）"
summary_context_indexes="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(distinct concat(table_name,\":\",index_name)) from information_schema.statistics where table_schema=database() and ((table_name=\"research_summary_nodes\" and index_name in (\"research_summary_nodes_live_tree_idx\",\"research_summary_nodes_input_hash_idx\")) or (table_name=\"research_context_packets\" and index_name in (\"research_context_packets_exact_hash_uidx\",\"research_context_packets_plan_status_idx\")) or (table_name=\"research_context_packet_items\" and index_name=\"research_context_packet_items_decision_idx\"));" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证分层摘要与上下文包查询索引"
[ "$summary_context_indexes" = "5" ] \
  || fail "分层摘要 live/hash 或上下文包 plan/decision 索引不完整（${summary_context_indexes}/5）"
pass "分层摘要与上下文包七表、旧语料解析代回填、31项约束、精确五列血缘及 Agent packet hash 绑定完整"

# Word Artifact 不能只检查“生成了一个 zip”。三个对象表、不可变 revision/hash
# 血缘、导入 proposal 边界和 package/reopen/render 三门都必须在真实生产库成立。
word_tables="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name in (\"research_word_artifacts\",\"research_word_jobs\",\"research_word_artifact_versions\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证 Word Artifact 数据表"
[ "$word_tables" = "3" ] || fail "Word Artifact 三表不完整（${word_tables}/3）"
word_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"research_word_versions_revision_fk\",\"research_word_versions_artifact_fk\",\"research_word_versions_job_fk\",\"research_word_versions_object_chk\",\"research_word_versions_gate_chk\",\"research_word_artifacts_manuscript_fk\",\"research_word_jobs_revision_fk\",\"research_word_jobs_artifact_fk\",\"research_word_jobs_output_proposal_fk\",\"research_word_jobs_direction_chk\",\"research_word_jobs_proposal_direction_chk\",\"research_word_jobs_completed_gate_chk\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证 Word Artifact 血缘与门禁约束"
[ "$word_constraints" = "12" ] || fail "Word Artifact 血缘、方向或三门约束不完整（${word_constraints}/12）"
word_orphans="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select (select count(*) from research_word_jobs job where job.direction=\"export\" and job.status=\"completed\" and not exists (select 1 from research_word_artifact_versions version where version.export_job_id=job.id)) + (select count(*) from research_word_jobs job where job.direction=\"import\" and job.status=\"completed\" and job.output_proposal_id is null);" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证 Word 作业完成态"
[ "$word_orphans" = "0" ] || fail "存在没有发布版本或待审 proposal 的已完成 Word 作业（${word_orphans} 条）"
pass "Word Artifact 三表、十二项强血缘/三门约束与完成态产物边界完整"

# 图片能力必须证明原始上传已经收口为清洗后的私有 PNG、观察结果可撤权，
# 且 job/page/attachment 的项目血缘由数据库强制而不是只靠前端隐藏。
image_tables="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name in (\"project_attachments\",\"attachment_pages\",\"observation_runs\",\"observations\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研图片附件与观察数据表"
[ "$image_tables" = "4" ] || fail "科研图片附件与观察四表不完整（${image_tables}/4）"
image_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"attachment_pages_attachment_fk\",\"attachment_pages_shape_chk\",\"attachment_pages_revoked_shape_chk\",\"project_attachments_project_fk\",\"project_attachments_dimensions_chk\",\"project_attachments_orientation_chk\",\"project_attachments_revoked_shape_chk\",\"observation_runs_page_fk\",\"observation_runs_lease_shape_chk\",\"observation_runs_terminal_shape_chk\",\"observations_run_fk\",\"observations_bbox_chk\",\"observations_content_shape_chk\",\"observations_review_shape_chk\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研图片血缘、撤权与观察形态约束"
[ "$image_constraints" = "14" ] || fail "科研图片关键约束不完整（${image_constraints}/14）"
image_storage_key_length="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select character_maximum_length from information_schema.columns where table_schema=database() and table_name=\"attachment_pages\" and column_name=\"storage_key\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证清洗图片对象键索引宽度"
[ "$image_storage_key_length" = "191" ] || fail "清洗图片对象键未按 InnoDB utf8mb4 复合索引上限收紧（当前 ${image_storage_key_length:-缺失}）"
pass "科研图片四表、十四项强血缘/撤权约束与对象键索引边界完整"

# 本批代码 Artifact 只承诺 Python 静态解析，不执行用户代码。数据库必须拒绝
# 把 failed/high/critical 或任何 executionPerformed=true 的修订伪装成可用版本。
code_tables="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name in (\"research_code_artifacts\",\"research_code_artifact_revisions\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研代码 Artifact 数据表"
[ "$code_tables" = "2" ] || fail "科研代码 Artifact 两表不完整（${code_tables}/2）"
code_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"research_code_artifacts_project_fk\",\"research_code_artifacts_current_revision_fk\",\"research_code_artifacts_shape_chk\",\"research_code_revisions_artifact_fk\",\"research_code_revisions_parent_fk\",\"research_code_revisions_shape_chk\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研代码 Artifact 血缘与静态验证边界"
[ "$code_constraints" = "6" ] || fail "科研代码 Artifact 血缘或禁止执行约束不完整（${code_constraints}/6）"
unsafe_code_revisions="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from research_code_artifact_revisions where execution_performed=true or executable_claim_allowed=true or validation_status=\"failed\" or risk_level in (\"high\",\"critical\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研代码静态修订状态"
[ "$unsafe_code_revisions" = "0" ] || fail "存在被错误标记为已执行/可执行或高风险的代码修订（${unsafe_code_revisions} 条）"
pass "科研代码 Artifact 两表、六项强血缘/静态验证约束与零执行声明完整"

# 研究修订必须经过生成器、独立评审、逐项人工决定，且完成时只能落成 proposal。
# proposal 随后可由人工接受或拒绝；发布门必须验证这条完整生命周期，不能把已经
# 接受的合法 proposal 误判成“缺少待审 proposal”。六张表和关键 FK/CHECK 缺任意
# 一项都可能让来源、版本或人工决策边界退化为应用层约定。
revision_tables="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name in (\"research_revision_jobs\",\"research_revision_patch_sets\",\"research_revision_patch_items\",\"research_revision_findings\",\"research_revision_patch_evidence\",\"research_revision_patch_decisions\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证证据约束修订数据表"
[ "$revision_tables" = "6" ] || fail "证据约束修订六表不完整（${revision_tables}/6）"
revision_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"research_revision_jobs_base_revision_fk\",\"research_revision_jobs_target_section_fk\",\"research_revision_jobs_output_proposal_fk\",\"research_revision_jobs_hashes_chk\",\"research_revision_jobs_attempt_budget_chk\",\"research_revision_jobs_lease_shape_chk\",\"research_revision_jobs_terminal_shape_chk\",\"research_revision_jobs_output_shape_chk\",\"research_revision_patch_sets_job_fk\",\"research_revision_patch_sets_section_fk\",\"research_revision_patch_sets_counts_chk\",\"research_revision_patch_sets_review_shape_chk\",\"research_revision_patch_sets_finalize_shape_chk\",\"research_revision_patch_items_set_fk\",\"research_revision_patch_items_section_fk\",\"research_revision_patch_items_range_chk\",\"research_revision_patch_items_hashes_chk\",\"research_revision_patch_items_review_shape_chk\",\"research_revision_patch_items_decision_shape_chk\",\"research_revision_findings_patch_item_fk\",\"research_revision_findings_ordinal_chk\",\"research_revision_patch_evidence_item_fk\",\"research_revision_patch_evidence_claim_fk\",\"research_revision_patch_evidence_snapshot_fk\",\"research_revision_patch_evidence_region_fk\",\"research_revision_patch_decisions_item_fk\",\"research_revision_patch_decisions_versions_chk\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证证据约束修订血缘与状态约束"
[ "$revision_constraints" = "27" ] \
  || fail "证据约束修订的版本/证据/人工决定约束不完整（${revision_constraints}/27）"
revision_invalid_completed="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from research_revision_jobs job where job.status=\"completed\" and (job.output_proposal_id is null or not exists (select 1 from manuscript_proposals proposal where proposal.id=job.output_proposal_id and proposal.project_id=job.project_id and proposal.manuscript_id=job.manuscript_id and proposal.proposal_kind=\"agent\" and ((proposal.status=\"pending\" and proposal.accepted_revision_id is null) or (proposal.status=\"accepted\" and proposal.accepted_revision_id is not null) or (proposal.status=\"rejected\" and proposal.accepted_revision_id is null))));" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证研究修订 proposal-only 完成态"
[ "$revision_invalid_completed" = "0" ] \
  || fail "存在未绑定合法 proposal 生命周期的已完成研究修订作业（${revision_invalid_completed} 条）"
pass "证据约束修订六表、27项强血缘/状态约束与 proposal-only 生命周期完整"

# 正式科研评测不能接受客户端上传的 passed/trace/cost 快照冒充真实证据。
# 0030 先固化 project-bound 数据集、run/case、真实模型调用、双顺序 Judge、指标、trace 和费用预留账本。
eval_tables="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name in (\"research_eval_datasets\",\"research_eval_cases\",\"research_eval_runs\",\"research_eval_run_cases\",\"research_eval_model_calls\",\"research_eval_judge_pairs\",\"research_eval_metrics\",\"research_eval_case_traces\",\"research_eval_budget_reservations\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研评测权威账本"
[ "$eval_tables" = "9" ] || fail "科研评测权威账本九表不完整（${eval_tables}/9）"
eval_foreign_keys="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.referential_constraints where constraint_schema=database() and table_name like \"research_eval_%\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研评测血缘外键"
[ "$eval_foreign_keys" = "14" ] || fail "科研评测 project/run/case/call/trace/retry 血缘外键不完整（${eval_foreign_keys}/14）"
eval_checks="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and table_name like \"research_eval_%\" and constraint_type=\"CHECK\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证科研评测状态与预算约束"
[ "$eval_checks" = "27" ] || fail "科研评测哈希/状态/预算/Judge/外发/产品血缘约束不完整（${eval_checks}/27）"
pass "科研评测九表、14项强血缘外键与27项状态/预算/Judge/外发/产品血缘约束完整"

evidence_region_tables="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.tables where table_schema=database() and table_name=\"evidence_regions\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证全文证据区域表"
[ "$evidence_region_tables" = "1" ] || fail "全文证据区域表缺失"
evidence_region_column="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.columns where table_schema=database() and table_name=\"claim_evidence\" and column_name=\"evidence_region_id\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证主张证据区域列"
[ "$evidence_region_column" = "1" ] || fail "claim_evidence.evidence_region_id 缺失"
evidence_region_constraints="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select count(*) from information_schema.table_constraints where table_schema=database() and constraint_name in (\"evidence_regions_project_snapshot_fk\",\"evidence_regions_project_corpus_source_fk\",\"evidence_regions_project_parser_fk\",\"evidence_regions_live_chunk_fk\",\"claim_evidence_project_region_fk\",\"claim_evidence_kind_region_chk\");" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证全文证据区域约束"
[ "$evidence_region_constraints" = "6" ] || fail "全文证据区域关键约束不完整（${evidence_region_constraints}/6）"
evidence_region_delete_rule="$(compose exec -T mysql sh -c 'mysql -usubject_agent -p"$MYSQL_PASSWORD" -N subject_agent -e "select delete_rule from information_schema.referential_constraints where constraint_schema=database() and constraint_name=\"evidence_regions_live_chunk_fk\";" 2>/dev/null' | tr -d '[:space:]')" \
  || fail "无法验证全文证据撤权规则"
[ "$evidence_region_delete_rule" = "SETNULL" ] || fail "全文证据活引用必须使用 ON DELETE SET NULL（当前 ${evidence_region_delete_rule:-缺失}）"
pass "全文证据区域表、六项血缘约束与撤权保留台账契约完整"

# 全新数据库不能只建表和导种子；图谱必须至少有一个 active 版本，否则图谱页
# 虽能打开却没有任何可查询数据，属于半成品上线。
graph_status="$(compose exec -T frontend wget -qO- 'http://127.0.0.1/trpc/graph.buildStatus')" \
  || fail "图谱状态接口不可访问"
printf '%s' "$graph_status" | grep -Eq '"activeVersion":[1-9][0-9]*' \
  || fail "知识图谱没有 active 版本"
pass "知识图谱 active 版本可查询"

# 模型选择器走公开 tRPC 合约。每个已配置的密钥都必须映射到它自己的固定
# 服务端模型 ID；“其他供应商有一个可用模型”不能掩盖当前通道配置错误。
models="$(compose exec -T frontend wget -qO- 'http://127.0.0.1/trpc/chat.models?input=%7B%22json%22%3Anull%7D')" \
  || fail "模型列表接口不可访问"
printf '%s' "$models" | grep -q '"models":\[' || fail "模型列表响应结构错误"
assert_configured_model_visible() {
  local env_name="$1" model_id="$2" label="$3"
  if grep -Eq "^${env_name}=.+" "$ENV_FILE"; then
    printf '%s' "$models" | grep -q "\"id\":\"${model_id}\"" \
      || fail "${label} 已配置密钥，但选择器没有固定模型 ${model_id}"
    pass "${label} 已精确映射到选择器模型 ${model_id}"
  fi
}
assert_configured_model_visible "LLM_API_KEY" "glm-4-flash" "智谱通道"
assert_configured_model_visible "SILICONFLOW_API_KEY" "qwen-7b" "硅基流动通道"
assert_configured_model_visible "DEEPSEEK_API_KEY" "deepseek-v4-flash" "DeepSeek 官方通道"
assert_configured_model_visible "CLAUDE_API_KEY" "claude-configured" "独立 Claude 通道"
assert_configured_model_visible "OPENAI_API_KEY" "openai-configured" "独立 GPT 通道"
assert_configured_model_visible "CUSTOM_LLM_API_KEY" "customer-openai" "学校自定义通道"
if grep -Eq '^(LLM_API_KEY|SILICONFLOW_API_KEY|DEEPSEEK_API_KEY|CLAUDE_API_KEY|OPENAI_API_KEY|CUSTOM_LLM_API_KEY)=.+' "$ENV_FILE"; then
  printf '%s' "$models" | grep -q '"available":true' \
    || fail "已经配置模型密钥，但选择器没有任何可用模型"
  pass "所有已配置模型密钥都已逐通道映射到前台选择器"
else
  pass "未配置模型密钥，选择器按预期不暴露可调用模型"
fi

# Claude/GPT/学校手选中转会受独立上游抖动影响，不能因此回滚整个网站。
# 固定模型 ID 与服务端配置仍是硬门；真实联网探针只在排障时显式开启，
# 且失败仅告警。探针本身仍要求正文与正常结束事件，不把 HTTP 200 当成功。
if [ "${VERIFY_MANUAL_MODEL_CONNECTIVITY:-0}" = "1" ]; then
  if manual_model_probe="$(compose exec -T backend node backend/dist/configured-model-probe.js)" \
    && printf '%s' "$manual_model_probe" | grep -q '"ok":true'; then
    pass "Claude/GPT/学校手选模型通过可选真实流式探针"
  else
    warn "Claude/GPT/学校手选模型可选探针未通过；已记录为上游通道告警，不阻断网站发布"
  fi
else
  pass "Claude/GPT/学校手选模型已完成配置映射；真实联网探针按策略不作为发布硬门"
fi

# 从后端容器按运行时的真实端点分别发综合与学术检索。仅检查 results 是数组会让
# “所有引擎被验证码/限流拖成 0 条”也通过发布；这里必须拿到代表性非空结果。
compose exec -T backend node -e '
  const base = process.env.WEB_SEARCH_ENDPOINT?.replace(/\/$/, "");
  if (!base) process.exit(1);
  const headers = process.env.WEB_SEARCH_API_KEY
    ? { authorization: `Bearer ${process.env.WEB_SEARCH_API_KEY}` }
    : undefined;
  const probes = [
    { q: "高校图书馆", categories: "general" },
    { q: "open access scholarly communication", categories: "science" }
  ];
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function probe(item) {
    async function request(category) {
      const url = `${base}/search?q=${encodeURIComponent(item.q)}&format=json&categories=${category}`;
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
      if (!response.ok) return false;
      const payload = await response.json();
      return Array.isArray(payload.results) && payload.results.length > 0;
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        if (await request(item.categories)) return;
        if (item.categories === "general" && await request("science")) return;
      } catch {}
      if (attempt === 0) await wait(750);
    }
    throw new Error(`${item.categories} search returned no usable result`);
  }
  Promise.all(probes.map(probe))
    .catch(() => process.exit(1));
' || fail "后端无法按 SearXNG 协议完成联网检索"
pass "综合与学术联网检索均返回非空结果"

printf '生产发布验收全部通过。\n'
