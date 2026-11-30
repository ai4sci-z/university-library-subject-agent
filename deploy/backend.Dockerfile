ARG SUBJECT_AGENT_NODE_IMAGE=node@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1
FROM ${SUBJECT_AGENT_NODE_IMAGE} AS builder

WORKDIR /app
ARG SUBJECT_AGENT_NPM_VERSION=12.2.0
ARG SUBJECT_AGENT_APK_MIRROR=""
RUN if [ -n "$SUBJECT_AGENT_APK_MIRROR" ]; then \
    sed -i "s#https://dl-cdn.alpinelinux.org/alpine#${SUBJECT_AGENT_APK_MIRROR%/}#g" /etc/apk/repositories; \
  fi && apk upgrade --no-cache libcrypto3 libssl3
RUN npm install --global --ignore-scripts --no-audit --no-fund "npm@${SUBJECT_AGENT_NPM_VERSION}"
COPY package.json package-lock.json .npmrc ./
COPY frontend/package.json frontend/
COPY backend/package.json backend/
ARG SUBJECT_AGENT_NPM_REGISTRY=https://registry.npmjs.org
RUN npm_config_registry="$SUBJECT_AGENT_NPM_REGISTRY" \
  npm ci --workspace=library-subject-agent-api --no-audit --no-fund
COPY backend/ backend/
RUN npm run build --workspace=library-subject-agent-api \
  && node backend/scripts/build-tools-runtime.mjs \
  && test -s backend/dist/tools/migrate.js \
  && test -s backend/dist/tools/seed.js \
  && test -s backend/dist/tools/journal-import.js \
  && test -s backend/dist/tools/build-graph.js \
  && test -s backend/dist/graph-update-worker.js \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

FROM ${SUBJECT_AGENT_NODE_IMAGE} AS runtime

ENV NODE_ENV=production
WORKDIR /app
ARG SUBJECT_AGENT_NPM_VERSION=12.2.0
COPY package.json package-lock.json .npmrc ./
COPY frontend/package.json frontend/
COPY backend/package.json backend/
ARG SUBJECT_AGENT_NPM_REGISTRY=https://registry.npmjs.org
ARG SUBJECT_AGENT_APK_MIRROR=""
RUN if [ -n "$SUBJECT_AGENT_APK_MIRROR" ]; then \
    sed -i "s#https://dl-cdn.alpinelinux.org/alpine#${SUBJECT_AGENT_APK_MIRROR%/}#g" /etc/apk/repositories; \
  fi \
  && apk upgrade --no-cache libcrypto3 libssl3 \
  && npm install --global --ignore-scripts --no-audit --no-fund "npm@${SUBJECT_AGENT_NPM_VERSION}" \
  && npm_config_registry="$SUBJECT_AGENT_NPM_REGISTRY" \
  npm ci --workspace=library-subject-agent-api --omit=dev --no-audit --no-fund \
  && npm cache clean --force \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=builder /app/backend/dist ./backend/dist
# 迁移与种子在生产镜像内自足：完整迁移账本（含 meta/）、配置与源码目录
COPY --from=builder /app/backend/drizzle ./backend/drizzle
COPY --from=builder /app/backend/drizzle.config.ts ./backend/
COPY --from=builder /app/backend/src ./backend/src
COPY --from=builder /app/backend/samples ./backend/samples

# named volume 首次挂载会继承镜像内挂载点的属主。预先交给非 root 的 node 用户，
# 避免全新服务器第一次上传时因 /data 默认为 root:root 而失败。
RUN apk add --no-cache python3 \
  && mkdir -p /data/research-objects \
  && chown node:node /data/research-objects

USER node
EXPOSE 8787
CMD ["node", "backend/dist/boot.js"]

# 迁移和日常运维使用生产依赖及已打包入口，不把 drizzle-kit、tsx、TypeScript
# 或 esbuild 带进最终工具镜像。Compose 会为 migrate/ops 覆盖 command；该
# target 保留与 runtime 相同的非 root 用户和只读文件布局。
FROM runtime AS tools-runtime

USER node
COPY qa/fixtures/0915-model-acceptance ./backend/qa/fixtures/0915-model-acceptance
RUN test -s /app/backend/dist/tools/migrate.js \
  && test -s /app/backend/dist/tools/seed.js \
  && test -s /app/backend/dist/tools/journal-import.js \
  && test -s /app/backend/dist/tools/build-graph.js \
  && test -s /app/backend/qa/fixtures/0915-model-acceptance/questions.json

CMD ["node", "--version"]

# Word Artifact 的重新打开与渲染门禁需要真实办公套件，但 API、摄取和摘要 worker
# 不应为此共同背负数百 MB 依赖。只有 word-worker 使用这个独立 target/image。
FROM runtime AS word-runtime

USER root
ARG SUBJECT_AGENT_APK_MIRROR=""
RUN if [ -n "$SUBJECT_AGENT_APK_MIRROR" ]; then \
    sed -i "s#https://dl-cdn.alpinelinux.org/alpine#${SUBJECT_AGENT_APK_MIRROR%/}#g" /etc/apk/repositories; \
  fi && apk add --no-cache \
  libreoffice-writer \
  libreoffice-lang-zh_cn \
  poppler-utils \
  fontconfig \
  font-noto-cjk \
  font-liberation \
  font-dejavu

USER node
CMD ["node", "backend/dist/word-worker.js"]

# 图片原始字节只能进入这个无数据库、无模型密钥的隔离清洗镜像。API 通过
# Compose 私网和双向 HMAC 调用；清洗后只返回去元数据、方向归一的静态 PNG。
FROM runtime AS image-runtime

USER root
ARG SUBJECT_AGENT_APK_MIRROR=""
RUN if [ -n "$SUBJECT_AGENT_APK_MIRROR" ]; then \
    sed -i "s#https://dl-cdn.alpinelinux.org/alpine#${SUBJECT_AGENT_APK_MIRROR%/}#g" /etc/apk/repositories; \
  fi && apk add --no-cache vips-tools

USER node
EXPOSE 8790
CMD ["node", "backend/dist/image-sanitizer-service.js"]
