# AI 接入与知识库数据接入说明

本文说明 AI 问答的接入架构：哪些已经建成、甲方需要提供什么、数据将来怎么灌入。

## 0. 2026-09-16 当前接入状态

- 已实现 **OpenAlex snapshot / Crossref DOI → `resources` → `resources.unifiedSearch`** 的两种 provider 导入。
- 当前迁移账本累计 53 条，最新迁移为 `0052_open_academic_resource_provenance.sql`；该迁移为 `resources` 增加四个外部来源字段和 `(external_provider, external_record_id)` 唯一索引。
- 当前源码数据库结构为 101 张应用表、102 张总表（含 `__drizzle_migrations`）；历史文档中的 0050/0051、100/101 张表只作为带日期的历史证据保留。
- 导入命令分别为 `npm run open-academic:import -- <snapshot-dir> [--dry-run]` 和 `npm run crossref:import -- --subject 工学 <doi-or-json> [--dry-run]`。
- 导入范围仅为书目元数据和无凭据官方入口，不抓摘要或全文；按 provider+id 幂等，并保留管理员维护的资源状态。
- 0052 fresh 与 0051→0052 升级真实 MySQL 通过；两种 provider 的幂等、三状态保留、来源 hash/时间和统一检索专项通过，OpenAlex dry-run 及坏 hash 拒绝不写入通过；mapper/导入定向测试合计 11 项通过，包含 Crossref dry-run 校验与无写入。集成测试锁定 `127.0.0.1:3307`，上述专项上游均为 fixture。
- 另有 Crossref 真实公网 DOI 导入及 HTTP 统一检索证据、OpenAlex 真实本地 API 浏览器 2/2 证据，见 3C；不等于采购人指定的两类真实源验收通过，Q-P0-08 仍待指定源端到端实测。
- 09-16 最终根级 `npm run check` 退出码 0：后端全量 178 文件、607 项测试，606 通过、0 失败、1 项可选 Redis 跳过，MySQL 0 跳过；backend 139/139、frontend 205/205、工程规范 71/71、双端生产构建、密钥扫描和测试结构检查均通过。
- 本地模型硬件实测和本批公网部署均未执行；下文模型配置与模拟验证说明不能替代现场性能及部署验收。

## 0A. 本地模型协议验收命令

2026-09-21补充：生成模型仍使用`CUSTOM_LLM_*`；科研项目语料向量现可独立使用`RESEARCH_EMBED_BASE_URL`、`RESEARCH_EMBED_API_KEY`、`RESEARCH_EMBED_MODEL`及版本。专用地址或凭据任一非空即选择独立通道，缺项停用，不回退商家；API、摄取worker和索引worker三处配置须一致。普通问答的`knowledge_*`向量路径仍使用原`LLM_*`配置，与科研语料路径分开。详细优先级、空间重建和回滚边界见[科研向量索引与检索验收](./科研向量索引与检索验收.md)。本机Ollama已监听但没有已安装模型，本批不能提供真实推理质量证明。

在项目根目录执行 `npm run smoke:local-model`。该命令在 `127.0.0.1` 随机端口启动模拟 OpenAI-compatible 服务，使用明确占位凭据，通过实际注册表、HTTP 请求和 SSE 解析验证正常响应、提前断流、空正文及鉴权失败，结束后关闭服务并恢复环境变量，不读写业务库、不调用商家 API。

输出明确包含 `simulatedModel=true`、`hardwareValidated=false`。它用于新开发机上的协议回归，不能证明 GPU 显存、真实模型质量、推理速度或并发性能。真实服务仍需配置服务端 `CUSTOM_LLM_BASE_URL`、`CUSTOM_LLM_MODEL`、`CUSTOM_LLM_API_KEY`，在目标服务器验证；浏览器只提交 `customer-openai`，不接受任意端点。

正常结束需有明确完成标识：Chat Completions 支持 `[DONE]`，也兼容在 EOF 前给出明确 `finish_reason` 的本地服务；Responses 与 Anthropic 需各自的终止事件。只有半段正文后 EOF 不再视为完成，探针对截断、过滤或不完整输出也不报告成功。

