#!/bin/sh
# CLI: sh backup-objects.sh <output-references.tsv>. No database writes.
# Source with BACKUP_OBJECTS_LIBRARY_ONLY=1 to use the bo_* functions.

bo_fail() { BO_REASON=$1; return 1; }

bo_run() {
  "$@" 2>> "$BO_WORK/private.stderr" 8>&- 3>&- &
  BO_ACTIVE_PID=$!
  printf '%s\n' "$BO_ACTIVE_PID" > "$BO_WORK/active.pid"
  bo_status=0
  wait "$BO_ACTIVE_PID" || bo_status=$?
  BO_ACTIVE_PID=
  : > "$BO_WORK/active.pid"
  return "$bo_status"
}

bo_client_config() {
  MYSQL_HOST=${MYSQL_HOST:-mysql}
  MYSQL_PORT=${MYSQL_PORT:-3306}
  MYSQL_USER=${MYSQL_USER:-root}
  MYSQL_DATABASE=${MYSQL_DATABASE:-subject_agent}
  export MYSQL_HOST MYSQL_PORT MYSQL_USER MYSQL_DATABASE
  [ -n "${MYSQL_ROOT_PASSWORD:-}" ] || { bo_fail MYSQL_CONFIG_INVALID; return 1; }
  case "$MYSQL_PORT" in ''|*[!0-9]*) bo_fail MYSQL_CONFIG_INVALID; return 1;; esac
  [ "$MYSQL_PORT" -ge 1 ] && [ "$MYSQL_PORT" -le 65535 ] || return 1
  case "$MYSQL_DATABASE" in ''|*[!A-Za-z0-9_]*) bo_fail MYSQL_CONFIG_INVALID; return 1;; esac
  export MYSQL_ROOT_PASSWORD
  BO_CNF="$BO_WORK/client.cnf"
  # Option-file escaping keeps credentials out of argv, diagnostics and SQL.
  awk 'BEGIN {
    print "[client]";
    n=split("host port user password", keys, " ");
    split("MYSQL_HOST MYSQL_PORT MYSQL_USER MYSQL_ROOT_PASSWORD", vars, " ");
    for (i=1;i<=n;i++) {
      value=ENVIRON[vars[i]];
      if (value ~ /[\r\n]/) exit 1;
      escaped="";
      for (j=1;j<=length(value);j++) {
        c=substr(value,j,1);
        if (c=="\\" || c=="\"") escaped=escaped "\\";
        escaped=escaped c;
      }
      print keys[i] "=\"" escaped "\"";
    }
    print "protocol=tcp\n[mysql]\nconnect-timeout=10";
  }' > "$BO_CNF" || { bo_fail MYSQL_CONFIG_INVALID; return 1; }
  chmod 600 "$BO_CNF"
}

bo_query() {
  bo_run mysql --defaults-extra-file="$BO_CNF" --skip-reconnect --skip-force --batch --raw \
    --skip-column-names --database="$MYSQL_DATABASE" --execute="$1" > "$2" \
    || { bo_fail REFERENCE_QUERY_FAILED; return 1; }
}

bo_table_present() {
  bo_query "SELECT TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='$1'" "$BO_WORK/table" || return 1
  BO_TABLE_PRESENT=0
  [ -s "$BO_WORK/table" ] || return 0
  [ "$(cat "$BO_WORK/table")" = 'BASE TABLE' ] || { bo_fail TABLE_SHAPE_INVALID; return 1; }
  BO_TABLE_PRESENT=1
}

bo_hash() {
  bo_run sha256sum "$1" > "$BO_WORK/hash" || return 1
  BO_HASH=$(awk '{print $1}' "$BO_WORK/hash")
}

bo_same_file() {
  bo_hash "$1" || return 1
  BO_COMPARE_HASH=$BO_HASH
  bo_hash "$2" || return 1
  [ "$BO_COMPARE_HASH" = "$BO_HASH" ]
}

