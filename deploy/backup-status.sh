#!/bin/sh
# Read only: metadata health, not a substitute for restore.sh --verify-only.
set -eu
export LC_ALL=C
CHECK=0
case "${1:-}" in
  '') [ "$#" -eq 0 ] || exit 2 ;;
  --check) [ "$#" -eq 1 ] || exit 2; CHECK=1 ;;
  *) printf '%s\n' 'usage: sh backup-status.sh [--check]' >&2; exit 2 ;;
esac
DIR="${BACKUP_DIR:-/backups}"
INTERVAL="${BACKUP_INTERVAL_SECONDS:-86400}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
valid_number() {
  case "$1" in ''|0*|*[!0-9]*) return 1 ;; esac
  [ "${#1}" -le 9 ] && [ "$1" -ge "$2" ] && [ "$1" -le "$3" ]
}
valid_number "$INTERVAL" 60 604800 || { printf '%s\n' 'backup status: invalid interval' >&2; exit 2; }
valid_number "$KEEP_DAYS" 1 3650 || { printf '%s\n' 'backup status: invalid retention' >&2; exit 2; }
MAX_AGE="${BACKUP_MAX_AGE_SECONDS:-$((INTERVAL * 2))}"
valid_number "$MAX_AGE" 1 315360000 || { printf '%s\n' 'backup status: invalid maximum age' >&2; exit 2; }
NOW=$(date -u +%s)
LAST_SUCCESS=0
SUCCESS_BATCH=none
SUCCESS_MANIFEST=none
SUCCESS_REFERENCE_COUNT=0
SUCCESS_MIGRATION_COUNT=0
SUCCESS_MIGRATION_HEAD=none
LAST_FAILURE=0
FAILURE_BATCH=none
FAILURE_EXIT_CODE=0
INVALID_RESULTS=0

read_result() {
  awk -F= '
    function basename(s) { return s ~ /^[A-Za-z0-9._-]+$/ && s != "." && s != ".." && length(s) <= 255 }
    { if (NF != 2 || seen[$1]++) bad=1; value[$1]=$2 }
    END {
      if (bad || value["format"] != "subject-agent-backup-result.v1" ||
          value["status"] !~ /^(success|failure)$/ || !basename(value["batch_id"]) ||
          value["finished_at_epoch"] !~ /^[1-9][0-9]*$/ || length(value["finished_at_epoch"]) > 11 ||
          value["exit_code"] !~ /^(0|[1-9][0-9]*)$/ || value["exit_code"]+0 > 255) exit 1
      if (value["status"] == "success") {
        if (value["exit_code"] != "0" || value["manifest_file"] != "subject-agent-backup-" value["batch_id"] ".manifest") exit 1
      } else if (value["exit_code"] == "0" || value["manifest_file"] != "none") exit 1
      print value["status"], value["finished_at_epoch"], value["batch_id"], value["manifest_file"], value["exit_code"]
    }' "$1" 2>/dev/null
}

read_manifest() {
  awk -F= -v batch="$2" '
    function basename(s) { return s ~ /^[A-Za-z0-9._-]+$/ && s != "." && s != ".." && length(s) <= 255 }
    function hash(s) { return s ~ /^[0-9a-f]+$/ && length(s) == 64 }
    {
      if (NF != 2 || seen[$1]++ || $1 !~ /^(format|batch_id|created_at|database_file|database_sha256|objects_file|objects_sha256|config_file|config_sha256|references_file|references_sha256|reference_count|migration_count|migration_head|complete)$/) bad=1
      value[$1]=$2; count++
    }
    END {
      if (bad || count != 15 || value["format"] != "subject-agent-backup.v2" || value["complete"] != "true" ||
          value["batch_id"] != batch || value["created_at"] !~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z$/ ||
          value["reference_count"] !~ /^(0|[1-9][0-9]*)$/ || length(value["reference_count"]) > 18 ||
          value["migration_count"] !~ /^(0|[1-9][0-9]*)$/ || length(value["migration_count"]) > 18 ||
          !(hash(value["migration_head"]) || (value["migration_head"] == "none" && value["migration_count"] == "0"))) exit 1
      split("database objects config references", kinds, " ")
      for (i=1; i<=4; i++) if (!basename(value[kinds[i] "_file"]) || !hash(value[kinds[i] "_sha256"])) exit 1
      print value["reference_count"], value["migration_count"], value["migration_head"], value["database_file"], value["objects_file"], value["config_file"], value["references_file"]
    }' "$1" 2>/dev/null
}

