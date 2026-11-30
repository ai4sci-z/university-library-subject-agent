#!/bin/zsh

SCRIPT_DIR="${0:A:h}"
PROJECT_DIR="${SCRIPT_DIR:h}"
BACKEND_DIR="$PROJECT_DIR/backend"
RUNTIME_DIR="$PROJECT_DIR/.runtime"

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

stop_graph_update_worker || exit 1
stop_research_index_worker || exit 1
for PID_FILE in "$RUNTIME_DIR/backend.pid" "$RUNTIME_DIR/frontend.pid"; do
  if [ -f "$PID_FILE" ]; then
    SERVICE_PID="$(cat "$PID_FILE")"
    kill "$SERVICE_PID" >/dev/null 2>&1
    rm -f "$PID_FILE"
  fi
done

docker compose -f "$BACKEND_DIR/docker-compose.yml" stop mysql >/dev/null 2>&1

echo ""
echo "图谱更新和向量索引 worker、前端、后端和 MySQL 开发服务已停止。数据库数据仍保存在 Docker 数据卷中。"
echo ""
read -k 1 "?按任意键关闭窗口..."
