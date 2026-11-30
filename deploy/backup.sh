#!/bin/sh
# The v2 manifest is the commit point, published after every capture check.
set -eu
umask 077
export LC_ALL=C

DIR=${BACKUP_DIR:-/backups}
OBJECT_DIR=${RESEARCH_OBJECT_BACKUP_SOURCE:-/research-objects}
CONFIG_DIR=${BACKUP_CONFIG_SOURCE:-/backup-config}
KEEP_DAYS=${BACKUP_KEEP_DAYS:-14}
LOCK_TIMEOUT=${BACKUP_LOCK_TIMEOUT_SECONDS:-30}
MAX_DURATION=${BACKUP_MAX_DURATION_SECONDS:-900}
STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
STAMP=$(date -u +%Y%m%d-%H%M%S)
[ ! -L "$DIR" ] || { printf 'Backup failed: BACKUP_DIR_INVALID\n' >&2; exit 1; }
mkdir -p "$DIR"
chmod 700 "$DIR"
STAGING_DIR=$(mktemp -d "$DIR/.subject-agent-backup-$STAMP.XXXXXX")
BATCH_ID=${STAGING_DIR##*/.subject-agent-backup-}
BASE=subject-agent-backup-$BATCH_ID
DATABASE_FILE=subject_agent-$BATCH_ID.sql.gz
OBJECTS_FILE=research-objects-$BATCH_ID.tar.gz
CONFIG_FILE=config-$BATCH_ID.tar.gz
REFERENCES_FILE=references-$BATCH_ID.tsv
MANIFEST_FILE=$BASE.manifest
COMMITTED=0
REASON_CODE=INTERNAL_ERROR
LOCK_PID=
WATCHDOG_PID=
BO_ACTIVE_PID=
BO_WORK=$STAGING_DIR
exec 3>&2
exec 2> "$STAGING_DIR/private.stderr"

cleanup() {
  cleanup_code=$?
  trap - 0 HUP INT TERM USR1
  [ -z "$WATCHDOG_PID" ] || kill "$WATCHDOG_PID" 2>/dev/null || true
  [ -z "$BO_ACTIVE_PID" ] || kill -KILL "$BO_ACTIVE_PID" 2>/dev/null || true
  [ -z "$BO_ACTIVE_PID" ] || wait "$BO_ACTIVE_PID" 2>/dev/null || true
  # The supervisor reaps its own client, avoiding PID reuse in delayed cleanup.
  [ -z "$WATCHDOG_PID" ] || wait "$WATCHDOG_PID" 2>/dev/null || true
  if [ "$COMMITTED" = 1 ]; then
    result_status=success; REASON_CODE=OK; cleanup_code=0; result_manifest=$MANIFEST_FILE
  else
    result_status=failure; result_manifest=none
    [ "$cleanup_code" -ne 0 ] || cleanup_code=1
    rm -f "$DIR/$DATABASE_FILE" "$DIR/$OBJECTS_FILE" "$DIR/$CONFIG_FILE" "$DIR/$REFERENCES_FILE" "$DIR/$MANIFEST_FILE"
    REASON_CODE=${BO_REASON:-$REASON_CODE}
    printf '备份失败：%s\n' "$REASON_CODE" >&3
  fi
  {
    printf 'format=subject-agent-backup-result.v1\nstatus=%s\nbatch_id=%s\n' "$result_status" "$BATCH_ID"
    printf 'started_at=%s\ncompleted_at=%s\nreason_code=%s\n' "$STARTED_AT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$REASON_CODE"
    printf 'manifest_file=%s\nfinished_at_epoch=%s\nexit_code=%s\n' "$result_manifest" "$(date +%s)" "$cleanup_code"
  } > "$STAGING_DIR/result"
  chmod 600 "$STAGING_DIR/result"
  mv "$STAGING_DIR/result" "$DIR/$BASE.result"
  rm -rf "$STAGING_DIR"
  exit "$cleanup_code"
}
trap cleanup 0
trap 'REASON_CODE=INTERRUPTED; unset BO_REASON; exit 1' HUP INT TERM
trap 'REASON_CODE=TOTAL_TIMEOUT; unset BO_REASON; exit 1' USR1

fail() { REASON_CODE=$1; exit 1; }
for setting in "$KEEP_DAYS" "$LOCK_TIMEOUT" "$MAX_DURATION"; do
  case "$setting" in ''|*[!0-9]*) fail SETTINGS_INVALID;; esac
  [ "${#setting}" -le 7 ] || fail SETTINGS_INVALID
