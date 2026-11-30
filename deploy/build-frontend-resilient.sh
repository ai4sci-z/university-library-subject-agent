#!/usr/bin/env bash
# 前端生产镜像构建器：优先走标准多阶段 Dockerfile；Docker Hub 元数据暂时不可用时，
# 只复用与当前 Dockerfile 摘要一致的本地 nginx 基底，保留最终镜像的独立发布门。

set -euo pipefail

cd "$(dirname "$0")/.."
COMPOSE_FILE="deploy/docker-compose.production.yml"
ENV_FILE="${ENV_FILE:-deploy/.env.production}"
TARGET_IMAGE="${FRONTEND_IMAGE:-deploy-frontend:latest}"
FALLBACK_IMAGE="${FRONTEND_FALLBACK_IMAGE:-}"
PINNED_RUNTIME="$(sed -n 's/^ARG SUBJECT_AGENT_NGINX_IMAGE=//p' deploy/frontend.Dockerfile)"
RUNTIME_IMAGE="${SUBJECT_AGENT_NGINX_IMAGE:-$PINNED_RUNTIME}"
if ! [[ "$PINNED_RUNTIME" =~ ^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$ ]] \
  || ! [[ "$RUNTIME_IMAGE" =~ ^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$ ]] \
  || [ "${RUNTIME_IMAGE##*@}" != "${PINNED_RUNTIME##*@}" ]; then
  printf 'Nginx构建来源必须携带与当前Dockerfile相同的固定摘要；变更版本须先更新并验证Dockerfile。\n' >&2
  exit 1
fi
BUILDER_IMAGE="deploy-frontend-builder:resilient-current"
CONTAINER_PREFIX="subject-agent-frontend-build-$$"
BUILDER_CONTAINER="${CONTAINER_PREFIX}-builder"
ASSEMBLY_CONTAINER="${CONTAINER_PREFIX}-assembly"
TEMP_DIR=""

compose() { docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }

cleanup() {
  docker rm -f "$BUILDER_CONTAINER" "$ASSEMBLY_CONTAINER" >/dev/null 2>&1 || true
  if [ -n "$TEMP_DIR" ] && [[ "$TEMP_DIR" == */subject-agent-frontend.* ]] && [ -d "$TEMP_DIR" ]; then
    find "$TEMP_DIR" -mindepth 1 -delete
    rmdir "$TEMP_DIR"
  fi
}
trap cleanup EXIT

validate_image() {
  docker run --rm --pull=never --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --entrypoint sh "$TARGET_IMAGE" -ec '
    test -s /usr/share/nginx/html/index.html
    test "$(find /usr/share/nginx/html/assets -maxdepth 1 -type f | wc -l | tr -d " ")" -ge 2
    ! grep -R -E "https?://(127\\.0\\.0\\.1|localhost):8787/trpc" /usr/share/nginx/html/assets
  '
}

resolve_runtime_image() {
  local candidate="$1" identity image_id digest found=false
  identity="$(docker image inspect --format '{{.Id}}{{range .RepoDigests}}{{println}}{{.}}{{end}}' "$candidate" 2>/dev/null)" || return 1
  image_id="${identity%%$'\n'*}"
  [[ "$image_id" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
  while IFS= read -r digest; do
    if [ "${digest##*@}" = "${PINNED_RUNTIME##*@}" ]; then found=true; fi
  done <<< "$identity"
  [ "$found" = true ] || return 1
  docker run --rm --pull=never --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --entrypoint sh "$image_id" -ec '
    test -d /usr/share/nginx/html
    test -d /etc/nginx/conf.d
    command -v nginx >/dev/null
    test -x /docker-entrypoint.sh
  ' >/dev/null 2>&1 || return 1
  printf '%s\n' "$image_id"
}

select_fallback_image() {
  # 用仓库摘要核对内容，再固定本地ID；不执行旧应用镜像或浮动nginx标签。
  local candidate resolved
  for candidate in \
    "$FALLBACK_IMAGE" \
    "$RUNTIME_IMAGE" \
    "$PINNED_RUNTIME" \
    "mirror.gcr.io/library/nginx@${PINNED_RUNTIME##*@}"; do
    [ -n "$candidate" ] || continue
    if resolved="$(resolve_runtime_image "$candidate")"; then
      FALLBACK_IMAGE="$resolved"
      return 0
    fi
  done
  return 1
}

if compose build --build-arg "SUBJECT_AGENT_NGINX_IMAGE=$RUNTIME_IMAGE" frontend; then
  validate_image
  printf '标准 Dockerfile 构建成功，前端镜像已校验。\n'
  exit 0
fi

printf '标准前端构建失败，尝试本机镜像离线回退。\n' >&2
if ! select_fallback_image; then
  printf '离线回退不可用：本机缺少当前固定摘要的Nginx基底；请从官方仓库或同摘要缓存准备该镜像。\n' >&2
  exit 1
fi
printf '离线回退运行层：%s\n' "$FALLBACK_IMAGE"

# target=builder 不解析后续 nginx stage；只要 Node 基础层仍在本机即可继续生成当前源码的 dist。
docker build --pull=false -f deploy/frontend.Dockerfile --target builder \
  --build-arg "SUBJECT_AGENT_NGINX_IMAGE=$RUNTIME_IMAGE" \
  --build-arg "SUBJECT_AGENT_NPM_REGISTRY=${SUBJECT_AGENT_NPM_REGISTRY:-https://registry.npmjs.org}" \
  -t "$BUILDER_IMAGE" .

TEMP_PARENT="${TMPDIR:-/tmp}"
TEMP_DIR="$(mktemp -d "${TEMP_PARENT%/}/subject-agent-frontend.XXXXXX")"
docker create --name "$BUILDER_CONTAINER" "$BUILDER_IMAGE" >/dev/null
docker cp "$BUILDER_CONTAINER:/app/frontend/dist" "$TEMP_DIR/dist"
docker rm "$BUILDER_CONTAINER" >/dev/null

# 组装容器是隔离副本；先精准清空静态目录，避免旧哈希资产随镜像累积。
docker create --name "$ASSEMBLY_CONTAINER" --network none --cap-drop ALL \
  --security-opt no-new-privileges --entrypoint sh "$FALLBACK_IMAGE" \
  -c 'find /usr/share/nginx/html -mindepth 1 -delete' >/dev/null
docker start -a "$ASSEMBLY_CONTAINER" >/dev/null
docker cp "$TEMP_DIR/dist/." "$ASSEMBLY_CONTAINER:/usr/share/nginx/html/"
docker cp deploy/nginx.conf "$ASSEMBLY_CONTAINER:/etc/nginx/conf.d/default.conf"
docker commit \
  --change 'ENTRYPOINT ["/docker-entrypoint.sh"]' \
  --change 'CMD ["nginx","-g","daemon off;"]' \
  "$ASSEMBLY_CONTAINER" "$TARGET_IMAGE" >/dev/null

validate_image
printf '离线回退构建成功：已注入当前 dist 和 nginx 配置，旧哈希资产已清除。\n'
