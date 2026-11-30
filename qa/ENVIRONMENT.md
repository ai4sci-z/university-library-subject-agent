# 本地导入、检索与导出验收环境

## 2026-09-17 异常核验与故障续批

沿用3307/8790/5190隔离环境。向量浏览器`research-index-workflow.spec.ts`额外使用本机8792协议夹具，API及测试进程显式配置`RESEARCH_EMBED_TIMEOUT_MS=1000`、`RESEARCH_EMBED_MAX_ATTEMPTS=1`；其余配置见下方索引环境。`research-embedding-http.test.ts`仅启动随机本机端口，直接提供合成配置，不访问外部模型。

切回元数据/文献格式验收前停止8790测试API，再清空全部模型配置重启；避免把已关闭的8792夹具误当可用模型服务。3307同一时段只分配给一组数据库测试或浏览器流程，最终根级门禁前停掉临时API与前端。真实解析器正常PDF及加密反例不需要推理服务。

图谱真实浏览器为`graph-export-loop.spec.ts`，仅在显式设置上述5190/3307环境时执行；临时切换自己的图谱版本，测试结束恢复原活动版本并清理业务数据。`graph-export-audit.spec.ts`以及原graph-portability、graph-source-switching、graph-rag、graph-community、sw16-export-contract为UI响应契约，合计26项；真实流程另有2项。`graph-export.integration.test.ts`使用同一3307中的随机隔离schema核验真实事务/审计失败与切版快照，最终删除该schema。不得与另一组图谱写测试或根级runner同时运行。

当前范围：2026-09-17异常原值/修正、向量正文故障、图谱导出声明及PDF加密识别。此前检索筛选、来源、统计、备份恢复、索引和课堂等结果保留为历史批次。当前最新迁移0056，累计57条、105张应用表、106张总表，本批不新增迁移。

## 检索来源与管理端验收

维护说明见`docs/03-开发与架构/检索来源与管理端本地验收.md`。仅用3307/8790/5190，日常3306/8787/5173不用于写测试或验收账号登录。启动API时必须显式清空`LLM_API_KEY`、`LLM_BASE_URL`、`SILICONFLOW_API_KEY`、`CUSTOM_LLM_API_KEY`、`CUSTOM_LLM_BASE_URL`、`CUSTOM_LLM_MODEL`、`OPENAI_API_KEY`、`CLAUDE_API_KEY`、`DEEPSEEK_API_KEY`、`RESEARCH_EMBED_MODEL`、`LLM_EMBED_MODEL`，防止自动环境加载器回填本机真实凭据。后端使用`NODE_ENV=test`、临时JWT和`RATE_LIMIT_PER_MIN=6000`。

在终端显式设置隔离库`DATABASE_URL`后运行：

```sh
RUN_SOURCE_DB_ACCEPTANCE=1 SW03_E2E=1 E2E_BASE_URL=http://127.0.0.1:5190 npm --workspace frontend run test:e2e -- sources-acceptance.spec.ts graph-source-switching.spec.ts resources-unified-filters.spec.ts resources-search-state-ui.spec.ts resource-export.spec.ts frontier-published-at.spec.ts admin-analytics-window.spec.ts admin-statistics-failure-ui.spec.ts admin-responsive-panels.spec.ts sw16-export-contract.spec.ts --workers=1 --retries=0
```

来源夹具临时激活自己的图谱版本，须独占测试库；后端来源测试、浏览器来源测试与根级门禁不能同时运行。纯UI拦截测试可与不受影响的本机测试并行，但结果单独计数。真实来源浏览器阻止非本机网络请求，不调用模型。完成后先结束临时API/前端，再运行根级检查；门禁负责3307启停。

## 备份恢复隔离演练

维护说明见 `docs/03-开发与架构/备份恢复与隔离演练.md`。`backup-restore.integration.test.ts`须显式设置与隔离runner完全一致的3307测试连接，检查本机Docker容器绑定后，仅创建并清理自己的随机schema。真实备份需要全局读锁，同一MySQL实例上的其他测试必须暂停；不能与根级check同时管理3307。原始备份和配置在`.runtime/sw19/`私有目录，清理后只保留脱敏报告。

浏览器单独启动5194前端，`VITE_API_URL=http://127.0.0.1:8794/trpc`；测试夹具自己启动及清理8794恢复后API，使用还原的合成配置和随机强密码账号。固定向量仅验证索引恢复后的协议执行，浏览器验证未配置服务时的真实关键词回退。不会登录日常账号或继承实际模型密钥。

