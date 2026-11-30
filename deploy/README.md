# 生产部署说明

本目录落实甲方文稿第七章的构建与发布要求，不改变甲方指定技术栈。

## 产物与流量

- 前端：Vite 构建为 `dist/index.html` 和 `dist/assets/`，由 Nginx 提供。
- 后端：esbuild 构建为 `backend/dist/boot.js`，由 Node.js 24 运行。
- 数据库：MySQL 8.0。
- 浏览器只访问一个公网域名；Nginx 将 `/trpc/*` 和 `/auth/*` 转发给 Hono。
- Nginx 已设置 SPA 回退，未知前端路径会返回 `index.html`。
- 前后端镜像统一使用根目录唯一 `package-lock.json` 以 `npm ci --workspace=…` 构建，与本地开发依赖完全一致、可复现。

## 部署前准备

1. 将 `.env.production.example` 复制为 `.env.production`。
2. 替换数据库密码、JWT 密钥和当前目标环境的 `PUBLIC_ORIGIN` / `HTTP_PORT`。
3. 如启用 OAuth，向身份平台登记公网回调地址并补全全部 OAuth 参数。
4. 生产域名外层必须启用 HTTPS；可以由云负载均衡、Ingress 或宿主机反向代理终止 TLS。

仓库只保存部署能力和配置契约，不保存任何固定服务器 IP、域名或真实密钥。每个环境各自维护一个被
Git 忽略且权限为 `600` 的 `deploy/.env.production`；迁移到甲方服务器时只需换这份环境配置，源码、
Compose、迁移和验收脚本保持不变。首次部署也可以显式注入非敏感目标参数：

```bash
PUBLIC_ORIGIN=http://服务器地址 HTTP_PORT=80 bash deploy/一键部署.sh
```

SearXNG 只在 Compose 私网提供服务，不绑定宿主机端口，因此不会与宝塔等服务器面板争抢端口。

## 首次发布与更新

在项目根目录统一执行：

```bash
bash deploy/一键部署.sh
```

脚本会保留部署前镜像标签、重建迁移镜像、等待真实就绪探针，并在新容器启动或健康失败时自动恢复旧前后端镜像。前端优先使用标准多阶段 Dockerfile；若仓库元数据暂时不可用，`deploy/build-frontend-resilient.sh`只复用与当前Dockerfile固定摘要一致的本地Nginx基底，重新编译当前源码、清空旧哈希资产并核对产物。它不再自动选取旧前端或浮动Nginx标签；无匹配基底时停止构建，不变更运行服务。

仓库网络受限时，可显式导出`SUBJECT_AGENT_NGINX_IMAGE=mirror.gcr.io/library/nginx@sha256:<Dockerfile中的同一摘要>`后运行部署脚本，标准构建和离线构建均使用此输入。这个变量从调用环境传递，不是写入生产容器的模型/应用配置。`FRONTEND_FALLBACK_IMAGE`仅用于指定本地基底定位名，其`RepoDigests`也必须含同一摘要；校验后以本地不可变ID组装。升级Nginx版本时先更新并验证Dockerfile中的固定摘要，不能通过这些变量偷换版本。冷启动须预备匹配的Nginx/Node基底、构建依赖或恢复网络；回退并不保证完全离线的空机器可构建。

构建成功仍须扫描最终镜像并通过`verify-container-security.sh`，不能用基底摘要或产物检查代替漏洞与业务验收。

访问 `http://服务器地址:HTTP_PORT` 进行发布前检查；接入域名与 HTTPS 后再开放给用户。

## 更新与回退

- 数据库变更先运行 `npm run db:generate` 并提交迁移文件，生产环境只运行 `db:migrate`，不得使用 `db:push`。
- 更新前备份 MySQL 数据卷或托管数据库。
- 每次发布记录镜像标签和 Git 提交号。一键部署会自动建立带 UTC 时间的前后端回滚标签；涉及数据库回退时仍必须使用审核过的反向迁移或备份恢复。
- 正式高校环境建议使用托管 MySQL、密钥管理服务、集中日志、监控告警和对象存储；本 Compose 是可复现的单机部署基线，不是高可用架构。

## 完整备份与恢复

SW-19维护步骤见 [备份恢复与隔离演练](../docs/03-开发与架构/备份恢复与隔离演练.md)。`backup` profile按可配置间隔生成数据库、实际配置、本地持久对象和引用清单；`backup-status.sh --check`检查最近结果，`restore.sh --verify-only`深度核验后才能恢复到独立空库/空目录。备份会在有界时间内暂停数据库写入，应安排在低峰。

完整v2批次包含真实凭据，保存在受控备份存储，不能进入源码交付包。恢复不会自动覆盖原库或启动业务；MySQL内的图谱/向量随库恢复，外部模型权重、TLS与异机容灾按目标环境另行安排。本机演练证据见`qa/evidence/backup-restore-20260917/`，不替代目标服务器验收。