done
[ "$KEEP_DAYS" -ge 1 ] && [ "$KEEP_DAYS" -le 3650 ] || fail SETTINGS_INVALID
[ "$LOCK_TIMEOUT" -ge 1 ] && [ "$LOCK_TIMEOUT" -le 3600 ] || fail SETTINGS_INVALID
[ "$MAX_DURATION" -ge 1 ] && [ "$MAX_DURATION" -le 86400 ] || fail SETTINGS_INVALID
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
BACKUP_OBJECTS_LIBRARY_ONLY=1
. "$SCRIPT_DIR/lib/backup-objects.sh"
bo_client_config

# This independent supervisor owns the client and the deadline. Even SIGKILL
# of the backup parent cannot strand a read lock beyond MAX_DURATION.
BACKUP_PID=$$
mkfifo "$STAGING_DIR/lock.fifo"
exec 8<> "$STAGING_DIR/lock.fifo"
(
  trap - 0 HUP INT TERM USR1
  supervisor_lock=
  watchdog_sleep=
  supervisor_cleanup() {
    trap - 0 HUP INT TERM
    [ -z "$supervisor_lock" ] || kill -KILL "$supervisor_lock" 2>/dev/null || true
    [ -z "$watchdog_sleep" ] || kill "$watchdog_sleep" 2>/dev/null || true
    [ -z "$supervisor_lock" ] || wait "$supervisor_lock" 2>/dev/null || true
    [ -z "$watchdog_sleep" ] || wait "$watchdog_sleep" 2>/dev/null || true
  }
  trap supervisor_cleanup 0
  trap 'exit 0' HUP INT TERM
  mysql --defaults-extra-file="$BO_CNF" --skip-reconnect --skip-force --batch --raw \
    --skip-column-names --unbuffered --database="$MYSQL_DATABASE" \
    < "$STAGING_DIR/lock.fifo" > "$STAGING_DIR/lock.out" 2>> "$STAGING_DIR/private.stderr" &
  supervisor_lock=$!
  printf '%s\n' "$supervisor_lock" > "$STAGING_DIR/lock.pid"
  sleep "$MAX_DURATION" &
  watchdog_sleep=$!
  wait "$watchdog_sleep"
  watchdog_sleep=
  supervisor_cleanup
  kill -USR1 "$BACKUP_PID" 2>/dev/null || true
) 3>&- 8>&- &
WATCHDOG_PID=$!
startup_ticks=0
while [ ! -s "$STAGING_DIR/lock.pid" ]; do
  kill -0 "$WATCHDOG_PID" 2>/dev/null || fail LOCK_LOST
  [ "$startup_ticks" -lt "$LOCK_TIMEOUT" ] || fail LOCK_TIMEOUT
  sleep 1
  startup_ticks=$((startup_ticks + 1))
done
LOCK_PID=$(cat "$STAGING_DIR/lock.pid")
LOCK_NAME=subject-agent-backup.v2

lock_reply() {
  lock_marker=$1
  lock_ticks=0
  while :; do
    kill -0 "$LOCK_PID" 2>/dev/null || fail LOCK_LOST
    LOCK_REPLY=$(awk -F '|' -v marker="$lock_marker" '$1==marker {print; exit}' "$STAGING_DIR/lock.out")
    [ -z "$LOCK_REPLY" ] || return 0
    [ "$lock_ticks" -lt "$LOCK_TIMEOUT" ] || fail LOCK_TIMEOUT
    sleep 1
    lock_ticks=$((lock_ticks + 1))
  done
}
printf "SET SESSION wait_timeout=%s;\nSET SESSION lock_wait_timeout=%s;\nSELECT CONCAT('ACQUIRED|',CONNECTION_ID(),'|',GET_LOCK('%s',0));\n" "$MAX_DURATION" "$LOCK_TIMEOUT" "$LOCK_NAME" >&8
lock_reply ACQUIRED
CONNECTION_ID=$(printf '%s\n' "$LOCK_REPLY" | awk -F '|' '{print $2}')
case "$CONNECTION_ID" in ''|*[!0-9]*) fail LOCK_PROOF_INVALID;; esac
[ "$LOCK_REPLY" = "ACQUIRED|$CONNECTION_ID|1" ] || fail BACKUP_BUSY
printf "SET SESSION lock_wait_timeout=%s;\nFLUSH TABLES WITH READ LOCK;\nSELECT CONCAT('READY|',CONNECTION_ID(),'|',IS_USED_LOCK('%s'));\n" "$LOCK_TIMEOUT" "$LOCK_NAME" >&8
lock_reply READY
[ "$LOCK_REPLY" = "READY|$CONNECTION_ID|$CONNECTION_ID" ] || fail LOCK_PROOF_INVALID
bo_table_present __subject_agent_restore_guard
[ "$BO_TABLE_PRESENT" = 0 ] || fail RESTORE_IN_PROGRESS