## 1. 已建成的部分（不需要等甲方）

- **模型适配层** `backend/src/lib/llm.ts`：OpenAI 兼容协议（Kimi、DeepSeek、通义、GPT 等主流服务均可直连），含超时控制与错误处理。
- **调用路径**：`chat.ask` 在检测到配置就绪时自动走真实模型并附知识库引用；未配置时返回明示占位回复。切换不需要改任何代码。
- **知识库表结构**：`knowledge_documents`（来源、版权、入库状态）与 `knowledge_chunks`（分块内容、向量、引用元数据）。
- **召回实现**：中文二元词组 + 英文分词的关键词召回；向量检索接入后走同一接口升级，上层无感。
- **策略配置**：模型名、端点、温度、召回条数、引用策略由管理端「LLM 配置」页维护，存 `site_settings`。
- **自动验证**：`npm run smoke:llm` 用本地模拟模型服务验证整条链路，不需要真实密钥。

## 2. 启用真实模型只需两步

1. 在服务器环境变量（或 `deploy/.env.production`）填写：
   ```
   LLM_API_KEY=甲方提供的密钥
   LLM_BASE_URL=甲方提供的 OpenAI 兼容端点
   ```
2. 管理端「LLM 配置」页把模型名改为真实模型（如 `moonshot-v1-32k`）。

密钥只存在环境变量里，永不入库、不进 Git。

## 3. 知识库数据将来怎么灌入

数据源就绪后，采集/导入流程只需按以下约定写这两张表，不需要改结构：

1. 每份材料写一行 `knowledge_documents`：标题、学科、来源类型（`manual/library/database/crawler/api`）、来源地址、版权说明；`ingest_status` 初始为 `pending`。
2. 正文切块写入 `knowledge_chunks`：每块 500–1000 字，`chunk_index` 从 0 递增，引用信息放 `metadata`。
3. 有嵌入服务时把向量写入 `embedding`（JSON 数组）并记录 `embedding_model`；没有也不影响关键词召回。
4. 全部分块完成后把 `ingest_status` 改为 `ready`——**只有 ready 的文档会参与召回**，处理失败写 `failed` 与 `error_message`。

## 3A. OpenAlex 资源快照怎么导入

资源书目导入与 `knowledge_documents/knowledge_chunks` 的全文知识库摄取是两条不同路径。OpenAlex 和 Crossref 本批只建立书目索引，不把摘要或全文写入知识库，也不宣称完成全文语料接入。

```text
npm run open-academic:import -- <snapshot-dir> [--dry-run]
```

在仓库根目录运行上述命令，方括号表示可选参数。正式导入前须配置目标数据库并应用至 0052；本批验证使用隔离 MySQL，勿将本地测试数据带入生产。

`--dry-run` 只校验并映射 snapshot，不写 MySQL，也不查询数据库判断记录是否已存在；输出的 `created` 表示可映射候选数，不能当作正式新增数。正式导入按 `external_provider + external_record_id` 做幂等 upsert；新资源默认 `published`，已有资源的管理员状态不被覆盖，书目及来源字段仍按适配器映射更新。同一 snapshot 重导入可计为 `updated`，幂等指不产生重复资源，不承诺所有字段零更新。

来源字段为 `external_provider`、`external_record_id`、`external_snapshot_hash` 和 `external_retrieved_at`，分别记录来源、来源记录 ID、snapshot 内容哈希和快照获取时间；获取时间不是本次导入执行时间，执行时间需在验收记录中另记。`(external_provider, external_record_id)` 唯一索引用于防止重复来源身份。

上述 OpenAlex 迁移、幂等、三状态保留、dry-run、hash 和统一检索已通过真实 MySQL 专项；上游 snapshot 使用 fixture，不能据此声称 OpenAlex 公网采集已验收。统一检索中的资源与导航两种内部类型也不等于两类真实外部数据源。

## 3B. Crossref DOI 怎么导入

```text
npm run crossref:import -- --subject 工学 <doi-or-json> [--dry-run]
```

