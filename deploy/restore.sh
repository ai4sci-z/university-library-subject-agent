#!/bin/sh
# Restore only a trusted, complete v2 batch into a separate empty destination.
set -eu
umask 077

fail() { printf '%s\n' "Restore failed: $1" >&2; exit 1; }
same_file() {
  LEFT_HASH=$(sha256sum "$1") || return 1
  RIGHT_HASH=$(sha256sum "$2") || return 1
  [ "${LEFT_HASH%% *}" = "${RIGHT_HASH%% *}" ]
}
[ "$#" -eq 2 ] || fail 'usage: restore.sh <manifest> --verify-only|--restore'
MANIFEST=$1
MODE=$2
case "$MODE" in --verify-only|--restore) ;; *) fail 'invalid mode' ;; esac
[ -f "$MANIFEST" ] && [ ! -L "$MANIFEST" ] || fail 'manifest must be a regular file'
[ "$(wc -c < "$MANIFEST" | tr -d ' ')" -le 8192 ] || fail 'manifest is too large'
BATCH_DIR=$(CDPATH= cd -- "$(dirname -- "$MANIFEST")" && pwd -P)
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)

# Never source a manifest or configuration file as shell code.
awk -F= '
  NF != 2 || seen[$1]++ { bad=1 }
  $1 !~ /^(format|batch_id|created_at|database_file|database_sha256|objects_file|objects_sha256|config_file|config_sha256|references_file|references_sha256|reference_count|migration_count|migration_head|complete)$/ { bad=1 }
  END { if (bad || NR != 15) exit 1 }
' "$MANIFEST" || fail 'invalid or duplicate manifest fields'
field() { awk -F= -v key="$1" '$1==key {print $2}' "$MANIFEST"; }
[ "$(field format)" = 'subject-agent-backup.v2' ] || fail 'a complete v2 backup is required'
[ "$(field complete)" = true ] || fail 'backup is incomplete'
BATCH_ID=$(field batch_id)
printf '%s\n' "$BATCH_ID" | LC_ALL=C grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' || fail 'invalid batch identifier'
printf '%s\n' "$(field created_at)" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$' || fail 'invalid creation time'
REFERENCE_COUNT=$(field reference_count)
MIGRATION_COUNT=$(field migration_count)
MIGRATION_HEAD=$(field migration_head)
printf '%s\n' "$REFERENCE_COUNT" | grep -Eq '^(0|[1-9][0-9]{0,8})$' || fail 'invalid reference count'
printf '%s\n' "$MIGRATION_COUNT" | grep -Eq '^(0|[1-9][0-9]{0,5})$' || fail 'invalid migration count'
if [ "$MIGRATION_COUNT" -eq 0 ]; then
  [ "$MIGRATION_HEAD" = none ] || fail 'unexpected migration head'
else
  printf '%s\n' "$MIGRATION_HEAD" | grep -Eq '^[0-9a-f]{64}$' || fail 'invalid migration head'
fi

ARTIFACT_NAMES=''
for KIND in database objects config references; do
  NAME=$(field "${KIND}_file")
  EXPECTED_HASH=$(field "${KIND}_sha256")
  printf '%s\n' "$NAME" | LC_ALL=C grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,190}$' || fail 'invalid artifact filename'
  printf '%s\n' "$EXPECTED_HASH" | grep -Eq '^[0-9a-f]{64}$' || fail 'invalid artifact digest'
  [ "$NAME" != "$(basename -- "$MANIFEST")" ] || fail 'manifest cannot be a payload'
  case " $ARTIFACT_NAMES " in *" $NAME "*) fail 'duplicate artifact filename' ;; esac
  ARTIFACT_NAMES="$ARTIFACT_NAMES $NAME"
  [ -f "$BATCH_DIR/$NAME" ] && [ ! -L "$BATCH_DIR/$NAME" ] || fail 'missing or linked artifact'
done

