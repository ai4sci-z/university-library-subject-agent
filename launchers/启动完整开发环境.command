#!/bin/zsh

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
BACKEND_DIR="$PROJECT_DIR/backend"
RUNTIME_DIR="$PROJECT_DIR/.runtime"
FRONTEND_URL="http://127.0.0.1:5173"
BACKEND_HEALTH="http://127.0.0.1:8787/health/database"

cd "$PROJECT_DIR" || exit 1
mkdir -p "$RUNTIME_DIR"

stop_graph_update_worker() {
  local worker_pid worker_command
  [ -f "$RUNTIME_DIR/graph-update-worker.pid" ] || return 0
  worker_pid="$(cat "$RUNTIME_DIR/graph-update-worker.pid")"
  case "$worker_pid" in
    ''|*[!0-9]*|0|1) echo "图谱 worker PID 无效，已拒绝停止或重复启动。"; return 1 ;;
  esac
  if kill -0 "$worker_pid" 2>/dev/null; then
    worker_command="$(ps -p "$worker_pid" -o command=)" || return 1
    case "$worker_command" in
      *"$BACKEND_DIR/src/lib/graph-update-worker.ts"*|*"$BACKEND_DIR/dist/graph-update-worker.js"*) ;;
      *) echo "图谱 worker PID 已被其他进程使用，已拒绝误停；请检查 $RUNTIME_DIR/graph-update-worker.pid"; return 1 ;;
    esac
    kill -TERM "$worker_pid" 2>/dev/null || return 1
    for _ in {1..100}; do
      kill -0 "$worker_pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$worker_pid" 2>/dev/null; then
      echo "图谱 worker 尚在完成当前任务，请稍后重试；本次不会重复启动或停止数据库。"
      return 1
    fi
  fi
  rm -f "$RUNTIME_DIR/graph-update-worker.pid" "$RUNTIME_DIR/graph-update-worker-heartbeat.json"
}

start_graph_update_worker() {
  (
    cd "$BACKEND_DIR" || exit 1
    exec nohup env GRAPH_UPDATE_HEARTBEAT_FILE="$RUNTIME_DIR/graph-update-worker-heartbeat.json" \
      node --import tsx "$BACKEND_DIR/src/lib/graph-update-worker.ts"
  ) >"$RUNTIME_DIR/graph-update-worker.log" 2>&1 &
  echo $! >"$RUNTIME_DIR/graph-update-worker.pid"
}

graph_update_worker_ready() {
  [ -f "$RUNTIME_DIR/graph-update-worker.pid" ] || return 1
  kill -0 "$(cat "$RUNTIME_DIR/graph-update-worker.pid")" 2>/dev/null || return 1
  node -e '
    const fs = require("node:fs");
    try {
      const heartbeat = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const timestamp = Date.parse(heartbeat.updatedAt);
      const poll = Number(process.env.GRAPH_UPDATE_POLL_MS || 1000);
      const ttl = Math.max(30000, (Number.isFinite(poll) ? Math.max(250, Math.min(60000, poll)) : 1000) + 15000);
      if (!["idle", "working"].includes(heartbeat.status) || !Number.isFinite(timestamp)
        || timestamp > Date.now() || Date.now() - timestamp > ttl) process.exit(1);
    } catch { process.exit(1); }
  ' "$RUNTIME_DIR/graph-update-worker-heartbeat.json"
}

stop_research_index_worker() {
  local worker_pid worker_command
  [ -f "$RUNTIME_DIR/research-index-worker.pid" ] || return 0
  worker_pid="$(cat "$RUNTIME_DIR/research-index-worker.pid")"
  case "$worker_pid" in
    ''|*[!0-9]*|0|1) echo "向量索引 worker PID 无效，已拒绝停止或重复启动。"; return 1 ;;
  esac
  if kill -0 "$worker_pid" 2>/dev/null; then
    worker_command="$(ps -p "$worker_pid" -o command=)" || return 1
    case "$worker_command" in
      *"$BACKEND_DIR/src/lib/research-index-worker.ts"*|*"$BACKEND_DIR/dist/index-worker.js"*) ;;
      *) echo "向量索引 worker PID 已被其他进程使用，已拒绝误停；请检查 $RUNTIME_DIR/research-index-worker.pid"; return 1 ;;
    esac
    kill -TERM "$worker_pid" 2>/dev/null || return 1
    for _ in {1..100}; do
      kill -0 "$worker_pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$worker_pid" 2>/dev/null; then
      echo "向量索引 worker 尚在完成当前任务，请稍后重试；本次不会重复启动或停止数据库。"
      return 1
    fi
  fi
  rm -f "$RUNTIME_DIR/research-index-worker.pid" "$RUNTIME_DIR/research-index-heartbeat.json"
}

