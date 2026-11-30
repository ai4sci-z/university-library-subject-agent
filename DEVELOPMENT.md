# 高校图书馆学科智能体平台开发总文档

这是项目架构、系统实现、模块状态、部署和开发约定的唯一主文档。细粒度需求核销见
`docs/02-需求与原型对齐/功能阐述文稿逐行实施台账.md`，历史变化见
`docs/02-需求与原型对齐/开发进度与变更记录.md`。

## 0. 项目基准

功能基准：

- `docs/01-参考资料/甲方原始资料/高校图书馆学科智能体平台_设计功能阐述文稿-备用版本.pdf`
- SHA-256：`f68060121052d05c6c0544385379a70e117ad7a632d9fb8becdfd37b346907bb`
- 该文件与甲方本轮指定的桌面文件《高校图书馆学科智能体平台_设计功能阐述文稿 (1).pdf》相同。

视觉基准：

- `docs/01-参考资料/甲方原始资料/学科智能体设计图.pdf`
- SHA-256：`64e818a10cf4a13904878c9f14d3b60f4b528dc291bf3345e8416a34ba9af8e4`
- React 正式前端同时以 `docs/01-参考资料/静态页面对照标的/最新版静态原型/` 为迁移母版。

判定规则：

1. 功能文稿决定功能、技术栈、数据、接口、权限、部署和规范。
2. 设计图决定页面层次、区块位置、颜色、间距、卡片密度和交互去向。
3. 文稿存在标题计数与逐项内容矛盾时，以逐项内容为准并保留差异记录。
4. 静态原型是视觉对照，不是另一套正式项目；唯一正式代码是本目录下的 React、Hono 和 MySQL 工程。

## 1. 项目概述

平台面向高校图书馆、教师、学生和研究人员，聚合论文、教材教参、学术著作、网课视频、前沿动态等资源，提供智能问答、期刊投稿导航、学术活动、知识图谱、专家咨询和后台治理。

覆盖 13 个学科：哲学、经济学、法学、教育学、文学、历史学、理学、工学、农学、医学、管理学、艺术学、交叉学科。

### 1.1 四类访问身份

| 身份 | 前端能力 | 后端权限 | 数据库表示 |
|---|---|---|---|
| 游客 | 公开浏览、基础问答 | `publicQuery` | 未认证状态，不是角色值 |
| 普通用户 | 收藏、报名、反馈、咨询、个人中心 | `authedQuery` | `user` |
| 专家学者 | 普通用户能力、本人咨询管理、本人主页维护 | `expertQuery` + 归属校验 | `expert` |
| 管理员 | 管理后台、审核、分析、配置 | `adminQuery` | `admin` |

管理端入口只在管理员登录后显示。专家拥有独立 `/expert` 工作台，不会因专家身份获得管理员权限。

## 2. 技术架构

### 2.1 甲方锁定版本

前端：

- React 19.2.0
- TypeScript 5.9.3
- Tailwind CSS 3.4.19
- shadcn/ui / Radix UI
- Vite 7.2.4
- TanStack Query 5.90.16
- React Router 7.18.2
- Recharts 2.15.4

后端与数据库：

- Hono 4.13.1
- tRPC 11.8.1
- Drizzle ORM 0.45.2
- MySQL 8.0
- jose 6.1.3
- Zod 4.3.5

实现所需补充依赖：

- `mysql2`：Drizzle 的 MySQL 驱动。
- `@hono/node-server`：Node.js 运行 Hono 的适配器。
- `esbuild`：生成文稿指定的 `backend/dist/boot.js`。
- Docker Compose：复现本地 MySQL 8.0，并提供单机生产部署基线。

### 2.2 三层结构

```text
浏览器
  ↓
表示层：React SPA + React Router + TanStack Query + Tailwind/Radix
  ↓ tRPC
业务层：Hono + tRPC routers + Zod + 角色/归属校验
  ↓ Drizzle ORM 参数化查询
数据层：MySQL 8.0
```

前端不能直连数据库；后端输入必须先通过 Zod；管理权限同时由前端路由和后端中间件保护。

### 2.3 工程目录