```sh
E2E_BASE_URL=http://127.0.0.1:5194 npm --workspace frontend run test:e2e -- backup-restore.spec.ts --workers=1 --retries=0 --output=/tmp/sw19-browser
```

先显式配置隔离库的`DATABASE_URL`，结束数据库与浏览器专项后再运行根级`npm run check`。真实演练不启动生产Compose，日常3306/5173/8787保留。通过数量及归档证据以QA报告最新记录为准。

## 课堂并发与隔离

详见 `docs/03-开发与架构/课堂并发本地验收.md`。`npm run perf:classroom`固定连接独立3307及8790，创建80个临时强密码用户和5000条合成资源，20轮共8000次业务请求；分阶段同步检索、筛选、标注、读取和统计，并进行跨用户拒绝与实际DB对账。`--api-pid`核验API监听PID并采集CPU/RSS，报告包含原始脱敏样本及源码SHA256。

先保留默认30次/IP登录配额的失败基准，再在测试进程显式配置`LOGIN_RATE_IP_MAX=120`、`RATE_LIMIT_PER_MIN=12000`，保留账号上限10；`TRUST_PROXY_CLIENT_IP=true`供驱动模拟共享出口。必须重启测试API清除前次内存限流计数，`--server-profile`仅记录配置声明，不会修改服务。

浏览器伴随用例 `classroom-workflow.spec.ts`使用同一隔离环境，1280桌面、390普通窄窗口、390/320触屏，两个独立账号真实UI操作及DB核验。它不是80浏览器并发；不得与容量测量同时运行。根级check会接管3307的生命周期，开始前先结束全部浏览器、夹具测试和临时API。

## 元数据质量批次复跑

先按下方环境隔离规则启动并迁移 3307，再启动 8790/5190。后端和测试进程显式设置 `LLM_API_KEY=`、`LLM_BASE_URL=`、`SILICONFLOW_API_KEY=`、`RESEARCH_EMBED_MODEL=`、`LLM_EMBED_MODEL=`，避免本机真实模型配置被自动读取使用。两个进程使用相同的临时 `RESEARCH_OBJECT_STORE_DIR`。不要同时启动常驻摄取 worker，语料 spec 会消费自己创建的任务。

```sh
E2E_BASE_URL=http://127.0.0.1:5190 npm --workspace frontend run test:e2e -- metadata-imports.spec.ts metadata-corpus-loop.spec.ts --workers=1 --retries=0 --output=test-results/metadata-acceptance
```

执行前须显式配置隔离库 `DATABASE_URL` 和上述环境变量。两个 spec 会创建随机强密码临时账号，通过真实 UI 登录，按测试夹具范围清理。metadata-imports 的 5 个 mock UI 契约与 3 个真实数据库流程分别记录；语料使用真实 TXT、Markdown、PDF、DOCX 字节及本地解析器，关键词命中不作为模型语义检索证据。

新增数据库入口为 `metadata-imports.integration.test.ts`、`metadata-import-batches-migration.integration.test.ts` 和 `resource-metadata-lifecycle.integration.test.ts`。迁移测试仅在 3307 创建并清理自己的随机 schema。旧版升级与当前空库路径分别保留，发布脚本仅测试函数与查询，不连接公网服务器。

3306 只用于日常演示：本批在私有备份后迁移并生成 8 个明确标注的本地批次，`npm run demo:audit-local` 只读验证。不能将演示数据审计代替隔离测试。

## 环境隔离

| 用途 | 地址/命令 | 数据边界 |
|---|---|---|
| 日常开发 | 前端 5173、后端 8787、MySQL 3306 | 保留高校规模演示数据，不用于本轮写测试 |
| 数据库集成 | `backend/docker-compose.test.yml`，3307/subject_agent_test | 独立 tmpfs，迁移后执行，结束可销毁 |
| 浏览器验收 | 前端 `http://127.0.0.1:5190`、后端 `http://127.0.0.1:8790` | 必须连接上述 3307；临时用户和管理员随机密码、按夹具清理 |
| 模型兼容协议 | `npm run smoke:local-model` | 本机随机端口模拟 OpenAI-compatible 服务，不访问付费模型 |

`npm run check` 自动启动、迁移和关闭 3307，不能与浏览器测试同时执行。根级检查结束后，重新启动测试库并运行迁移，再启动测试后端/前端。测试数据库环境值参见受版本控制的 `scripts/run-isolated-backend-tests.mjs`；不要从真实环境文件复制凭据。

