# 高校图书馆学科智能体平台 · 后端

本目录是按甲方 PDF 技术栈实现的后端工程。

## 技术栈

- Hono 4.13.1
- tRPC 11.8.1
- Drizzle ORM 0.45.2
- MySQL 8.0
- JWT / jose 6.1.3
- Zod 4.3.5
- TypeScript 5.9.3

## 当前完成

- Hono 服务入口：`src/index.ts`
- tRPC 根路由：`src/api/root.ts`
- JWT 上下文和权限过程：`src/trpc.ts`
- Drizzle MySQL schema：`src/db/schema.ts`
- 开发期种子数据：`src/db/seed.ts`
- 本地 MySQL 8.0：`docker-compose.yml`
- Drizzle Kit 配置：`drizzle.config.ts`
- 技术栈校验：`scripts/verify-stack.mjs`

## 路由模块

- `authRouter`
- `localAuthRouter`
- `resourcesRouter`
- `expertsRouter`
- `eventsRouter`
- `frontierRouter`
- `databasesRouter`
- `faqsRouter`
- `feedbackRouter`
- `favoritesRouter`
- `reviewsRouter`
- `journalReviewsRouter`
- `reportsRouter`
- `partnersRouter`
- `friendLinksRouter`
- `chatRouter`
- `consultationsRouter`
- `registrationsRouter`
- `expertApplicationsRouter`
- `notificationsRouter`
- `settingsRouter`

## 本地启动

首次安装依赖后：

```bash
npm install
cp .env.example .env
npm run mysql:up
npm run dev
```

默认服务：

- 健康检查：`http://127.0.0.1:8787/health`
- tRPC 入口：`http://127.0.0.1:8787/trpc`

生产构建：

```bash
npm run build
npm start
```

构建产物是甲方文稿约定的 `dist/boot.js`。

数据库迁移与种子数据：

```bash
npm run db:generate
npm run db:migrate
npm run db:seed
```

## 当前状态

- 业务接口已经使用 Drizzle 真实读写 MySQL，不再返回占位列表。
- 本地注册登录、JWT、资源收藏与举报、期刊评价、活动报名、专家咨询与入驻、反馈回复和管理端 CRUD 已形成闭环。
- LLM 配置保存在 `site_settings`，密钥仍由服务器环境变量管理。
- AI 对话消息已经入库；学校知识库、RAG 检索和实际模型服务属于下一阶段。

Codex 隔离环境不能访问 npm 域名，因此首次依赖下载要在正常 macOS 终端中完成；双击 `launchers/启动完整开发环境.command` 会自动执行。