```text
frontend/     React 用户端、专家端和管理端
backend/      Hono、tRPC、Drizzle、MySQL Schema 与迁移
deploy/       生产 Docker、Nginx、环境变量样例和部署说明
docs/         原始资料、逐项台账、架构和使用文档
launchers/    给非技术成员使用的本机双击入口
scripts/      跨前后端规范门禁
tests/        测试策略、用例台账、自动化与甲方验收入口
```

目录边界、位置无关规则、源码分层和未来交付兼容要求见
`docs/03-开发与架构/项目目录与交付兼容规范.md`。

## 3. 数据库设计

文稿第三章开头写“16 张”，但 3.1 至 3.8 逐项相加实际是 20 张。工程按逐项内容实现：

| 文稿模块 | 甲方基线表 |
|---|---|
| 用户与认证 | `users`、`local_users`、`user_profiles` |
| 学术资源 | `resources`、`user_publications`、`resource_reports` |
| 专家学者 | `experts`、`expert_applications` |
| 学术活动 | `events`、`registrations` |
| 前沿动态 | `frontier_news` |
| 期刊与数据库 | `subject_databases` |
| 帮助与反馈 | `faqs`、`feedbacks`、`user_reviews`、`chat_messages` |
| 合作伙伴与链接 | `partners`、`friend_links`、`site_settings`、`notifications` |

合计：20 张甲方基线表。

为落实正文功能，工程增加：

- `resource_favorites`：登录用户收藏资源并在个人中心查看。
- `journal_reviews`：结构化期刊投稿经验、审稿周期和踩雷避坑审核。
- `review_likes`：用户评价点赞去重（一人一赞，唯一索引保证）。

为 AI 阶段预留（2026-07-27 增量迁移 `0001_profile_identity_and_knowledge_base` 建立）：

- `knowledge_documents`：知识库文档的来源、版权与入库状态。
- `knowledge_chunks`：分块内容、向量与引用元数据。

工程总计 25 张表，交付口径是“20 张甲方基线表 + 3 张需求落地补充表 + 2 张 AI 阶段表”。同轮迁移还为 `user_profiles` 补充了设计图要求的 `identity`（身份）与 `phone`（手机号）字段。

### 3.1 迁移管理

- `backend/drizzle/0000_initial_schema.sql`：由 `drizzle-kit generate` 从 Schema 正式生成的 22 张表初始结构，已包含期刊英文名、出版周期、语种、投稿地址等展示字段。
- `backend/drizzle/meta/`：迁移快照与日志，`db:generate` 依赖它计算增量，必须随迁移一起提交。
- `db:generate`：由 Schema 变化生成新迁移。
- `db:migrate`：本地初始化、开发共享环境和生产环境执行迁移；`db:setup` 使用它建表。
- `db:push`：只允许本地开发快速同步；它会交互式确认，禁止用于生产发布和无人值守脚本。

历史说明：早期离线阶段的手写迁移（0000 + 0001 两个文件）与 Schema 存在字段漂移（如 `news_type` 与 `frontier_category`），2026-07-27 已在真实 MySQL 环境用 `drizzle-kit generate` 重新生成为单个初始迁移并补齐快照。

## 4. 后端 API 设计

### 4.1 路由

甲方核心路由均已建立：

`auth`、`localAuth`、`resources`、`experts`、`events`、`frontier`、`databases`、`faqs`、`feedback`、`reviews`、`reports`、`partners`、`friendLinks`、`chat`、`registrations`、`expertApplications`、`notifications`。

为完整实现页面业务，工程补充：

`analytics`、`publications`、`favorites`、`journalReviews`、`consultations`、`settings`。

### 4.2 接口约束

- 列表接口具有分页、总数和确定性排序。
- 不存在返回 `NOT_FOUND`；重复提交返回 `CONFLICT`；未登录返回 `UNAUTHORIZED`；越权返回 `FORBIDDEN`。
- 登录用户写入使用 `authedQuery`，管理员写入使用 `adminQuery`，专家操作使用 `expertQuery` 并校验记录归属。
- 注册、专家审批与角色同步等跨表写入使用数据库事务。
- 收藏、报名等同时具有业务前置检查和数据库唯一约束。
- 所有外部输入使用 Zod；SQL 通过 Drizzle 参数化执行。