STAGE=$(mktemp -d "${TMPDIR:-/tmp}/subject-agent-restore.XXXXXXXX")
STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
TARGET_STARTED=0
SUCCESS=0
OBJECT_LOCK=''
CONFIG_LOCK=''
release_locks() {
  if [ -n "$CONFIG_LOCK" ]; then rmdir "$CONFIG_LOCK" || return 1; CONFIG_LOCK=''; fi
  if [ -n "$OBJECT_LOCK" ]; then rmdir "$OBJECT_LOCK" || return 1; OBJECT_LOCK=''; fi
}
cleanup() {
  CODE=$?
  trap - EXIT HUP INT TERM
  if [ "$TARGET_STARTED" -eq 1 ] && [ "$SUCCESS" -ne 1 ]; then
    # A failed SQL import is not transactional. Keep its guard and data for diagnosis.
    { printf 'format=subject-agent-restore-result.v1\nstatus=failed\nbatch_id=%s\n' "$BATCH_ID"
      printf 'started_at=%s\ncompleted_at=%s\n' "$STARTED_AT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    } > "$CONFIG_TARGET/restore-result.manifest" 2>/dev/null || true
  fi
  release_locks 2>/dev/null || CODE=1
  rm -rf -- "$STAGE"
  exit "$CODE"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM
mkdir "$STAGE/objects" "$STAGE/config"
mkdir "$STAGE/payloads"
for KIND in database objects config references; do
  NAME=$(field "${KIND}_file")
  cp "$BATCH_DIR/$NAME" "$STAGE/payloads/$NAME" || fail 'artifact could not be staged'
  ACTUAL_HASH=$(sha256sum "$STAGE/payloads/$NAME" | awk '{print $1}')
  [ "$ACTUAL_HASH" = "$(field "${KIND}_sha256")" ] || fail 'artifact digest mismatch'
done

DATABASE_ARCHIVE="$STAGE/payloads/$(field database_file)"
OBJECT_ARCHIVE="$STAGE/payloads/$(field objects_file)"
CONFIG_ARCHIVE="$STAGE/payloads/$(field config_file)"
REFERENCES="$STAGE/payloads/$(field references_file)"

validate_archive() {
  ARCHIVE=$1
  KIND=$2
  tar -tzf "$ARCHIVE" > "$STAGE/$KIND.entries" 2>/dev/null || fail 'archive cannot be listed'
  tar -tvzf "$ARCHIVE" > "$STAGE/$KIND.types" 2>/dev/null || fail 'archive metadata is invalid'
  awk 'substr($0,1,1)!="-" && substr($0,1,1)!="d" {exit 1}' "$STAGE/$KIND.types" || fail 'archive contains a link or special file'
  while IFS= read -r ENTRY; do
    ENTRY=${ENTRY#./}
    case "$ENTRY" in ''|.) continue ;; /*|../*|*/../*|*/..|*'//'*) fail 'archive path escapes its root' ;; esac
    if [ "$KIND" = objects ]; then
      printf '%s\n' "$ENTRY" | grep -Eq '^(sha256|image-sha256)(/|/[0-9a-f]{2}/|/[0-9a-f]{2}/[0-9a-f]{64})$' || fail 'unexpected object path'
    else
      printf '%s\n' "$ENTRY" | LC_ALL=C grep -Eq '^(\.env\.production|docker-compose\.production\.yml|nginx\.conf|searxng/([A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]*|mysql-init/([A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]*)$' || fail 'unexpected configuration path'
    fi
  done < "$STAGE/$KIND.entries"
}
gzip -t "$DATABASE_ARCHIVE" 2>/dev/null || fail 'invalid SQL compression'
validate_archive "$OBJECT_ARCHIVE" objects
validate_archive "$CONFIG_ARCHIVE" config
tar -xzf "$OBJECT_ARCHIVE" -C "$STAGE/objects" --no-same-owner --no-same-permissions 2>/dev/null || fail 'object extraction failed'
tar -xzf "$CONFIG_ARCHIVE" -C "$STAGE/config" --no-same-owner --no-same-permissions 2>/dev/null || fail 'configuration extraction failed'
for REQUIRED in .env.production docker-compose.production.yml nginx.conf searxng/settings.yml mysql-init/10-runtime-least-privilege.sql; do
  [ -f "$STAGE/config/$REQUIRED" ] && [ ! -L "$STAGE/config/$REQUIRED" ] || fail 'required configuration is absent'
done
find "$STAGE/config" "$STAGE/objects" -type d -exec chmod 700 {} +
find "$STAGE/config" "$STAGE/objects" -type f -exec chmod 600 {} +

# The object list must describe exactly the captured durable files, including images and Word.
awk -F '\t' '
  NF!=3 || $1 !~ /^(sha256|image-sha256)\/[0-9a-f][0-9a-f]\/[0-9a-f]+$/ || length($2)!=64 || $2 !~ /^[0-9a-f]+$/ || $3 !~ /^[1-9][0-9]*$/ || length($3)>18 || seen[$1]++ {bad=1}
  END {if(bad)exit 1}
' "$REFERENCES" || fail 'invalid object reference list'
LC_ALL=C sort "$REFERENCES" > "$STAGE/canonical-references"
same_file "$REFERENCES" "$STAGE/canonical-references" || fail 'references must be sorted and newline-terminated'
[ "$(wc -l < "$REFERENCES" | tr -d ' ')" = "$REFERENCE_COUNT" ] || fail 'object reference count mismatch'
cut -f1 "$REFERENCES" | LC_ALL=C sort > "$STAGE/expected-objects"
(CDPATH= cd "$STAGE/objects" && find . -type f | sed 's#^./##' | LC_ALL=C sort) > "$STAGE/actual-objects"
same_file "$STAGE/expected-objects" "$STAGE/actual-objects" || fail 'archive and reference list disagree'
TAB=$(printf '\t')
while IFS="$TAB" read -r KEY HASH SIZE; do
  printf '%s\n' "$KEY" | grep -Eq '^(sha256|image-sha256)/[0-9a-f]{2}/[0-9a-f]{64}$' || fail 'invalid content address'
  [ "${KEY##*/}" = "$HASH" ] || fail 'object address and digest disagree'
  PREFIX=${KEY#*/}; PREFIX=${PREFIX%%/*}
  [ "$PREFIX" = "$(printf '%.2s' "$HASH")" ] || fail 'invalid content prefix'
  [ "$(wc -c < "$STAGE/objects/$KEY" | tr -d ' ')" = "$SIZE" ] || fail 'object size mismatch'
  [ "$(sha256sum "$STAGE/objects/$KEY" | awk '{print $1}')" = "$HASH" ] || fail 'object content mismatch'
done < "$REFERENCES"
gzip -dc "$DATABASE_ARCHIVE" > "$STAGE/database.sql" || fail 'SQL extraction failed'
[ -s "$STAGE/database.sql" ] || fail 'SQL is empty'
# Our single-schema dumps never select or create a different database.
if LC_ALL=C grep -Eiq '^[[:space:]]*(USE[[:space:]]|CREATE[[:space:]]+DATABASE[[:space:]]|DROP[[:space:]]+DATABASE[[:space:]])' "$STAGE/database.sql"; then
  fail 'multi-database SQL is not supported'
fi
if [ "$MODE" = --verify-only ]; then
  printf 'Backup verified: batch=%s references=%s migrations=%s\n' "$BATCH_ID" "$REFERENCE_COUNT" "$MIGRATION_COUNT"
  exit 0
fi

[ -n "${MYSQL_DATABASE:-}" ] && [ "${RESTORE_CONFIRM_DATABASE:-}" = "$MYSQL_DATABASE" ] || fail 'explicit target database confirmation is required'
printf '%s\n' "$MYSQL_DATABASE" | grep -Eq '^[A-Za-z][A-Za-z0-9_]{0,63}$' || fail 'invalid target database name'
case "$MYSQL_DATABASE" in mysql|sys|information_schema|performance_schema) fail 'system databases cannot be restored' ;; esac
[ -n "${MYSQL_ROOT_PASSWORD:-}" ] || fail 'database credentials are required'
export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"
mysql_target() {
  mysql --protocol=tcp --host="${MYSQL_HOST:-mysql}" --port="${MYSQL_PORT:-3306}" --user="${MYSQL_USER:-root}" \
    --connect-timeout=10 --skip-reconnect --batch --skip-column-names --binary-mode "$MYSQL_DATABASE" "$@" 2> "$STAGE/mysql-errors"
}
empty_directory() {
  [ -n "$1" ] && [ -d "$1" ] && [ ! -L "$1" ] || fail 'restore directories must already exist and not be links'
  [ -z "$(find "$1" -mindepth 1 -maxdepth 1 -print -quit)" ] || fail 'restore directories must be empty'
}
empty_directory "${RESTORE_OBJECT_DIR:-}"
empty_directory "${RESTORE_CONFIG_DIR:-}"
OBJECT_TARGET=$(CDPATH= cd "$RESTORE_OBJECT_DIR" && pwd -P)
CONFIG_TARGET=$(CDPATH= cd "$RESTORE_CONFIG_DIR" && pwd -P)
for LEFT in "$OBJECT_TARGET" "$CONFIG_TARGET"; do
  for RIGHT in "$BATCH_DIR" "$STAGE"; do
    case "$LEFT/" in "$RIGHT/"*) fail 'restore target overlaps backup or staging' ;; esac
    case "$RIGHT/" in "$LEFT/"*) fail 'restore target contains backup or staging' ;; esac
  done