start_research_index_worker() {
  (
    cd "$BACKEND_DIR" || exit 1
    exec nohup env RESEARCH_INDEX_HEARTBEAT_FILE="$RUNTIME_DIR/research-index-heartbeat.json" \
      node --import tsx "$BACKEND_DIR/src/lib/research-index-worker.ts"
  ) >"$RUNTIME_DIR/research-index-worker.log" 2>&1 &
  echo $! >"$RUNTIME_DIR/research-index-worker.pid"
}

research_index_worker_ready() {
  local worker_pid worker_command
  [ -f "$RUNTIME_DIR/research-index-worker.pid" ] || return 1
  worker_pid="$(cat "$RUNTIME_DIR/research-index-worker.pid")"
  case "$worker_pid" in ''|*[!0-9]*|0|1) return 1 ;; esac
  kill -0 "$worker_pid" 2>/dev/null || return 1
  worker_command="$(ps -p "$worker_pid" -o command=)" || return 1
  case "$worker_command" in
    *"$BACKEND_DIR/src/lib/research-index-worker.ts"*|*"$BACKEND_DIR/dist/index-worker.js"*) ;;
    *) return 1 ;;
  esac
  node --env-file-if-exists="$BACKEND_DIR/.env" -e '
    const fs = require("node:fs");
    try {
      const heartbeat = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const timestamp = Date.parse(heartbeat.updatedAt);
      const poll = Number(process.env.RESEARCH_INDEX_POLL_MS ?? 1000);
      const ttl = Math.max(30000, (Number.isFinite(poll) ? Math.max(250, Math.min(60000, poll)) : 1000) + 15000);
      if (heartbeat.schemaVersion !== 1 || !["idle", "working"].includes(heartbeat.status) || !Number.isFinite(timestamp)
        || timestamp > Date.now() || Date.now() - timestamp > ttl) process.exit(1);
    } catch { process.exit(1); }
  ' "$RUNTIME_DIR/research-index-heartbeat.json"
}

start_fallback() {
  echo ""
  echo "完整数据库环境暂未启动，正在自动切换到可查看的前端成果..."
  BUILD_READY=0
  if [ -d "$PROJECT_DIR/frontend/node_modules/esbuild" ]; then
    (
      cd "$PROJECT_DIR/frontend" || exit
      node scripts/build-offline-preview.mjs
      node scripts/build-single-file.mjs
    )
    [ "$?" -eq 0 ] && BUILD_READY=1
  fi
  if [ "$BUILD_READY" -ne 1 ] && [ ! -f "$PROJECT_DIR/frontend/dist/index.html" ]; then
    echo "本机缺少构建依赖，正在打开免服务单文件成果。"
    /usr/bin/open "$PROJECT_DIR/preview/学科智能体-直接打开.html"
    echo ""
    read -k 1 "?按任意键关闭窗口..."
    exit 0
  fi
  if [ -f "$RUNTIME_DIR/frontend.pid" ]; then
    kill "$(cat "$RUNTIME_DIR/frontend.pid")" >/dev/null 2>&1
  fi
  nohup env SUBJECT_AGENT_PORT=5173 node "$PROJECT_DIR/frontend/scripts/serve-dist.mjs" >"$RUNTIME_DIR/frontend-fallback.log" 2>&1 &
  echo $! >"$RUNTIME_DIR/frontend.pid"
  for _ in {1..50}; do
    /usr/bin/curl -fsS --max-time 1 "$FRONTEND_URL/__health" >/dev/null 2>&1 && break
    sleep 0.1
  done
  if /usr/bin/curl -fsS --max-time 2 "$FRONTEND_URL/__health" >/dev/null 2>&1; then
    echo "✓ 当前成果已打开：$FRONTEND_URL"
    echo "  这个备用网页在后台运行，关闭终端后仍可访问。"
    /usr/bin/open "$FRONTEND_URL"
  else
    echo "备用网页也未能启动，请查看：$RUNTIME_DIR/frontend-fallback.log"
    /usr/bin/open "$PROJECT_DIR/preview/学科智能体-直接打开.html"
  fi
  echo ""
  read -k 1 "?按任意键关闭窗口..."
  exit 0
}

echo ""
echo "正在启动高校图书馆学科智能体平台完整开发环境..."
echo ""

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "未找到 Node.js/npm，请先安装 Node.js LTS。"
  read -k 1 "?按任意键关闭..."
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "未找到 Docker，数据库环境本次无法启动。"
  start_fallback
fi

if ! docker info >/dev/null 2>&1; then
  echo "正在打开 Docker Desktop..."
  open -a Docker
  for _ in {1..90}; do
    docker info >/dev/null 2>&1 && break
    sleep 2
  done
fi

if ! docker info >/dev/null 2>&1; then
  echo "Docker Desktop 未能就绪。"
  start_fallback
fi

if [ ! -d "$PROJECT_DIR/node_modules/@trpc" ] || [ ! -d "$PROJECT_DIR/node_modules/hono" ]; then
  echo "首次运行：正在安装前端和后端依赖..."
  npm install --fetch-retries=1 --fetch-timeout=20000 --no-audit --no-fund
  if [ "$?" -ne 0 ]; then
    echo "依赖安装失败。"
    start_fallback
  fi