# Only fixed, validated fields leave the backup volume. Never cat a result, env,
# SQL dump, arbitrary reason string or client stderr into a health-check log.
if [ -d "$DIR" ] && [ ! -L "$DIR" ]; then
  for result in "$DIR"/subject-agent-backup-*.result; do
    [ -f "$result" ] && [ ! -L "$result" ] || continue
    row=$(read_result "$result") || { INVALID_RESULTS=$((INVALID_RESULTS + 1)); continue; }
    set -- $row
    RESULT_STATUS=$1
    RESULT_EPOCH=$2
    RESULT_BATCH=$3
    RESULT_MANIFEST=$4
    RESULT_EXIT_CODE=$5
    if [ "${result##*/}" != "subject-agent-backup-$RESULT_BATCH.result" ] || [ "$RESULT_EPOCH" -gt "$NOW" ]; then
      INVALID_RESULTS=$((INVALID_RESULTS + 1))
      continue
    fi
    if [ "$RESULT_STATUS" = failure ]; then
      if [ "$RESULT_EPOCH" -ge "$LAST_FAILURE" ]; then
        LAST_FAILURE=$RESULT_EPOCH
        FAILURE_BATCH=$RESULT_BATCH
        FAILURE_EXIT_CODE=$RESULT_EXIT_CODE
      fi
      continue
    fi
    [ "$RESULT_EPOCH" -ge "$LAST_SUCCESS" ] || continue
    if [ ! -f "$DIR/$RESULT_MANIFEST" ] || [ -L "$DIR/$RESULT_MANIFEST" ]; then
      INVALID_RESULTS=$((INVALID_RESULTS + 1))
      continue
    fi
    manifest=$(read_manifest "$DIR/$RESULT_MANIFEST" "$RESULT_BATCH") || {
      INVALID_RESULTS=$((INVALID_RESULTS + 1)); continue
    }
    set -- $manifest
    REFERENCES=$1
    MIGRATIONS=$2
    HEAD=$3
    shift 3
    PRESENT=1
    for artifact in "$@"; do
      [ -f "$DIR/$artifact" ] && [ ! -L "$DIR/$artifact" ] || PRESENT=0
    done
    if [ "$PRESENT" -ne 1 ]; then
      INVALID_RESULTS=$((INVALID_RESULTS + 1))
      continue
    fi
    LAST_SUCCESS=$RESULT_EPOCH
    SUCCESS_BATCH=$RESULT_BATCH
    SUCCESS_MANIFEST=$RESULT_MANIFEST
    SUCCESS_REFERENCE_COUNT=$REFERENCES
    SUCCESS_MIGRATION_COUNT=$MIGRATIONS
    SUCCESS_MIGRATION_HEAD=$HEAD
  done
fi

SCHEDULER_STATE=unavailable
NEXT_DUE=0
SCHEDULER_FAILURE=0
SCHEDULER_FAILURE_EXIT_CODE=0
if [ ! -L "$DIR" ] && [ -f "$DIR/scheduler.result" ] && [ ! -L "$DIR/scheduler.result" ]; then
  scheduler=$(awk -F= '
    { if (NF != 2 || seen[$1]++) bad=1; value[$1]=$2 }
    END {
      if (bad || value["format"] != "subject-agent-backup-scheduler.v1" || value["state"] !~ /^(waiting|running|stopped)$/) exit 1
      split("next_due_epoch last_failure_epoch last_failure_exit_code", keys, " ")
      for (i in keys) if (value[keys[i]] !~ /^(0|[1-9][0-9]*)$/ || length(value[keys[i]]) > 11) exit 1
      if (value["last_failure_exit_code"]+0 > 255) exit 1
      print value["state"], value["next_due_epoch"], value["last_failure_epoch"], value["last_failure_exit_code"]
    }' "$DIR/scheduler.result" 2>/dev/null) || scheduler=''
  if [ -n "$scheduler" ]; then
    set -- $scheduler
    SCHEDULER_STATE=$1
    NEXT_DUE=$2
    SCHEDULER_FAILURE=$3
    SCHEDULER_FAILURE_EXIT_CODE=$4
  fi
fi

HEALTH=ok
AGE=0
if [ "$LAST_SUCCESS" -eq 0 ]; then
  HEALTH=missing
else
  AGE=$((NOW - LAST_SUCCESS))
  if [ "$AGE" -gt "$MAX_AGE" ]; then
    HEALTH=stale
  elif [ "$LAST_FAILURE" -gt "$LAST_SUCCESS" ] || [ "$SCHEDULER_FAILURE" -gt "$LAST_SUCCESS" ]; then
    HEALTH=failed
  fi
fi
printf 'format=subject-agent-backup-status.v1\nhealth=%s\n' "$HEALTH"
printf 'interval_seconds=%s\nkeep_days=%s\nmax_age_seconds=%s\n' "$INTERVAL" "$KEEP_DAYS" "$MAX_AGE"
printf 'scheduler_state=%s\nnext_due_epoch=%s\n' "$SCHEDULER_STATE" "$NEXT_DUE"
printf 'last_success_epoch=%s\nsuccess_age_seconds=%s\nlast_success_batch_id=%s\nlast_success_manifest_file=%s\n' \
  "$LAST_SUCCESS" "$AGE" "$SUCCESS_BATCH" "$SUCCESS_MANIFEST"
printf 'reference_count=%s\nmigration_count=%s\nmigration_head=%s\n' \
  "$SUCCESS_REFERENCE_COUNT" "$SUCCESS_MIGRATION_COUNT" "$SUCCESS_MIGRATION_HEAD"
printf 'last_failure_epoch=%s\nlast_failure_batch_id=%s\nlast_failure_exit_code=%s\n' "$LAST_FAILURE" "$FAILURE_BATCH" "$FAILURE_EXIT_CODE"
printf 'scheduler_last_failure_epoch=%s\nscheduler_last_failure_exit_code=%s\ninvalid_result_count=%s\n' \
  "$SCHEDULER_FAILURE" "$SCHEDULER_FAILURE_EXIT_CODE" "$INVALID_RESULTS"
[ "$CHECK" -eq 0 ] || [ "$HEALTH" = ok ]
