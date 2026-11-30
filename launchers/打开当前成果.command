#!/bin/zsh

SCRIPT_DIR="${0:A:h}"
PROJECT_ROOT="${SCRIPT_DIR:h}"
PROJECT_DIR="$PROJECT_ROOT/frontend"
RUNTIME_DIR="$PROJECT_ROOT/.runtime"
PORT="5173"
URL="http://127.0.0.1:${PORT}"

cd "$PROJECT_ROOT" || exit 1
mkdir -p "$RUNTIME_DIR"

if /usr/bin/curl -fsS --max-time 2 "${URL}/__health" >/dev/null 2>&1 || /usr/bin/curl -fsS --max-time 2 "$URL" >/dev/null 2>&1; then
  /usr/bin/open "$URL"
  exit 0
fi

BUILD_READY=0
if [ -d "$PROJECT_ROOT/node_modules/@trpc/client" ] || [ -d "$PROJECT_DIR/node_modules/@trpc/client" ]; then
  echo "正在构建最新前端成果..."
  cd "$PROJECT_DIR" || exit 1
  npm run build
  [ "$?" -eq 0 ] && BUILD_READY=1
fi

if [ "$BUILD_READY" -ne 1 ] && [ -d "$PROJECT_DIR/node_modules/esbuild" ]; then
  echo "正在生成不依赖下载的最新前端成果..."
  cd "$PROJECT_DIR" || exit 1
  node scripts/build-offline-preview.mjs
  if [ "$?" -eq 0 ]; then
    node scripts/build-single-file.mjs
    [ "$?" -eq 0 ] && BUILD_READY=1
  fi
fi

cd "$PROJECT_ROOT" || exit 1
if [ "$BUILD_READY" -ne 1 ] && [ ! -f "$PROJECT_DIR/dist/index.html" ]; then
  echo "本机缺少构建依赖，正在打开免服务单文件成果。"
  /usr/bin/open "$PROJECT_ROOT/preview/学科智能体-直接打开.html"
  echo ""
  read -k 1 "?按任意键关闭窗口..."
  exit 0
fi

if [ -f "$RUNTIME_DIR/frontend.pid" ]; then
  kill "$(cat "$RUNTIME_DIR/frontend.pid")" >/dev/null 2>&1
fi

echo "正在后台打开当前成果：$URL"
nohup env SUBJECT_AGENT_PORT="$PORT" node "$PROJECT_DIR/scripts/serve-dist.mjs" >"$RUNTIME_DIR/frontend-fallback.log" 2>&1 &
echo $! >"$RUNTIME_DIR/frontend.pid"

for _ in {1..50}; do
  /usr/bin/curl -fsS --max-time 1 "${URL}/__health" >/dev/null 2>&1 && break
  sleep 0.1
done

if /usr/bin/curl -fsS --max-time 2 "${URL}/__health" >/dev/null 2>&1; then
  echo "✓ 网页已在后台运行，关闭此窗口不会关闭网站。"
  /usr/bin/open "$URL"
else
  echo "本地网页服务未能启动，正在打开免服务单文件版本。"
  /usr/bin/open "$PROJECT_ROOT/preview/学科智能体-直接打开.html"
fi

echo ""
read -k 1 "?按任意键关闭窗口..."