fi

echo "正在启动 MySQL 8.0..."
docker compose -f "$BACKEND_DIR/docker-compose.yml" up -d mysql
for _ in {1..60}; do
  MYSQL_STATUS="$(docker inspect --format='{{.State.Health.Status}}' subject-agent-mysql 2>/dev/null)"
  [ "$MYSQL_STATUS" = "healthy" ] && break
  sleep 2
done

if [ "$MYSQL_STATUS" != "healthy" ]; then
  echo "MySQL 未能就绪，请稍后查看 Docker Desktop 中 subject-agent-mysql 的日志。"
  start_fallback
fi

stop_graph_update_worker || exit 1
stop_research_index_worker || exit 1
echo "正在执行受版本控制的数据库迁移..."
npm run db:migrate
if [ "$?" -ne 0 ]; then
  echo "数据库迁移失败，未启动图谱和向量索引 worker；请核对迁移账本，勿用 db:push 绕过。"
  start_fallback
fi

echo "正在写入可重复初始化数据..."
npm run db:seed
if [ "$?" -ne 0 ]; then
  echo "数据库初始化失败。"
  start_fallback
fi

for PID_FILE in "$RUNTIME_DIR/backend.pid" "$RUNTIME_DIR/frontend.pid"; do
  if [ -f "$PID_FILE" ]; then
    OLD_PID="$(cat "$PID_FILE")"
    kill "$OLD_PID" >/dev/null 2>&1
  fi
done

echo "正在后台启动后端、前端、图谱更新与向量索引 worker..."
nohup npm run dev:backend >"$RUNTIME_DIR/backend.log" 2>&1 &
echo $! >"$RUNTIME_DIR/backend.pid"
nohup npm run dev:frontend >"$RUNTIME_DIR/frontend.log" 2>&1 &
echo $! >"$RUNTIME_DIR/frontend.pid"
start_graph_update_worker
start_research_index_worker

for _ in {1..80}; do
  FRONTEND_READY=0
  BACKEND_READY=0
  GRAPH_UPDATE_READY=0
  RESEARCH_INDEX_READY=0
  /usr/bin/curl -fsS --max-time 1 "$FRONTEND_URL" >/dev/null 2>&1 && FRONTEND_READY=1
  /usr/bin/curl -fsS --max-time 1 "$BACKEND_HEALTH" >/dev/null 2>&1 && BACKEND_READY=1
  graph_update_worker_ready && GRAPH_UPDATE_READY=1
  research_index_worker_ready && RESEARCH_INDEX_READY=1
  [ "$FRONTEND_READY" -eq 1 ] && [ "$BACKEND_READY" -eq 1 ] && [ "$GRAPH_UPDATE_READY" -eq 1 ] && [ "$RESEARCH_INDEX_READY" -eq 1 ] && break
  sleep 0.5
done

if [ "$FRONTEND_READY" -eq 1 ] && [ "$BACKEND_READY" -eq 1 ] && [ "$GRAPH_UPDATE_READY" -eq 1 ] && [ "$RESEARCH_INDEX_READY" -eq 1 ]; then
  echo "正在执行登录、查询、新增、读取、删除自动联调测试..."
  npm run smoke >"$RUNTIME_DIR/smoke.log" 2>&1
  SMOKE_STATUS=$?
  echo ""
  if [ "$SMOKE_STATUS" -eq 0 ]; then
    echo "✓ 数据库与前后端自动联调通过"
  else
    echo "✗ 自动联调未通过，请查看 $RUNTIME_DIR/smoke.log"
  fi
  echo "完整环境已启动："
  echo "网站：$FRONTEND_URL"
  echo "后端：http://127.0.0.1:8787"
  echo "数据库：MySQL 8.0 / subject_agent"
  echo "图谱更新：worker 已就绪，支持手动任务和定时调度"
  echo "向量索引：worker 已就绪；配置嵌入服务后可处理构建与重试任务"
  echo ""
  echo "服务已在后台运行，关闭这个窗口不会关闭网站。"
  echo "结束开发时双击“停止完整开发环境.command”。"
  /usr/bin/open "$FRONTEND_URL"
else
  echo ""
  echo "服务未完全就绪，请查看："
  echo "$RUNTIME_DIR/frontend.log"
  echo "$RUNTIME_DIR/backend.log"
  echo "$RUNTIME_DIR/graph-update-worker.log"
  echo "$RUNTIME_DIR/research-index-worker.log"
  if [ "$FRONTEND_READY" -eq 1 ]; then
    echo "前端已经可访问，正在打开。"
    /usr/bin/open "$FRONTEND_URL"
  else
    start_fallback
  fi
fi

echo ""
read -k 1 "?按任意键关闭窗口..."
