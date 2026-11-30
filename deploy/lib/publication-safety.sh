#!/usr/bin/env bash

# The probe is trusted release source, never a command inside the target worker.
# No environment, volumes or network are passed to the disposable image probe.
publication_protocol_for_image() {
  local image_id capability
  image_id="$(docker image inspect --format '{{.Id}}' "$1" 2>/dev/null)" || return 1
  [[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  capability="$(docker run --rm -i --pull never --network none --read-only \
    --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
    --pids-limit 32 --memory 128m --entrypoint node "$image_id" \
    --input-type=module - /app/backend/dist < backend/scripts/probe-publication-protocol.mjs 2>/dev/null)" || return 1
  case "$capability" in V1|LEGACY) printf '%s' "$capability" ;; *) return 1 ;; esac
}

publication_protocol_for_container() {
  local capability
  capability="$(docker exec -i "$1" node --input-type=module - /app/backend/dist \
    < backend/scripts/probe-publication-protocol.mjs 2>/dev/null)" || return 1
  case "$capability" in V1|LEGACY) printf '%s' "$capability" ;; *) return 1 ;; esac
}

publication_service_is_stopped() {
  local ids id state
  ids="$(compose ps -a -q "$1" 2>/dev/null)" || return 1
  for id in $ids; do
    state="$(docker inspect -f '{{.State.Status}}' "$id" 2>/dev/null)" || return 1
    # Restarting/paused are not evidence that writes cannot resume.
    case "$state" in exited|created|dead) ;; *) return 1 ;; esac
  done
}

quiesce_publication_writers() {
  local service
  # Nginx gets its configured drain period; forced termination remains safe via
  # durable pending registration. The API must stop before its consumer.
  for service in frontend backend ingestion-worker; do
    compose stop "$service" >/dev/null 2>&1 || return 1
    publication_service_is_stopped "$service" || return 1
  done
}

publication_state_is_valid() {
  [[ "$1" =~ ^(0|[1-9][0-9]{0,11}):(0|[1-9][0-9]{0,11}):(0|[1-9][0-9]{0,11}):(0|[1-9][0-9]{0,11})$ ]]
}

publication_database_state_strict() {
  local shape value query
  shape="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -NB subject_agent -e "$1"' sh \
    "select concat(count(*), ':', coalesce(sum(table_type='BASE TABLE' and engine='InnoDB'),0)) from information_schema.tables where table_schema=database() and table_name='research_ingestion_jobs';" 2>/dev/null)" || return 1
  shape="$(printf '%s' "$shape" | tr -d '\r')"
  case "$shape" in 0:0) printf 'ABSENT'; return 0 ;; 1:1) ;; *) return 1 ;; esac
  shape="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -NB subject_agent -e "$1"' sh \
    "select count(*) from information_schema.columns where table_schema=database() and table_name='research_ingestion_jobs' and ((column_name='checkpoint' and data_type='json') or (column_name='input_hash' and column_type='varchar(64)' and is_nullable='NO'));" 2>/dev/null)" || return 1
  [ "$(printf '%s' "$shape" | tr -d '\r')" = "2" ] || return 1
  # A READ table lock waits for in-flight database transactions after the API
  # process exits. Only aggregates leave MySQL; no checkpoint or object key does.
  query="$(cat <<'SQL'
