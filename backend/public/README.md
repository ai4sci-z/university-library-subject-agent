# public/ — 为什么后端没有静态文件目录

按惯例后端项目常有一个 `public/` 放静态文件（图片、前端页面等）。
**本项目的后端刻意不做静态文件服务**，这个目录只放本说明，原因如下。

## 静态文件由谁负责

生产部署里静态文件全部由 **nginx** 承担（配置见 `deploy/nginx.conf`）：

- 前端构建产物（`frontend/dist`）在构建镜像时拷进 nginx 容器的
  `/usr/share/nginx/html`（见 `deploy/frontend.Dockerfile`）；
- `location /assets/` 由 nginx 直接返回并带长缓存；
- 只有动态请求（`/trpc/`、`/api/`、`/auth/`、`/api-health/`）
  才被 `proxy_pass http://backend:8787` 转给后端。

## 后端为什么不自己提供静态服务

- 后端（Hono，入口 `backend/src/index.ts`）只注册了 API 路由，
  没有 serveStatic 之类的静态中间件——Node 进程逐个读文件返回，
  效率远不如 nginx 的 sendfile，还会占用本该处理 AI 问答的连接；
- 职责分清后，前端改版只需重建 nginx 镜像，后端不用动（反之亦然）。

## 将来如果真的需要

如果哪天后端必须自己吐静态文件（例如生成的导出文件供下载），
正确做法是加一个鉴权过的下载接口按需读文件，而不是开放整个目录；
届时再把文件放到这里并更新本说明。