done
case "$OBJECT_TARGET/" in "$CONFIG_TARGET/"*) fail 'restore destinations overlap' ;; esac
case "$CONFIG_TARGET/" in "$OBJECT_TARGET/"*) fail 'restore destinations overlap' ;; esac
OBJECT_UID=${RESTORE_OBJECT_UID:-1000}
OBJECT_GID=${RESTORE_OBJECT_GID:-1000}
printf '%s\n' "$OBJECT_UID:$OBJECT_GID" | grep -Eq '^[0-9]{1,9}:[0-9]{1,9}$' || fail 'invalid object ownership'
HELPER="$SCRIPT_DIR/lib/backup-objects.sh"
TABLE_COUNT=$(mysql_target -e 'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE()') || fail 'target database cannot be inspected'
[ "$TABLE_COUNT" = 0 ] || fail 'target database must be empty; existing data was not changed'
[ -f "$HELPER" ] || fail 'object validation helper is unavailable'
# Database guards do not protect shared filesystem targets across different schemas.
mkdir "$OBJECT_TARGET/.subject-agent-restore.lock" 2>/dev/null || fail 'object destination is already being restored'
OBJECT_LOCK="$OBJECT_TARGET/.subject-agent-restore.lock"
mkdir "$CONFIG_TARGET/.subject-agent-restore.lock" 2>/dev/null || fail 'configuration destination is already being restored'
CONFIG_LOCK="$CONFIG_TARGET/.subject-agent-restore.lock"
for DESTINATION in "$OBJECT_TARGET" "$CONFIG_TARGET"; do
  [ -z "$(find "$DESTINATION" -mindepth 1 -maxdepth 1 ! -name .subject-agent-restore.lock -print -quit)" ] \
    || fail 'restore destination changed before its lock was acquired'
