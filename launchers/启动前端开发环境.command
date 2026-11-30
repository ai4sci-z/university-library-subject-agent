#!/bin/zsh

SCRIPT_DIR="${0:A:h}"
PROJECT_ROOT="${SCRIPT_DIR:h}"
PROJECT_DIR="$PROJECT_ROOT/frontend"
cd "$PROJECT_DIR" || exit 1

if [ ! -d "$PROJECT_ROOT/node_modules/@trpc/client" ] && [ ! -d "$PROJECT_DIR/node_modules/@trpc/client" ]; then
  echo ""
  echo "前后端统一依赖尚未安装。请先双击“启动完整开发环境.command”。"
  echo ""
  read -k 1 "?按任意键关闭窗口..."
  exit 1
fi

echo ""
echo "学科智能体开发服务器正在运行："
echo "http://127.0.0.1:5173"
echo ""
echo "这个终端窗口需要保持打开。结束开发时按 Control + C。"
echo ""

npm run dev &
DEV_PID=$!

cleanup() {
  kill "$DEV_PID" 2>/dev/null
}
trap cleanup EXIT INT TERM

for _ in {1..50}; do
  if /usr/bin/curl -fsS --max-time 1 "http://127.0.0.1:5173" >/dev/null 2>&1; then
    open "http://127.0.0.1:5173"
    break
  fi
  sleep 0.1
done

wait "$DEV_PID"
