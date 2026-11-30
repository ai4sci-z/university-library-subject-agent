#!/bin/sh
# Run sequentially, waiting a full interval after completion (including failures).
set -eu
umask 077
export LC_ALL=C

INTERVAL="${BACKUP_INTERVAL_SECONDS:-86400}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
DIR="${BACKUP_DIR:-/backups}"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

valid_number() {
  case "$1" in ''|0*|*[!0-9]*) return 1 ;; esac
  [ "${#1}" -le 9 ] && [ "$1" -ge "$2" ] && [ "$1" -le "$3" ]
}
valid_number "$INTERVAL" 60 604800 || {
  printf '%s\n' 'backup scheduler: invalid BACKUP_INTERVAL_SECONDS (60..604800)' >&2
  exit 2
}
valid_number "$KEEP_DAYS" 1 3650 || {
  printf '%s\n' 'backup scheduler: invalid BACKUP_KEEP_DAYS (1..3650)' >&2
  exit 2
}
[ ! -L "$DIR" ] && { [ ! -e "$DIR" ] || [ -d "$DIR" ]; } || exit 2
mkdir -p "$DIR"
chmod 700 "$DIR"
STATE_FILE="$DIR/scheduler.result"
[ ! -L "$STATE_FILE" ] && [ ! -d "$STATE_FILE" ] || exit 2
CHILD=''
CHILD_GROUP=0
TEMP=''
STATE=waiting
STARTED=0
FINISHED=0
NEXT_DUE=0
LAST_SUCCESS=0
LAST_FAILURE=0
LAST_FAILURE_EXIT_CODE=0
EXIT_CODE=0
STOP_REQUESTED=0

persist_state() {
  TEMP=$(mktemp "$DIR/.scheduler.XXXXXX")
  {
    printf 'format=subject-agent-backup-scheduler.v1\n'
    printf 'state=%s\ninterval_seconds=%s\nkeep_days=%s\n' "$STATE" "$INTERVAL" "$KEEP_DAYS"
    printf 'started_at_epoch=%s\nfinished_at_epoch=%s\nnext_due_epoch=%s\n' "$STARTED" "$FINISHED" "$NEXT_DUE"
    printf 'last_success_epoch=%s\nlast_failure_epoch=%s\nlast_failure_exit_code=%s\nexit_code=%s\n' \
      "$LAST_SUCCESS" "$LAST_FAILURE" "$LAST_FAILURE_EXIT_CODE" "$EXIT_CODE"
  } > "$TEMP"
  chmod 600 "$TEMP"
  mv -f "$TEMP" "$STATE_FILE"
  TEMP=''
}

stop_child() {
  [ -n "$CHILD" ] || return 0
  if [ "$CHILD_GROUP" -eq 1 ]; then
    kill -TERM -- "-$CHILD" 2>/dev/null || true
  else
    kill -TERM "$CHILD" 2>/dev/null || true
  fi
  wait "$CHILD" 2>/dev/null || true
  CHILD=''
}

cleanup() {
  stop_child
  [ -z "$TEMP" ] || rm -f "$TEMP"
}

stop() {
  trap '' HUP INT TERM
  stop_child
  if [ "$STATE" = running ]; then
    FINISHED=$(date -u +%s)
    LAST_FAILURE=$FINISHED
    LAST_FAILURE_EXIT_CODE=143
    EXIT_CODE=143
    NEXT_DUE=$((FINISHED + INTERVAL))
  fi
  STATE=stopped
  persist_state
  exit 0
}
trap cleanup EXIT
trap stop HUP INT TERM

