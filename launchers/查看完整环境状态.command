#!/bin/zsh

SCRIPT_DIR="${0:A:h}"
PROJECT_DIR="${SCRIPT_DIR:h}"
BACKEND_DIR="$PROJECT_DIR/backend"
RUNTIME_DIR="$PROJECT_DIR/.runtime"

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

echo ""
if /usr/bin/curl -fsS --max-time 2 "http://127.0.0.1:5173" >/dev/null 2>&1; then
  echo "✓ 前端已运行：http://127.0.0.1:5173"
else
  echo "✗ 前端未运行"
fi

if /usr/bin/curl -fsS --max-time 2 "http://127.0.0.1:8787/health" >/dev/null 2>&1; then
  echo "✓ 后端已运行：http://127.0.0.1:8787"
else
  echo "✗ 后端未运行"
fi

if /usr/bin/curl -fsS --max-time 2 "http://127.0.0.1:8787/health/database" >/dev/null 2>&1; then
  echo "✓ MySQL 数据库已连接"
else
  echo "✗ MySQL 数据库未连接"
fi

echo ""
echo "运行日志目录：$RUNTIME_DIR"
if research_index_worker_ready; then
  echo "向量索引 worker 已运行且心跳正常"
else
  echo "向量索引 worker 未就绪，请检查 $RUNTIME_DIR/research-index-worker.log"
fi
echo ""
read -k 1 "?按任意键关闭窗口..."