config_inventory() {
  config_root=$1
  config_output=$2
  [ -d "$config_root" ] && [ ! -L "$config_root" ] || fail CONFIG_MISSING
  for config_required in .env.production docker-compose.production.yml nginx.conf searxng/settings.yml mysql-init/10-runtime-least-privilege.sql; do
    [ -f "$config_root/$config_required" ] && [ ! -L "$config_root/$config_required" ] || fail CONFIG_MISSING
  done
  for config_required in searxng mysql-init; do
    [ -d "$config_root/$config_required" ] && [ ! -L "$config_root/$config_required" ] || fail CONFIG_MISSING
  done
  (cd "$config_root" && find .env.production docker-compose.production.yml nginx.conf searxng mysql-init \
    \( ! -type f ! -type d \) -print) > "$STAGING_DIR/config-invalid"
  [ ! -s "$STAGING_DIR/config-invalid" ] || fail CONFIG_PATH_INVALID
  (cd "$config_root" && find .env.production docker-compose.production.yml nginx.conf searxng mysql-init \
    \( -name '*[!A-Za-z0-9._-]*' -o -name backups -o -name backup -o -name logs -o -name log -o -name .git \) -print) > "$STAGING_DIR/config-invalid"
  [ ! -s "$STAGING_DIR/config-invalid" ] || fail CONFIG_PATH_INVALID
  (cd "$config_root" && find .env.production docker-compose.production.yml nginx.conf searxng mysql-init -print) > "$STAGING_DIR/config-list-unsorted"
  sort "$STAGING_DIR/config-list-unsorted" > "$STAGING_DIR/config-list"
  : > "$config_output"
  while IFS= read -r config_path; do
    [ ! -L "$config_root/$config_path" ] || fail CONFIG_PATH_INVALID
    if [ -d "$config_root/$config_path" ]; then
      printf 'directory\t%s\n' "$config_path" >> "$config_output"
    else
      [ -f "$config_root/$config_path" ] || fail CONFIG_PATH_INVALID
      bo_hash "$config_root/$config_path"
      printf '%s\t%s\n' "$BO_HASH" "$config_path" >> "$config_output"
    fi
  done < "$STAGING_DIR/config-list"
}

config_inventory "$CONFIG_DIR" "$STAGING_DIR/config-before"
REASON_CODE=DUMP_FAILED
bo_run mysqldump --defaults-extra-file="$BO_CNF" --single-transaction --skip-lock-tables \
  --routines --triggers --events --hex-blob --no-tablespaces --set-gtid-purged=OFF \
  --default-character-set=utf8mb4 "$MYSQL_DATABASE" > "$STAGING_DIR/database.sql" || fail DUMP_FAILED
[ -s "$STAGING_DIR/database.sql" ] && grep -q '^-- Dump completed' "$STAGING_DIR/database.sql" || fail DUMP_INCOMPLETE

bo_table_present __drizzle_migrations
MIGRATION_COUNT=0
MIGRATION_HEAD=none
if [ "$BO_TABLE_PRESENT" = 1 ]; then
  bo_query 'SELECT hash FROM __drizzle_migrations ORDER BY created_at,id' "$STAGING_DIR/migrations"
  awk 'length($0)!=64 || $0 !~ /^[0-9a-f]+$/ {exit 1}' "$STAGING_DIR/migrations" || fail MIGRATION_LEDGER_INVALID
  MIGRATION_COUNT=$(wc -l < "$STAGING_DIR/migrations" | tr -d '[:space:]')
  [ "$MIGRATION_COUNT" = 0 ] || MIGRATION_HEAD=$(tail -n 1 "$STAGING_DIR/migrations")
fi
bo_collect_references "$STAGING_DIR/$REFERENCES_FILE" "$OBJECT_DIR"
mkdir "$STAGING_DIR/objects" "$STAGING_DIR/config" "$STAGING_DIR/objects-check" "$STAGING_DIR/config-check"
while IFS="$(printf '\t')" read -r capture_key capture_sha capture_size; do
  bo_regular_object "$OBJECT_DIR" "$capture_key"
  mkdir -p "$STAGING_DIR/objects/${capture_key%/*}"
  bo_run cp "$OBJECT_DIR/$capture_key" "$STAGING_DIR/objects/$capture_key"
  bo_regular_object "$OBJECT_DIR" "$capture_key"
  chmod 600 "$STAGING_DIR/objects/$capture_key"