### 4.3 认证

- 本地认证：带盐密码哈希；登录成功返回默认 7 天 JWT；浏览器通过 `x-local-auth-token` 传输，同时兼容 Bearer。
- OAuth/OIDC：state + PKCE；服务端交换 Token；登录会话写入 7 天 HttpOnly Cookie。
- `useAuth` 同时查询 OAuth Cookie 和本地 JWT。
- 正式环境登录失败不会降级为伪造的演示管理员或专家身份。
- OAuth 真实供应商参数由甲方提供，不写死在仓库。

## 5. 前端页面设计

### 5.1 用户端 18 页

文稿声称 18 页但只明确列出 17 条；工程用“前沿详情”落实卡片“查看详情”，形成 18 页：

```text
/
/resources
/resources/:id
/journals
/journals/:id
/chat
/events
/events/:id
/frontier
/frontier/:id
/graph
/experts
/experts/:id
/subject/:subjectId
/help
/login
/register
/profile
```

### 5.2 专家端

```text
/expert
/expert/consultations
/expert/profile
```

专家端只能查看分配给本人的咨询并维护本人专家资料。

### 5.3 管理端

甲方 14 个主页面：

```text
/admin
/admin/resources
/admin/journals
/admin/events
/admin/frontier
/admin/experts
/admin/users
/admin/publications
/admin/feedback
/admin/partners
/admin/friend-links
/admin/help
/admin/analytics
/admin/llm
```

工程 4 个业务子页面：

```text
/admin/journal-reviews
/admin/consultations
/admin/roles
/admin/user-center
```

侧栏以“主功能 / 业务子项”分层展示，不能把补充子页面声称为甲方主页面。

### 5.4 视觉迁移

- 正式页面使用 React 组件和真实路由。
- `static-prototype.css` 是从已确认静态原型迁入 React 的像素过渡层。
- 新增公共组件优先使用 Tailwind 工具类；后续逐组件消化过渡 CSS，不能继续无组织堆叠。
- 所有筛选结果卡片必须使用稳定实体 ID 进入详情，不能只给“全部学科”绑定详情。

## 6. 八个功能模块

### 6.1 首页

已实现 13 学科、两个首屏入口、图片轮播、热门功能、资源类型索引、用户评价轮播、官方 Logo 墙和 Footer。首页管理员入口只在管理员登录后出现。

### 6.2 学科资源

已实现标题/作者/关键词检索、资源类型与 13 学科筛选、实时数量、稳定详情、收藏、个人中心查看和举报审核闭环。

### 6.3 期刊导航

已实现名称/英文名/ISSN 检索、13 学科切换、52 种代表期刊、ISSN/周期/主办单位/语种、投稿指南、结构化审稿周期/录用经验/踩雷避坑评价及管理审核。

### 6.4 智能问答

已实现六大工具、通用版/学科专业版、常见问题换批、热门问题、多轮对话、新对话、联网开关、消息入库和 LLM 管理配置。模型适配层（OpenAI 兼容协议）、知识库召回与调用路径已建成并有模拟服务自动验证（`npm run smoke:llm`）；填入甲方的 `LLM_API_KEY`/`LLM_BASE_URL` 即自动切换真实模型，知识库数据按《AI接入与知识库数据接入说明》灌入即参与引用。

### 6.5 专家咨询

已实现 13 学科筛选、专家卡片与详情、五个预设主题、文字与附件元数据、咨询记录、专家入驻申请、管理员审核和专家本人工作台。文件二进制存储和即时通信基础设施属于真实对象存储/消息服务接入阶段。

### 6.6 学术活动

已实现全部 + 六类型筛选、13 学科筛选、详情、真实报名人数、报名中/即将开始/已结束状态、登录报名表单、容量和重复报名校验、个人记录与管理员审核。

### 6.7 前沿动态

已实现全部 + 五类型筛选、13 学科筛选、图文卡片、来源/日期/摘要/热门标识和独立详情页。正式内容采集源需由甲方确认版权和接口。

### 6.8 帮助中心

