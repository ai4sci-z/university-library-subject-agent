# 高校图书馆学科智能体平台

一个面向高校图书馆的学科资源与科研辅助平台。师生可以检索资源、浏览期刊和学术活动、咨询专家，也可以在研究工作区整理文献、编排研究任务和修改文稿。管理员负责内容维护、用户权限、任务和运行记录。

## 功能

- **学科资源**：按学科、类型和年份检索资源，查看详情，收藏、标注并导出结果。
- **学术服务**：期刊导航、投稿经验、学术活动、前沿动态和专家咨询。
- **智能问答**：通过模型接口回答问题，结合平台资料或检索结果展示来源，支持多轮对话和流式输出。
- **研究工作区**：管理文献、来源和文稿；生成研究计划，执行任务，查看中间结果，暂停、恢复和重试。
- **管理后台**：维护资源和用户，处理审核、反馈，查看统计、审计与数据处理任务。

## 技术栈

| 部分 | 使用的技术 |
| --- | --- |
| 前端 | React、TypeScript、Vite、React Router、TanStack Query、Tailwind CSS、Radix UI |
| 后端 | Node.js、Hono、tRPC、Zod |
| 数据 | MySQL 8、Drizzle ORM、Redis |
| 智能体 | 自研计划与执行模块、工具调用、检索、上下文管理、任务持久化 |
| 部署与测试 | Docker Compose、Nginx、Node Test Runner、Playwright |

运行环境为 Node.js 24 及以上、npm 11 及以上。依赖版本以根目录 `package-lock.json` 为准。

## 本地运行

先安装 Node.js 和 Docker，启动 Docker，再在项目根目录执行：

```bash
npm ci
cp backend/.env.example backend/.env
npm run db:up
MIGRATION_DATABASE_URL=mysql://root:root_password@127.0.0.1:3306/subject_agent npm run db:migrate
npm run db:seed
npm --workspace backend run test-accounts:bootstrap
```

上面的数据库地址和密码仅对应仓库自带的本地 MySQL。已有 `backend/.env` 时保留原配置。

分别打开两个终端：

```bash
npm run dev:backend
```

```bash
npm run dev:frontend
```

打开 <http://127.0.0.1:5173>。本地测试账号为 `user`、`expert`、`admin`，密码均为 `121212`，只用于本地开发。

macOS 也可以使用 `launchers/启动完整开发环境.command`。后台任务、演示数据和常见启动问题见[本地启动指南](启动指南.md)。

## 接入模型和数据

模型地址、密钥、嵌入服务和统一认证参数在服务端配置。先查[环境变量说明](docs/03-开发与架构/环境变量说明.md)，再按[接口联调手册](docs/03-开发与架构/外部对接联调手册.md)接入。

未配置模型时，可以先运行资源管理等业务；问答和模型生成需要接入可用服务。语义检索还需要嵌入服务及已建立的向量索引。

## 目录

```text
frontend/        页面、组件、前端状态与浏览器测试
backend/         接口、数据库、智能体、后台任务及后端测试
deploy/          容器、反向代理、发布和备份脚本
scripts/         工程检查、测试和打包工具
qa/fixtures/     固定测试数据
tests/           测试策略与用例
docs/            架构、接口和运维文档
launchers/       macOS 本地启动入口
```

## 构建与测试

```bash
npm run build
npm run check
```

`build` 编译前后端；`check` 还会运行隔离数据库测试和工程检查，需要 Docker，并使用本机3307端口。测试环境说明见 [qa/ENVIRONMENT.md](qa/ENVIRONMENT.md)，浏览器测试使用 `npm run test:e2e`。

## 部署

项目使用 Docker Compose 在单台 Linux 服务器上部署。前端由 Nginx 提供，业务接口、数据库、缓存和后台任务分别运行；业务数据保存在持久化卷中。

网站可以只向校园网开放。外部模型、检索和资源接口能否使用，取决于服务器的网络权限。部署步骤见[生产部署说明](deploy/README.md)。

## 文档

- [本地启动](启动指南.md)
- [开发说明](DEVELOPMENT.md)
- [生产部署](deploy/README.md)
- [接口文档](docs/03-开发与架构/API接口文档.md)
- [数据库设计](docs/03-开发与架构/数据库设计.md)
- [文档目录](docs/00-文档总目录.md)

仓库不包含投标文件、原始业务附件、真实密钥和运行数据。前后端及部署文件的校验清单位于 `docs/source-files.sha256`；需要私有投标附件的材料核验在此源码仓库中单独跳过。
