#!/usr/bin/env bash
# Read-only gate for candidate or running images. Node runs in an isolated image;
# the server does not need a separate Node installation.
set -euo pipefail
cd "$(dirname "$0")/.."

COMPOSE_FILE="${COMPOSE_FILE:-deploy/docker-compose.production.yml}"
ENV_FILE="${ENV_FILE:-deploy/.env.production}"
evidence_root="${CONTAINER_SECURITY_EVIDENCE_DIR:-${ROLLBACK_STATE_DIR:-deploy/.release-state}/container-security}"
mode="candidate"
inventory_only=0
expected_architecture="${CONTAINER_SECURITY_EXPECTED_ARCHITECTURE:-}"
if [ -z "$expected_architecture" ] && [ -f "$ENV_FILE" ]; then
  while IFS= read -r env_line; do
    case "$env_line" in
      CONTAINER_SECURITY_EXPECTED_ARCHITECTURE=*)
        expected_architecture="${env_line#*=}"
        expected_architecture="${expected_architecture%$'\r'}"
        expected_architecture="${expected_architecture#\"}"
        expected_architecture="${expected_architecture%\"}"
        break
        ;;
    esac
  done < "$ENV_FILE"
fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode) [ "$#" -ge 2 ] || exit 2; mode="$2"; shift 2 ;;
    --evidence-root) [ "$#" -ge 2 ] || exit 2; evidence_root="$2"; shift 2 ;;
    --inventory-only) inventory_only=1; shift ;;
    --help) printf '%s\n' 'Usage: bash deploy/verify-container-security.sh [--mode candidate|running] [--evidence-root DIRECTORY] [--inventory-only]'; exit 0 ;;
    *) printf '%s\n' 'Unknown container security argument' >&2; exit 2 ;;
  esac
done
case "$mode" in candidate|running) ;; *) printf '%s\n' 'Invalid container security mode' >&2; exit 2 ;; esac
fail() { printf 'Container security gate failed: %s\n' "$1" >&2; exit 1; }
[[ "$expected_architecture" =~ ^[a-z0-9_]+$ ]] || fail 'CONTAINER_SECURITY_EXPECTED_ARCHITECTURE must be set explicitly (for example amd64 or arm64)'
compose() { docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" --profile tools --profile backup "$@"; }
if [ "$inventory_only" -eq 0 ]; then
  [ -d "$evidence_root" ] || fail 'evidence directory is missing; collect scans before release'
  [ ! -L "$evidence_root" ] || fail 'evidence directory must not be a symlink'
  evidence_root="$(cd "$evidence_root" && pwd -P)"
fi
gate_root="$(pwd -P)"
case "$evidence_root:$gate_root" in *','*|*$'\n'*) fail 'unsupported mount path' ;; esac
gate_state="$(mktemp -d "${TMPDIR:-/tmp}/subject-agent-container-gate.XXXXXX")" || fail 'cannot create private gate state'
chmod 700 "$gate_state"
trap 'rm -rf "$gate_state"' EXIT
parser_image="$(docker image inspect --format '{{.Id}}' "${CONTAINER_SECURITY_NODE_IMAGE:-node:24-alpine}")" \
  || fail 'cached Node parser image is missing'