# Read data as data; a result file is never shell code. Invalid state starts fresh.
if [ -f "$STATE_FILE" ]; then
  previous=$(awk -F= '
    $1 ~ /^(format|state|interval_seconds|keep_days|started_at_epoch|finished_at_epoch|next_due_epoch|last_success_epoch|last_failure_epoch|last_failure_exit_code|exit_code)$/ {
      if (seen[$1]++ || NF != 2) bad=1; value[$1]=$2
    }
    END {
      if (bad || value["format"] != "subject-agent-backup-scheduler.v1" ||
          value["state"] !~ /^(waiting|running|stopped)$/) exit 1
      split("interval_seconds keep_days started_at_epoch finished_at_epoch next_due_epoch last_success_epoch last_failure_epoch last_failure_exit_code exit_code", keys, " ")
      for (i in keys) if (value[keys[i]] !~ /^(0|[1-9][0-9]*)$/ || length(value[keys[i]]) > 11) exit 1
      print value["state"], value["interval_seconds"], value["started_at_epoch"], value["finished_at_epoch"], value["next_due_epoch"], value["last_success_epoch"], value["last_failure_epoch"], value["last_failure_exit_code"], value["exit_code"]
    }' "$STATE_FILE" 2>/dev/null) || previous=''
  if [ -n "$previous" ]; then
    set -- $previous
    PREVIOUS_STATE=$1
    PREVIOUS_INTERVAL=$2
    STARTED=$3
    FINISHED=$4
    NEXT_DUE=$5
    LAST_SUCCESS=$6
    LAST_FAILURE=$7
    LAST_FAILURE_EXIT_CODE=$8
    EXIT_CODE=$9
    NOW=$(date -u +%s)
    if [ "$PREVIOUS_STATE" = running ]; then
      # A crashed in-flight run must not cause a restart/retry storm.
      FINISHED=$NOW
      LAST_FAILURE=$NOW
      LAST_FAILURE_EXIT_CODE=125
      EXIT_CODE=125
      NEXT_DUE=$((NOW + INTERVAL))
    elif [ "$PREVIOUS_INTERVAL" -ne "$INTERVAL" ]; then
      NEXT_DUE=$((FINISHED + INTERVAL))
    fi
    [ "$NEXT_DUE" -le "$((NOW + INTERVAL))" ] || NEXT_DUE=$((NOW + INTERVAL))
  fi
fi
persist_state

while :; do
  NOW=$(date -u +%s)
  if [ "$NEXT_DUE" -gt "$NOW" ]; then
    CHILD_GROUP=0
    # A trap between fork and $! assignment would otherwise orphan the sleeper.
    trap 'STOP_REQUESTED=1' HUP INT TERM
    sleep "$((NEXT_DUE - NOW))" &
    CHILD=$!
    trap stop HUP INT TERM
    [ "$STOP_REQUESTED" -eq 0 ] || stop
    if ! wait "$CHILD"; then
      CHILD=''
      printf '%s\n' 'backup scheduler: interval wait failed' >&2
      exit 1
    fi
    CHILD=''
    continue
  fi
  STATE=running
  STARTED=$NOW
  NEXT_DUE=0
  persist_state
  # Never send backup subprocess output (which may contain client errors) to logs.
  # setsid also lets TERM reach descendants; backup.sh owns its own lock cleanup.
  CHILD_GROUP=0
  trap 'STOP_REQUESTED=1' HUP INT TERM
  if command -v setsid >/dev/null 2>&1; then
    CHILD_GROUP=1
    setsid sh "$SCRIPT_DIR/backup.sh" >/dev/null 2>&1 &
  else
    sh "$SCRIPT_DIR/backup.sh" >/dev/null 2>&1 &
  fi
  CHILD=$!
  trap stop HUP INT TERM
  [ "$STOP_REQUESTED" -eq 0 ] || stop
  EXIT_CODE=0
  wait "$CHILD" || EXIT_CODE=$?
  CHILD=''
  FINISHED=$(date -u +%s)
  NEXT_DUE=$((FINISHED + INTERVAL))
  if [ "$EXIT_CODE" -eq 0 ]; then
    LAST_SUCCESS=$FINISHED
  else
    LAST_FAILURE=$FINISHED
    LAST_FAILURE_EXIT_CODE=$EXIT_CODE
  fi
  STATE=waiting
  persist_state
  printf 'backup scheduler: exit_code=%s next_due_epoch=%s\n' "$EXIT_CODE" "$NEXT_DUE"
done