done < "$STAGING_DIR/$REFERENCES_FILE"
bo_validate_references "$STAGING_DIR/$REFERENCES_FILE" "$STAGING_DIR/objects" "$STAGING_DIR/captured-references"
bo_same_file "$STAGING_DIR/$REFERENCES_FILE" "$STAGING_DIR/captured-references" || fail CAPTURE_MISMATCH

while IFS="$(printf '\t')" read -r capture_hash capture_path; do
  if [ "$capture_hash" = directory ]; then
    mkdir -p "$STAGING_DIR/config/$capture_path"
  else
    [ -f "$CONFIG_DIR/$capture_path" ] && [ ! -L "$CONFIG_DIR/$capture_path" ] || fail CONFIG_CHANGED
    bo_run cp "$CONFIG_DIR/$capture_path" "$STAGING_DIR/config/$capture_path"
    chmod 600 "$STAGING_DIR/config/$capture_path"
  fi
done < "$STAGING_DIR/config-before"
config_inventory "$STAGING_DIR/config" "$STAGING_DIR/config-captured"
bo_same_file "$STAGING_DIR/config-before" "$STAGING_DIR/config-captured" || fail CONFIG_CHANGED

REASON_CODE=ARCHIVE_FAILED
# Controlled staging trees contain only regular 0600 files and 0700 dirs.
bo_run tar -C "$STAGING_DIR/objects" -czf "$STAGING_DIR/$OBJECTS_FILE" .
bo_run tar -C "$STAGING_DIR/config" -czf "$STAGING_DIR/$CONFIG_FILE" .env.production docker-compose.production.yml nginx.conf searxng mysql-init
bo_run tar -C "$STAGING_DIR/objects-check" -xzf "$STAGING_DIR/$OBJECTS_FILE"
bo_run tar -C "$STAGING_DIR/config-check" -xzf "$STAGING_DIR/$CONFIG_FILE"
bo_validate_references "$STAGING_DIR/$REFERENCES_FILE" "$STAGING_DIR/objects-check" "$STAGING_DIR/archive-references"
bo_same_file "$STAGING_DIR/$REFERENCES_FILE" "$STAGING_DIR/archive-references" || fail ARCHIVE_MISMATCH
config_inventory "$STAGING_DIR/config-check" "$STAGING_DIR/config-archived"
bo_same_file "$STAGING_DIR/config-before" "$STAGING_DIR/config-archived" || fail CONFIG_CHANGED
config_inventory "$CONFIG_DIR" "$STAGING_DIR/config-after"
bo_same_file "$STAGING_DIR/config-before" "$STAGING_DIR/config-after" || fail CONFIG_CHANGED
printf "SELECT CONCAT('CAPTURED|',CONNECTION_ID(),'|',IS_USED_LOCK('%s'));\n" "$LOCK_NAME" >&8
lock_reply CAPTURED
[ "$LOCK_REPLY" = "CAPTURED|$CONNECTION_ID|$CONNECTION_ID" ] || fail LOCK_LOST
# No further source reads. Keep the named lock through manifest publication.
printf "UNLOCK TABLES;\nSELECT CONCAT('UNLOCKED|',CONNECTION_ID(),'|',IS_USED_LOCK('%s'));\n" "$LOCK_NAME" >&8
lock_reply UNLOCKED
[ "$LOCK_REPLY" = "UNLOCKED|$CONNECTION_ID|$CONNECTION_ID" ] || fail LOCK_LOST
bo_run gzip -c "$STAGING_DIR/database.sql" > "$STAGING_DIR/$DATABASE_FILE"
bo_run gzip -t "$STAGING_DIR/$DATABASE_FILE"