bo_regular_object() {
  bo_root=$1
  bo_key=$2
  [ -d "$bo_root" ] && [ ! -L "$bo_root" ] || { bo_fail OBJECT_ROOT_INVALID; return 1; }
  bo_family=${bo_key%%/*}
  bo_tail=${bo_key#*/}
  bo_prefix=${bo_tail%%/*}
  for bo_component in "$bo_root/$bo_family" "$bo_root/$bo_family/$bo_prefix"; do
    [ -d "$bo_component" ] && [ ! -L "$bo_component" ] || { bo_fail OBJECT_PATH_INVALID; return 1; }
  done
  [ -f "$bo_root/$bo_key" ] && [ ! -L "$bo_root/$bo_key" ] || { bo_fail OBJECT_MISSING; return 1; }
}

# The same byte validation is applied to the live store and extracted capture.
bo_validate_references() {
  bo_reference_file=$1
  bo_validation_root=$2
  bo_validated=$3
  [ -d "$bo_validation_root" ] && [ ! -L "$bo_validation_root" ] || { bo_fail OBJECT_ROOT_INVALID; return 1; }
  : > "$bo_validated"
  while IFS="$(printf '\t')" read -r bo_key bo_sha bo_size; do
    bo_regular_object "$bo_validation_root" "$bo_key" || return 1
    bo_hash "$bo_validation_root/$bo_key" || return 1
    [ "$BO_HASH" = "$bo_sha" ] || { bo_fail OBJECT_HASH_MISMATCH; return 1; }
    bo_actual_size=$(wc -c < "$bo_validation_root/$bo_key" | tr -d '[:space:]')
    [ "$bo_actual_size" -gt 0 ] || { bo_fail OBJECT_SIZE_MISMATCH; return 1; }
    [ "$bo_size" = actual ] || [ "$bo_size" = "$bo_actual_size" ] || { bo_fail OBJECT_SIZE_MISMATCH; return 1; }
    printf '%s\t%s\t%s\n' "$bo_key" "$bo_sha" "$bo_actual_size" >> "$bo_validated"
  done < "$bo_reference_file"
}

bo_collect_references() {
  bo_destination=$1
  bo_source=$2
  [ -d "$bo_source" ] && [ ! -L "$bo_source" ] || { bo_fail OBJECT_ROOT_INVALID; return 1; }
  : > "$BO_WORK/rows"
  for bo_table in research_source_objects attachment_pages research_word_jobs research_word_artifact_versions experts users; do
    bo_table_present "$bo_table" || return 1
    [ "$BO_TABLE_PRESENT" = 1 ] || continue
    case "$bo_table" in
      research_source_objects) bo_columns="HEX(storage_key),HEX(sha256),byte_size"; bo_where="storage_provider='local'";;
      attachment_pages) bo_columns="HEX(storage_key),HEX(attachment_sha256),byte_size"; bo_where="storage_provider='local'";;
      research_word_jobs) bo_columns="HEX(input_storage_key),HEX(input_object_sha256),input_byte_size"; bo_where="input_storage_provider='local' OR (input_storage_key IS NOT NULL AND input_storage_provider IS NULL)";;
      research_word_artifact_versions) bo_columns="HEX(storage_key),HEX(object_sha256),byte_size"; bo_where="storage_provider='local'";;
      experts|users) bo_columns="HEX(avatar_url)"; bo_where="avatar_url LIKE '/api/expert-avatar%'";;
    esac
    case "$bo_table" in experts|users) bo_tag=avatar;; *) bo_tag=object;; esac
    # A present table missing a selected/filter column fails even when empty.
    bo_query "SELECT '$bo_tag',$bo_columns FROM $bo_table WHERE $bo_where" "$BO_WORK/query" || return 1
    cat "$BO_WORK/query" >> "$BO_WORK/rows"
  done
  awk -F '\t' '
    function decode(s,    i,a,b,out) {
      if (length(s)%2 || s !~ /^[0-9A-Fa-f]+$/) {bad=1; return ""}
      out=""; s=tolower(s);
      for (i=1;i<=length(s);i+=2) {
        a=index("0123456789abcdef",substr(s,i,1))-1;
        b=index("0123456789abcdef",substr(s,i+1,1))-1;
        if (a*16+b<32 || a*16+b>126) {bad=1; return ""}
        out=out sprintf("%c",a*16+b);
      }
      return out;
    }
    {
      if ($1=="avatar" && NF==2) {
        url=decode($2); n=split(url,parts,"/");
        if (n!=5 || parts[1]!="" || parts[2]!="api" || parts[3]!="expert-avatar" || parts[5]!="content") {bad=1; next}
        hash=parts[4]; key="image-sha256/" substr(hash,1,2) "/" hash; size="actual";
      } else if ($1=="object" && NF==4) {
        key=decode($2); hash=decode($3); size=$4;
        if (size !~ /^[1-9][0-9]*$/ || length(size)>18) {bad=1; next}
      } else {bad=1; next}
      n=split(key,parts,"/");
      if (length(hash)!=64 || hash !~ /^[0-9a-f]+$/ || n!=3 || (parts[1]!="sha256" && parts[1]!="image-sha256") || parts[2]!=substr(hash,1,2) || parts[3]!=hash) {bad=1; next}
      print key "\t" hash "\t" size;
    }
    END {if (bad) exit 1}
  ' "$BO_WORK/rows" > "$BO_WORK/parsed" || { bo_fail REFERENCE_INVALID; return 1; }
  LC_ALL=C sort -u "$BO_WORK/parsed" > "$BO_WORK/unique"
  bo_validate_references "$BO_WORK/unique" "$bo_source" "$BO_WORK/validated" || return 1
  LC_ALL=C sort -u "$BO_WORK/validated" > "$bo_destination"
  chmod 600 "$bo_destination"
}

bo_cli_cleanup() {
  bo_exit=$?
  trap - 0 HUP INT TERM
  [ -z "${BO_ACTIVE_PID:-}" ] || kill -KILL "$BO_ACTIVE_PID" 2>/dev/null || true
  [ -z "${BO_ACTIVE_PID:-}" ] || wait "$BO_ACTIVE_PID" 2>/dev/null || true
  [ "$bo_exit" -eq 0 ] || printf 'Reference validation failed: %s\n' "${BO_REASON:-REFERENCE_VALIDATION_FAILED}" >&3
  rm -rf "$BO_WORK"
  exit "$bo_exit"
}

if [ "${BACKUP_OBJECTS_LIBRARY_ONLY:-0}" != 1 ]; then
  set -eu
  umask 077
  [ "$#" -eq 1 ] || { printf 'Usage: sh backup-objects.sh <output-references.tsv>\n' >&2; exit 2; }
  BO_OUTPUT=$1
  [ ! -e "$BO_OUTPUT" ] && [ ! -L "$BO_OUTPUT" ] || { printf 'Reference output must not exist\n' >&2; exit 2; }
  BO_WORK=$(mktemp -d "${TMPDIR:-/tmp}/subject-agent-references.XXXXXX")
  trap bo_cli_cleanup 0
  trap 'BO_REASON=INTERRUPTED; exit 1' HUP INT TERM
  exec 3>&2
  exec 2> "$BO_WORK/private.stderr"
  bo_client_config
  bo_collect_references "$BO_WORK/references.tsv" "${RESEARCH_OBJECT_BACKUP_SOURCE:-/research-objects}"
  mv "$BO_WORK/references.tsv" "$BO_OUTPUT"
fi
