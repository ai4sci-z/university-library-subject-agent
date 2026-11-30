#!/usr/bin/env bash
# Collect each exact candidate once, then validate all deployment roles.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "${1:-}" = --help ]; then
  printf '%s\n' 'Usage: bash deploy/collect-container-security.sh TRIVY_EXECUTABLE NEW_PRIVATE_EVIDENCE_DIRECTORY'
  exit 0
fi
[ "$#" -eq 2 ] || { printf '%s\n' 'Expected scanner executable and a new private evidence directory' >&2; exit 2; }
scanner="$1"
output="$2"
source_commit="${DEPLOY_SOURCE_COMMIT:-}"
command -v node >/dev/null 2>&1 || { printf '%s\n' 'The collection host needs Node.js 24 or later' >&2; exit 1; }
node -e 'if(Number(process.versions.node.split(".")[0])<24)process.exit(1)'
[ -x "$scanner" ] || { printf '%s\n' 'Scanner executable is unavailable' >&2; exit 1; }
[ ! -e "$output" ] || { printf '%s\n' 'Choose a new evidence directory to preserve previous scans' >&2; exit 1; }
umask 077
root="$(pwd -P)"
output_parent="$(cd "$(dirname "$output")" && pwd -P)"
output="$output_parent/$(basename "$output")"
case "$output" in
  "$root/.runtime/"*|"$root/deploy/.release-state/"*) ;;
  "$root"/*) printf '%s\n' 'Evidence inside the source tree must be under .runtime or deploy/.release-state' >&2; exit 1 ;;
esac
git_commit="$(git rev-parse HEAD 2>/dev/null || true)"
if [ -z "$source_commit" ]; then source_commit="$git_commit"; fi
[[ "$source_commit" =~ ^[0-9a-f]{40}$ ]] || { printf '%s\n' 'DEPLOY_SOURCE_COMMIT or the current Git HEAD must be a full commit' >&2; exit 1; }
[ -z "$git_commit" ] || [ "$git_commit" = "$source_commit" ] \
  || { printf '%s\n' 'DEPLOY_SOURCE_COMMIT does not match the current Git HEAD' >&2; exit 1; }
inventory="$(bash deploy/verify-container-security.sh --mode candidate --inventory-only)"
inventory_architecture="$(printf '%s' "$inventory" | awk '{print $4}' | sort -u)"
[[ "$inventory_architecture" =~ ^[a-z0-9_]+$ ]] \
  || { printf '%s\n' 'Candidate inventory must contain exactly one valid architecture' >&2; exit 1; }
mkdir -p "$output"
chmod 700 "$output"
printf '%s\n' "$inventory" > "$output/deployment-images.txt"
seen=" "
while read -r service image_id image_os image_arch; do
  [[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
  if [[ "$seen" == *" $image_id "* ]]; then continue; fi
  node scripts/collect-container-security.mjs scan --image "$image_id" --name "$service" --trivy "$scanner" --output "$output"
  seen="$seen$image_id "
done <<< "$inventory"
compose_config="$(mktemp "${TMPDIR:-/tmp}/subject-agent-compose-config.XXXXXX")"
trap 'rm -f "$compose_config"' EXIT
docker compose -f "${COMPOSE_FILE:-deploy/docker-compose.production.yml}" \
  --env-file "${ENV_FILE:-deploy/.env.production}" --profile tools --profile backup \
  config --format json > "$compose_config"
chmod 600 "$compose_config"
node deploy/lib/release-identity.mjs create \
  --source-root "$root" --compose-root "$root" --compose "$compose_config" \
  --inventory "$output/deployment-images.txt" --architecture "$inventory_architecture" \
  --source-commit "$source_commit" --output "$output/release-manifest.json" >/dev/null
node deploy/lib/release-identity.mjs freeze-compose \
  --compose "$compose_config" --inventory "$output/deployment-images.txt" \
  --output "$output/release-images.json"
DEPLOY_SOURCE_COMMIT="$source_commit" bash deploy/verify-container-security.sh --mode candidate --evidence-root "$output"