[[ "$parser_image" =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'invalid parser image identity'
references="$(compose config --format json | docker run --rm --pull never -i \
  --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" --pids-limit 32 --memory 128m --cpus 1 --env NODE_OPTIONS= --env NODE_PATH= \
  --mount "type=bind,src=$gate_root/deploy/lib/resolve-compose-images.mjs,dst=/gate/resolve.mjs,readonly" \
  --entrypoint node "$parser_image" /gate/resolve.mjs)" || fail 'cannot resolve exact Compose services'

compose config --format json > "$gate_state/compose.json" || fail 'cannot render Compose configuration'
chmod 600 "$gate_state/compose.json"
docker run --rm --pull never \
  --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" --pids-limit 32 --memory 128m --cpus 1 --env NODE_OPTIONS= --env NODE_PATH= \
  --mount "type=bind,src=$gate_root/deploy/lib,dst=/gate/lib,readonly" \
  --mount "type=bind,src=$gate_root/deploy/container-security-policy.json,dst=/gate/policy.json,readonly" \
  --mount "type=bind,src=$gate_state/compose.json,dst=/gate/compose.json,readonly" \
  --entrypoint node "$parser_image" /gate/lib/verify-compose-security.mjs /gate/policy.json \
  < "$gate_state/compose.json" >/dev/null || fail 'Compose runtime hardening policy rejected'

inventory=""
runtime_image=""
while read -r service reference; do
  [[ "$service" =~ ^[a-z-]+$ ]] && [[ "$reference" =~ ^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$ ]] || fail 'invalid parsed service'
  if [ "$mode" = running ] && [[ ! " backup migrate ops " == *" $service "* ]]; then
    container="$(compose ps -q "$service")" || fail 'cannot read running service'
    [[ "$container" =~ ^[0-9a-f]{12,64}$ ]] || fail "$service running service is missing or ambiguous"
    image_id="$(docker inspect --format '{{.Image}}' "$container")" || fail 'cannot inspect running image'
  else
    if ! image_id="$(docker image inspect --format '{{.Id}}' "$reference" 2>/dev/null)"; then
      fail "$service candidate image is unavailable locally (Compose reference: $reference); build or pull that exact reference, then verify with: docker image inspect --format '{{.Id}}' '$reference'"
    fi
  fi
  [[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'invalid immutable image identity'
  platform="$(docker image inspect --format '{{.Os}} {{.Architecture}}' "$image_id")" || fail 'cannot read image platform'
  [[ "$platform" =~ ^linux\ [a-z0-9_]+$ ]] || fail 'unsupported image platform'
  [ "${platform#linux }" = "$expected_architecture" ] || fail "$service image platform is ${platform}, expected linux/${expected_architecture}"
  [ "$service" != backend ] || runtime_image="$image_id"
  inventory="${inventory}${service} ${image_id} ${platform}"$'\n'
done <<< "$references"
[ -n "$runtime_image" ] || fail 'backend image is unavailable'
if [ "$inventory_only" -eq 1 ]; then printf '%s' "$inventory"; exit 0; fi
printf '%s' "$inventory" > "$gate_state/inventory.txt"
chmod 600 "$gate_state/inventory.txt"
source_commit="${DEPLOY_SOURCE_COMMIT:-}"
git_commit="$(git rev-parse HEAD 2>/dev/null || true)"
if [ -z "$source_commit" ]; then source_commit="$git_commit"; fi
[[ "$source_commit" =~ ^[0-9a-f]{40}$ ]] || fail 'DEPLOY_SOURCE_COMMIT or current Git HEAD must identify the complete source commit'
[ -z "$git_commit" ] || [ "$git_commit" = "$source_commit" ] || fail 'DEPLOY_SOURCE_COMMIT does not match current source HEAD'
[ -f "$evidence_root/release-manifest.json" ] || fail 'release manifest is missing'
[ -f "$evidence_root/release-images.json" ] || fail 'digest-only release image manifest is missing'
[ ! -L "$evidence_root/release-manifest.json" ] || fail 'release manifest must not be a symlink'
[ ! -L "$evidence_root/release-images.json" ] || fail 'digest-only release image manifest must not be a symlink'
docker run --rm --pull never \
  --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" --pids-limit 64 --memory 512m --cpus 1 --env NODE_OPTIONS= --env NODE_PATH= \
  --mount "type=bind,src=$gate_root,dst=/source,readonly" \
  --mount "type=bind,src=$gate_state,dst=/gate/state,readonly" \
  --mount "type=bind,src=$evidence_root,dst=/evidence,readonly" \
  --entrypoint node "$parser_image" /source/deploy/lib/release-identity.mjs verify \
  --source-root /source --compose-root "$gate_root" --compose /gate/state/compose.json \
  --inventory /gate/state/inventory.txt --architecture "$expected_architecture" \
  --current-source-commit "$source_commit" --manifest /evidence/release-manifest.json \
  --release-compose /evidence/release-images.json >/dev/null \
  || fail 'release evidence does not match current source, build inputs or image IDs'

# No application startup, socket mount, network or environment secrets. This gate
# reads only scanner evidence and trusted validation code from the release tree.
# Match the invoking operator so private 0600 scanner files remain private.
printf '%s' "$inventory" | docker run --rm --pull never -i \
  --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" --pids-limit 32 --memory 768m --cpus 1 --env NODE_OPTIONS= --env NODE_PATH= \
  --mount "type=bind,src=$gate_root/deploy/lib,dst=/gate/deploy/lib,readonly" \
  --mount "type=bind,src=$gate_root/scripts/verify-deployment-security.mjs,dst=/gate/scripts/verify-deployment-security.mjs,readonly" \
  --mount "type=bind,src=$evidence_root,dst=/evidence,readonly" \
  --entrypoint node "$runtime_image" /gate/scripts/verify-deployment-security.mjs \
  || fail 'one or more image reports are missing, stale, mismatched or blocked'
