ARG SUBJECT_AGENT_NGINX_IMAGE=nginx:1.30.5-alpine3.24@sha256:bf3201ab56f23e5954646379c775d511fc466e9f11376d9725361064ad07ed35
ARG SUBJECT_AGENT_NODE_IMAGE=node@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1
FROM ${SUBJECT_AGENT_NODE_IMAGE} AS builder

WORKDIR /app
ARG SUBJECT_AGENT_NPM_VERSION=12.2.0
RUN npm install --global --ignore-scripts --no-audit --no-fund "npm@${SUBJECT_AGENT_NPM_VERSION}"
COPY package.json package-lock.json .npmrc ./
COPY frontend/package.json frontend/
COPY backend/package.json backend/
ARG SUBJECT_AGENT_NPM_REGISTRY=https://registry.npmjs.org
RUN npm_config_registry="$SUBJECT_AGENT_NPM_REGISTRY" npm ci --no-audit --no-fund
COPY frontend/ frontend/
COPY backend/ backend/
ARG VITE_API_URL=/trpc
ENV VITE_API_URL=${VITE_API_URL}
ENV PATH="/app/frontend/node_modules/.bin:/app/node_modules/.bin:${PATH}"
WORKDIR /app/frontend
RUN tsc -b && vite build \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

FROM ${SUBJECT_AGENT_NGINX_IMAGE}

# Keep the pinned Nginx base reproducible while taking the Alpine security
# fixes for packages already present in the image. The final image must still
# be rescanned; a successful package upgrade is not a release decision.
ARG SUBJECT_AGENT_APK_MIRROR=""
RUN if [ -n "$SUBJECT_AGENT_APK_MIRROR" ]; then \
    sed -i "s#https://dl-cdn.alpinelinux.org/alpine#${SUBJECT_AGENT_APK_MIRROR%/}#g" /etc/apk/repositories; \
  fi \
  && apk upgrade --no-cache libexpat libpng nghttp2-libs pcre2

COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/frontend/dist /usr/share/nginx/html

EXPOSE 80