done
# Atomic marker rejects competing restorers after both observe an empty target.
mysql_target -e 'CREATE TABLE __subject_agent_restore_guard (id TINYINT PRIMARY KEY)' >/dev/null || fail 'target database is already being restored'
TARGET_STARTED=1
chmod 700 "$OBJECT_TARGET" "$CONFIG_TARGET"
mysql_target < "$STAGE/database.sql" >/dev/null || fail 'SQL import failed; keep target isolated and inspect the failed restore'
cp -R "$STAGE/objects/." "$OBJECT_TARGET/" || fail 'object installation failed'
cp -R "$STAGE/config/." "$CONFIG_TARGET/" || fail 'configuration installation failed'
RESEARCH_OBJECT_BACKUP_SOURCE="$OBJECT_TARGET" sh "$HELPER" "$STAGE/restored-references.tsv" > "$STAGE/object-validation.log" 2>&1 \
  || fail 'restored database references do not match restored files'
same_file "$REFERENCES" "$STAGE/restored-references.tsv" || fail 'restored references differ from the captured database'
HAS_LEDGER=$(mysql_target -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='__drizzle_migrations'") || fail 'migration ledger cannot be inspected'
ACTUAL_MIGRATIONS=0
ACTUAL_HEAD=none
if [ "$HAS_LEDGER" = 1 ]; then
  ACTUAL_MIGRATIONS=$(mysql_target -e 'SELECT COUNT(*) FROM __drizzle_migrations') || fail 'migration ledger cannot be read'
  if [ "$ACTUAL_MIGRATIONS" != 0 ]; then
    ACTUAL_HEAD=$(mysql_target -e 'SELECT hash FROM __drizzle_migrations ORDER BY created_at DESC,id DESC LIMIT 1') || fail 'migration head cannot be read'
  fi
fi
[ "$ACTUAL_MIGRATIONS" = "$MIGRATION_COUNT" ] && [ "$ACTUAL_HEAD" = "$MIGRATION_HEAD" ] || fail 'restored migration ledger disagrees with the batch'
chown -R "$OBJECT_UID:$OBJECT_GID" "$OBJECT_TARGET" || fail 'object ownership could not be restored'
mysql_target -e 'DROP TABLE __subject_agent_restore_guard' >/dev/null || fail 'restore guard could not be finalized'
{
  printf 'format=subject-agent-restore-result.v1\nstatus=completed\nbatch_id=%s\n' "$BATCH_ID"
  printf 'started_at=%s\ncompleted_at=%s\n' "$STARTED_AT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'reference_count=%s\nmigration_count=%s\n' "$REFERENCE_COUNT" "$MIGRATION_COUNT"
} > "$CONFIG_TARGET/restore-result.manifest"
release_locks || fail 'restore destination locks could not be released'
SUCCESS=1
printf 'Restore completed: batch=%s references=%s migrations=%s; services remain stopped\n' "$BATCH_ID" "$REFERENCE_COUNT" "$MIGRATION_COUNT"