浏览器命令（先在当前终端显式配置隔离库的 `DATABASE_URL`）：

```sh
E2E_BASE_URL=http://127.0.0.1:5190 npm --workspace frontend run test:e2e -- resource-export.spec.ts runtime-export-graph-loop.spec.ts audit-export-loop.spec.ts admin-audit-export-ui.spec.ts --workers=1 --retries=0 --output=test-results/export-loop
```

前三个 spec 使用真实 API 和数据库；最后一个独立用拦截的响应验证失败、重试、北京时间日期和 320px 布局，不作为数据库证据。图谱测试需要独占测试库，不能与图谱构建并发。

## 本轮可复现入口

- 查询/CSV：`backend/tests/search-audit-boundaries.integration.test.ts`、`exports.integration.test.ts`、`unified-search.integration.test.ts`。
- 运行过程导出：`backend/tests/runtime-export.integration.test.ts`、`runtime-export-pagination.integration.test.ts`。
- 导入：OpenAlex、Crossref、journal 各自的 `.test.ts` 和 `.integration.test.ts`；上游样本为固定 fixture。
- 页面：`/resources`、`/admin/audit`，临时账号经真实登录进入；运行过程接口经已登录浏览器发请求。

## 远程与最终部署

本轮按用户预算安排仅做本地验证，没有恢复或探测旧公网服务器。需要异地/手机访问时可单独使用临时隧道：仅接入隔离测试环境，建立访问控制并使用临时强密码，验收后关闭隧道。不将日常开发库或 `user/expert/admin` 弱密码账号直接暴露到公网。

服务器续费后从固定提交统一执行部署、迁移、正式模型/数据源联调和公网验收。本机模拟协议验证不证明模型质量、GPU 显存、目标硬件并发和生成延迟。

## 图谱更新任务本地验收（2026-09-16）

沿用上方 3307/8790/5190 隔离环境，模型相关配置显式清空。图谱测试会创建和激活版本，后端真实 worker 测试与浏览器测试必须按顺序使用共享图谱，不能同时运行常驻测试 worker；私有随机 schema 的迁移测试可并行。

```bash
E2E_BASE_URL=http://127.0.0.1:5190 npm --workspace frontend run test:e2e -- graph-update-tasks.spec.ts --workers=1 --retries=0 --output=test-results/graph-updates
```

前端启动时使用 `VITE_API_URL=http://127.0.0.1:8790/trpc`，不是 `VITE_API_BASE_URL`。后端 `RATE_LIMIT_PER_MIN=6000` 仅用于隔离验收。spec 只消费自己创建的执行记录，使用随机口令临时账号并清理夹具；不登录日常演示账号。失败诊断的纯 UI mock 与真实流程分别记录，不把 mock 结果作为后端执行证据。

3306 为日常开发库，已在私有备份后升级 0054。`npm run demo:seed-updates` 真实执行演示全量/增量，重复运行幂等；`npm run demo:audit-local` 只读核对全部表。普通本地体验需要 `npm run worker:graph-updates:dev`；完整开发启动器会管理该进程。验收的临时服务结束后，保留 5173/8787 和日常图谱 worker。
# 2026-09-16 SW-08/09索引验收环境

日常3306已备份后升级0055/0056，累计57迁移/105应用表/106总表；三个账号的本地索引演示项目分别为2/3/4，页面入口`/research/2`、`/research/3`、`/research/4`仍需对应账号授权。初始化未调用模型或改变会话；全量只读审计0失败。独立本地worker由`.runtime/research-index-worker.pid`管理，启动器可正常停止/查看。

本批测试沿用3307/8790/5190，`research-index-workflow.spec.ts`仅绑定localhost8792向量协议服务；API和测试进程都显式使用同一套临时本机配置，不能继承真实模型凭据。`RESEARCH_OBJECT_STORE_DIR=/tmp/subject-agent-index-objects`；测试按具体runId消费索引任务，结束删除临时用户、项目、对象和记录。完整回归前停止测试API/前端和stub，避免与根检查管理3307发生冲突。

真实浏览器的协议响应只用于确定性验证失败、重试、索引持久化和展示，不作为语义质量证据。最终验收数据见`qa/QA-REPORT.md`及`qa/evidence/research-index-20260916/`。未启动公网穿透或部署公网服务器。