set session lock_wait_timeout=15;
set session innodb_lock_wait_timeout=15;
lock tables research_ingestion_jobs read;
select concat(coalesce(sum(s='legacy'),0), ':', coalesce(sum(s='pending'),0), ':',
  coalesce(sum(s='ready'),0), ':', coalesce(sum(s='invalid'),0)) from (
  select case
    when checkpoint is null then 'legacy'
    when JSON_TYPE(checkpoint) <> 'OBJECT' then 'invalid'
    when JSON_CONTAINS_PATH(checkpoint, 'one', '$.publication')=0 then 'legacy'
    when coalesce(
      JSON_TYPE(JSON_EXTRACT(checkpoint, '$.publication'))='OBJECT'
      and JSON_TYPE(JSON_EXTRACT(checkpoint, '$.publication.schemaVersion'))='INTEGER'
      and JSON_EXTRACT(checkpoint, '$.publication.schemaVersion')=1
      and JSON_TYPE(JSON_EXTRACT(checkpoint, '$.publication.status'))='STRING'
      and binary JSON_UNQUOTE(JSON_EXTRACT(checkpoint, '$.publication.status')) in ('pending','ready')
      and JSON_TYPE(JSON_EXTRACT(checkpoint, '$.publication.objectSha256'))='STRING'
      and REGEXP_LIKE(JSON_UNQUOTE(JSON_EXTRACT(checkpoint, '$.publication.objectSha256')), '^[0-9a-f]{64}$', 'c')
      and JSON_TYPE(JSON_EXTRACT(checkpoint, '$.publication.inputHash'))='STRING'
      and REGEXP_LIKE(JSON_UNQUOTE(JSON_EXTRACT(checkpoint, '$.publication.inputHash')), '^[0-9a-f]{64}$', 'c')
      and binary JSON_UNQUOTE(JSON_EXTRACT(checkpoint, '$.publication.inputHash'))=binary input_hash,
      0) then JSON_UNQUOTE(JSON_EXTRACT(checkpoint, '$.publication.status'))
    else 'invalid' end as s
  from research_ingestion_jobs
) as publication_states;
unlock tables;
SQL
)"
  value="$(compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -NB subject_agent -e "$1"' sh "$query" 2>/dev/null)" || return 1
  value="$(printf '%s' "$value" | tr -d '\r')"
  publication_state_is_valid "$value" || return 1
  printf '%s' "$value"
}

publication_rollback_is_compatible() {
  local capability="$1" state="$2" legacy pending ready invalid
  case "$capability" in V1|LEGACY) ;; *) return 1 ;; esac
  [ "$state" != ABSENT ] || return 0
  publication_state_is_valid "$state" || return 1
  IFS=: read -r legacy pending ready invalid <<< "$state"
  [ "$invalid" = 0 ] || return 1
  # Even ready/terminal v1 rows block legacy rollback: a legacy checkpoint
  # rewrite can erase the marker and make a future replay unsafe.
  [ "$capability" = V1 ] || { [ "$pending" = 0 ] && [ "$ready" = 0 ]; }
}

publication_staged_pair_is_bound() {
  local expected_image="$1" service id actual state launch expected_launch mounts destination
  [[ "$expected_image" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  for service in backend ingestion-worker; do
    id="$(compose ps -a -q "$service" 2>/dev/null)" || return 1
    [[ "$id" =~ ^[0-9a-f]{12,64}$ ]] || return 1
    actual="$(docker inspect --format '{{.Image}}' "$id" 2>/dev/null)" || return 1
    [ "$actual" = "$expected_image" ] || return 1
    state="$(docker inspect --format '{{.State.Status}}' "$id" 2>/dev/null)" || return 1
    case "$state" in created|exited) ;; *) return 1 ;; esac
    launch="$(docker inspect --format '{{json .Config.Entrypoint}}|{{json .Config.Cmd}}|{{.Config.WorkingDir}}' "$id" 2>/dev/null)" || return 1
    case "$service" in
      backend) expected_launch='["docker-entrypoint.sh"]|["node","backend/dist/boot.js"]|/app' ;;
      ingestion-worker) expected_launch='["docker-entrypoint.sh"]|["node","backend/dist/ingest-worker.js"]|/app' ;;
    esac
    [ "$launch" = "$expected_launch" ] || return 1
    # Only the runtime data locations in production Compose may be mounted.
    # Covering dist alone misses npm metadata, the launcher and interpreter.
    mounts="$(docker inspect --format '{{range .Mounts}}{{println .Destination}}{{end}}' "$id" 2>/dev/null)" || return 1
    while IFS= read -r destination; do
      [ -n "$destination" ] || continue
      [[ "$destination" = /* ]] || return 1
      destination="${destination%/}"
      case "$destination" in
        /data/research-objects|/data/research-objects/*|/tmp|/tmp/*) ;;
        *) return 1 ;;
      esac
    done <<< "$mounts"
  done
}

verify_publication_runtime_pair() {
  local expected_image="$1" expected_capability="${2:-V1}" service id actual capability
  [[ "$expected_image" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  case "$expected_capability" in V1|LEGACY) ;; *) return 1 ;; esac
  for service in backend ingestion-worker; do
    id="$(compose ps -q "$service" 2>/dev/null)" || return 1
    [[ "$id" =~ ^[0-9a-f]{12,64}$ ]] || return 1
    actual="$(docker inspect --format '{{.Image}}' "$id" 2>/dev/null)" || return 1
    [ "$actual" = "$expected_image" ] || return 1
    capability="$(publication_protocol_for_container "$id")" || return 1
    [ "$capability" = "$expected_capability" ] || return 1
  done
}