REFERENCE_COUNT=$(wc -l < "$STAGING_DIR/$REFERENCES_FILE" | tr -d '[:space:]')
{
  printf 'format=subject-agent-backup.v2\nbatch_id=%s\ncreated_at=%s\n' "$BATCH_ID" "$STARTED_AT"
  for artifact_kind in database objects config references; do
    case "$artifact_kind" in database) artifact=$DATABASE_FILE;; objects) artifact=$OBJECTS_FILE;; config) artifact=$CONFIG_FILE;; references) artifact=$REFERENCES_FILE;; esac
    bo_hash "$STAGING_DIR/$artifact"
    printf '%s_file=%s\n%s_sha256=%s\n' "$artifact_kind" "$artifact" "$artifact_kind" "$BO_HASH"
  done
  printf 'reference_count=%s\nmigration_count=%s\nmigration_head=%s\ncomplete=true\n' "$REFERENCE_COUNT" "$MIGRATION_COUNT" "$MIGRATION_HEAD"
} > "$STAGING_DIR/manifest"
chmod 600 "$STAGING_DIR/$DATABASE_FILE" "$STAGING_DIR/$OBJECTS_FILE" "$STAGING_DIR/$CONFIG_FILE" "$STAGING_DIR/$REFERENCES_FILE" "$STAGING_DIR/manifest"
for artifact in "$DATABASE_FILE" "$OBJECTS_FILE" "$CONFIG_FILE" "$REFERENCES_FILE"; do
  mv "$STAGING_DIR/$artifact" "$DIR/$artifact"
done
mv "$STAGING_DIR/manifest" "$DIR/$MANIFEST_FILE"
COMMITTED=1

# Retention only deletes exact, complete v2 batches. Never glob-delete payloads.
find "$DIR" -maxdepth 1 -type f -name 'subject-agent-backup-*.manifest' -mtime +"$KEEP_DAYS" > "$STAGING_DIR/expired"
while IFS= read -r expired_manifest; do
  expired_name=${expired_manifest##*/}
  expired_id=${expired_name#subject-agent-backup-}; expired_id=${expired_id%.manifest}
  case "$expired_id" in ''|*[!A-Za-z0-9._-]*) continue;; esac
  [ "$expired_id" != "$BATCH_ID" ] || continue
  awk -F '=' -v id="$expired_id" '
    {if (NF!=2 || seen[$1]++) bad=1; value[$1]=$2}
    $1 !~ /^(format|batch_id|created_at|database_file|database_sha256|objects_file|objects_sha256|config_file|config_sha256|references_file|references_sha256|reference_count|migration_count|migration_head|complete)$/ {bad=1}
    END {exit !( NR==15 && !bad && value["format"]=="subject-agent-backup.v2" && value["complete"]=="true" && value["batch_id"]==id &&
      value["database_file"]=="subject_agent-" id ".sql.gz" && value["objects_file"]=="research-objects-" id ".tar.gz" &&
      value["config_file"]=="config-" id ".tar.gz" && value["references_file"]=="references-" id ".tsv")}
  ' "$expired_manifest" || continue
  expired_complete=1
  for expired_artifact in "subject_agent-$expired_id.sql.gz" "research-objects-$expired_id.tar.gz" "config-$expired_id.tar.gz" "references-$expired_id.tsv"; do
    [ -f "$DIR/$expired_artifact" ] && [ ! -L "$DIR/$expired_artifact" ] || expired_complete=0
  done
  [ "$expired_complete" = 1 ] || continue
  for expired_kind in database objects config references; do
    expired_artifact=$(awk -F '=' -v key="${expired_kind}_file" '$1==key {print $2}' "$expired_manifest")
    expired_hash=$(awk -F '=' -v key="${expired_kind}_sha256" '$1==key {print $2}' "$expired_manifest")
    bo_hash "$DIR/$expired_artifact" || { expired_complete=0; break; }
    [ "$BO_HASH" = "$expired_hash" ] || expired_complete=0
  done
  [ "$expired_complete" = 1 ] || continue
  rm -f "$expired_manifest" "$DIR/subject_agent-$expired_id.sql.gz" "$DIR/research-objects-$expired_id.tar.gz" "$DIR/config-$expired_id.tar.gz" "$DIR/references-$expired_id.tsv"
  expired_result="$DIR/subject-agent-backup-$expired_id.result"
  if [ -f "$expired_result" ] && [ ! -L "$expired_result" ] && awk -F '=' -v id="$expired_id" '
    {if (NF!=2 || seen[$1]++) bad=1; value[$1]=$2}
    END {exit !( !bad && value["format"]=="subject-agent-backup-result.v1" && value["status"]=="success" &&
      value["batch_id"]==id && value["manifest_file"]=="subject-agent-backup-" id ".manifest")}
  ' "$expired_result"; then
    rm -f "$expired_result"
  fi
done < "$STAGING_DIR/expired"
printf '备份完成：%s + %s（保留 %s 天）\n' "$DIR/$DATABASE_FILE" "$DIR/$MANIFEST_FILE" "$KEEP_DAYS"