已实现四分类切换、FAQ 手风琴、搜索、在线反馈和管理员回复。

## 7. 开发与部署

### 7.1 本地开发

- 前端：Vite，`http://127.0.0.1:5173`。
- 后端：Hono，`http://127.0.0.1:8787`。
- 数据库：Docker Desktop 中的 MySQL 8.0。
- 非技术成员可双击 `launchers/启动完整开发环境.command`。

`127.0.0.1` 只代表当前电脑。服务未启动时浏览器会显示“拒绝连接”，这是本机服务状态，不是网页文件损坏。

### 7.2 构建

根目录：

```bash
npm run build
```

产物：

- 前端：`frontend/dist/index.html` 与 `frontend/dist/assets/`。
- 后端：`backend/dist/boot.js`。

根级 `npm run start` 启动生产后端；生产前端由 Nginx 或等价静态托管服务提供。

### 7.3 生产发布

`deploy/` 已提供：

- 前端和后端多阶段 Dockerfile。
- MySQL 8.0、迁移、后端、前端生产 Compose。
- Nginx tRPC/OAuth 反向代理与 SPA 回退。
- 无真实密钥的生产环境变量样例。
- 首发、迁移、更新和回退说明。

最终交付是 HTTPS 公网域名；代码仓库本身不是在线网站。

## 8. 开发规范与安全约定

- 页面放在 `frontend/src/pages/`，组件使用 PascalCase。
- 复用组件放在 `frontend/src/components/`。
- Hook 放在 `frontend/src/hooks/`，名称以 `use` 开头。
- tRPC 路由放在 `backend/src/api/`，Router 变量使用 camelCase。
- Schema 放在 `backend/src/db/schema.ts`。
- 迁移放在 `backend/drizzle/`，表名使用 snake_case。
- 新增通用视觉实现优先使用 Tailwind 实用类。
- 密码、JWT、OAuth Token、数据库密码、模型密钥不得写入日志或 Git。
- 生产环境必须使用环境变量或密钥管理系统。
- `.env`、`node_modules`、`dist`、`.runtime` 和数据库卷不得提交。
- 每轮功能修改后运行根级 `npm run check`；迁移和安全变更还需执行真实 MySQL 联调。

## 9. 当前验证状态

2026-07-27 已在真实网络与 Docker 环境完成：

- 根目录唯一 `package-lock.json` 由 npm 基于真实 registry 生成，`npm ci` 全量安装通过；前端单独锁文件已删除。
- 后端全量 TypeScript 编译（`tsc --noEmit`）与 esbuild 打包通过。
- 前端全量 `tsc -b` + Vite 生产构建通过。
- 真实 MySQL 8.0 容器从全新数据卷启动，`db:migrate` 建成 22 张表，种子数据初始化成功，`db:setup` 全链路可重复执行。
- `npm run smoke` 12 项前后端数据库联调全部通过（真实 JWT 管理员登录、增删改查、收藏、审核队列、LLM 配置）。
- `npm run smoke:workflows` 9 条跨表业务链路端到端通过（注册、专家审批与角色同步、咨询归属与回复、报名与审核、反馈、举报、期刊评价审核公开）。
- 生产部署基线（`deploy/`）已完整验证：镜像构建、容器内迁移与初始化、三容器健康检查、经 Nginx 的双冒烟测试全部通过；正式环境使用标准路径路由并依赖 SPA 回退。
- 前端结构检查 191/191、后端检查 105/105、部署与规范门禁 35/35、测试结构 12 个规范文件与 18 条核心用例。

仍待外部条件的事项：OAuth 供应商回调联调（等甲方参数）、公网服务器部署与 HTTPS（等服务器与域名）。

## 10. 下一阶段

1. 继续逐页做设计图视觉差异核对，优先用户高频页面和六张有明确参考图的管理页面。
2. 在真实 MySQL 环境执行迁移、初始化、前后台写入和审核链路。
3. 由甲方提供 OAuth、模型、知识库、图书馆资源接口和内容版权清单。
4. 接入 RAG、实际模型、文件对象存储、日志监控和生产 HTTPS。
5. 形成有版本号的验收清单、部署包和数据字典。