`工学` 为学科参数示例，可按资源实际学科选择受支持的分类。`<doi-or-json>` 可为 DOI、DOI 入口或本地 JSON 文件；JSON 接受字符串数组或 `{"dois":["10.1038/s41586-020-2649-2"]}`，是 DOI 清单，不是离线 Crossref 响应快照。合并输入须为 1–100 条，按顺序逐条执行。

Crossref 的 `--dry-run` 仍调用公网 `api.crossref.org`，校验 DOI、响应身份和字段映射，但不写数据库；输出的 `created` 是成功映射的候选数，不代表实际新增数。正式导入按 provider+规范化 DOI 幂等，新增资源为 `published`，重导入保留已有管理员状态；仅元数据和 DOI 官方入口，摘要/全文不采集。

每条记录保存 `external_provider`、`external_record_id`、`external_snapshot_hash`、`external_retrieved_at`。Crossref 的 hash 对应白名单书目元数据快照，获取时间对应本次抓取/映射时间；不把原始上游响应正文直接入库。`metadata` 同时记录来源、解析版本与字段契约，便于追溯。

部分记录失败时继续处理其余条目，输出 `ok: false`、`skipped` 和脱敏 `issues`，CLI 非零退出。已成功写入的记录不整批回滚；修正问题后可依 provider+id 幂等重试。调用方须同时检查退出状态和结果统计，不能仅以存在 created 数量判断整批成功。

## 3C. 当前验收结果与边界

| 证据（2026-09-16） | 结果 | 边界 |
|---|---|---|
| 0052 fresh/0051 升级及两种 provider 集成 | 真实 MySQL 专项通过，隔离端口 3307 | 上游为 fixture；mapper/导入定向测试共 11 项通过，不是两家公网实测 |
| 3306 本地库 | 私有 mysqldump 备份至 `.runtime/backups/` 后正式迁移 0052 成功；demo:audit-local 只读审计 ok | 09-16：102 baseTables/0 empty/53 migrations/3 accounts/22 scale/1227 required/125 physical+24 logical/0 fail；users=12007、resources=5067、events=2013；备份和测试库不进入交付包 |
| Crossref 真实公网 | `api.crossref.org`，DOI `10.1038/s41586-020-2649-2`；dry-run ok、1 条、0 issues；正式 created=1/updated=0；重复 created=0/updated=1 | 写入 3307 隔离库，与上述 fixture 专项分开记录 |
| Crossref HTTP 统一检索 | 8790 端口 `resources.unifiedSearch` 返回《Array programming with NumPy》、理学、2020、Springer、DOI 入口、`/resources/db-resource-18` | 真实公网书目数据经本地 API 返回；资源 ID 仅适用于该隔离环境 |
| OpenAlex Playwright | desktop 1280px/phone 390px，2/2，retries=0，6.5 秒；真实本地 API，无 mock；provider OpenAlex、载体 Nature、官方入口；4 张截图无溢出，fixture 清理 0 残留 | 证明浏览器到本地 API/数据库的闭环，不证明 OpenAlex 公网采集；未追踪 `frontend/test-results/` 不入 Git |
| 后端全量测试与检查 | 178 文件、607 项：606 pass/0 fail/1 optional Redis skip；backend 139/139 通过 | MySQL 集成 0 skip；可选 Redis 跳过不写成全部测试无跳过 |
| frontend check 与根级最终结论 | 根级 npm run check 退出码 0 | frontend 205/205、工程规范 71/71、双端生产构建、密钥扫描与测试结构检查通过；最终日志 `/tmp/subject-agent-final-check-20260916-v2.log`；浏览器验收范围另列 |
| Q-P0-08 | 待采购人指定源端到端实测 | 两个 provider 不自动等于采购人指定的两类真实源验收通过 |

本地模型硬件实测和本批公网部署仍未执行。后续追加现场验收和脱敏证据归档时，应保留以上测试层次及来源边界。

## 4. 甲方需要提供的清单

| 事项 | 用途 |
|---|---|
| OpenAI 兼容模型端点 + 密钥 | 真实问答 |
| 学校知识库/馆藏数据的导出或接口 | 灌入知识库表 |
| 内容版权与使用范围确认 | `license` 字段与合规 |
| （可选）嵌入模型服务 | 向量检索升级 |
