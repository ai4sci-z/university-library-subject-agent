# DeepSeek-V4-Flash 接入与能力任务队列

更新时间：2026-08-10。事实与参数以 [DeepSeek 官方 API 文档](https://api-docs.deepseek.com/zh-cn/) 和运行时 `/models` 为准。

## 已确认基线

- 官方 OpenAI-compatible 基地址为 `https://api.deepseek.com`，模型名为 `deepseek-v4-flash`；2026-08-05 官方文档显示该别名当前指向 `DeepSeek-V4-Flash-0731`，调用方继续使用稳定别名，不把版本后缀写死。
- 当前官方文档给出的能力上限为 1M 上下文、最大 384K 输出；Flash 支持 Chat Completions、JSON Output、Tool Calls、Responses API 与 Anthropic-compatible API。项目稳定主通道仍保持 Chat Completions，其余协议独立验收后再启用。
- 新密钥已用官方 `GET /models` 验证为 HTTP 200，返回 `deepseek-v4-flash`、`deepseek-v4-pro`。
- V4 Flash 非思考最小调用 HTTP 200，约 0.94 秒完成，9 prompt tokens + 2 completion tokens；Skill 探针复测约 0.64 秒。
- 2026-08-08 再次使用生产配置查询 `/models`，账户返回的 Pro 模型为稳定别名 `deepseek-v4-pro`，没有单独的 `deepseek-v4-pro-0807`；最小真实调用 HTTP 200、约 223ms、`finish_reason=stop`。因此项目只注册官方实际返回的稳定别名，不虚构版本后缀。
- V4 Pro 提供快速和深度思考两个手动入口，禁止进入普通问答自动降级链。当前价格快照为缓存命中输入 0.025 元/百万 tokens、未命中输入 3 元/百万 tokens、输出 6 元/百万 tokens；发布时继续复核可变价格。
- 旧 `api.inferknock.ai` TAI 中转已从代码、Compose 透传和新部署模板中移除。此前 502 归因于旧中转，不是 DeepSeek 官方接口。
- 密钥只进入被 Git 忽略且权限受控的环境文件；代码、测试、文档、镜像和审计不保存密钥。

## 任务队列

| ID | 优先级 | 状态 | 工作与验收 |
|---|---|---|---|
| DS-01 | P0 | 生产完成 | 官方 base/model/key 注册；快速模式 `thinking=disabled`；选择器可见且不泄露 provider、URL、raw model 或密钥变量。 |
| DS-02 | P0 | 生产完成 | 深度思考入口 `thinking=enabled + reasoning_effort=max`；不发送思考模式无效的 temperature；思考内容与最终正文分流。 |
| DS-03 | P0 | 生产主链通过，长窗故障演练待补 | SSE 首字、idle、总超时、finish reason、断流续答和“已输出后不重试”回归；本轮真实快速/思考首字约 763/1466ms，均 `stop`。 |
| DS-04 | P0 | 既有机制与本地回归通过，待生产故障演练 | 401/402/422 不重试；429/500/503 有界抖动重试和跨供应商降级；错误体、正文和密钥不得入日志。 |
| DS-05 | P0 | 生产完成，真实重复长前缀基准待补 | `stream_options.include_usage=true`；读取 DeepSeek `prompt_cache_hit_tokens`；按接入时官方人民币价格形成调用成本快照；本轮两条调用均为 provider usage。 |
| DS-06 | P0 | 生产完成 | 内部用户 ID 经独立密钥 HMAC 派生为不可逆、无个人信息且符合字符约束的 `user_id`；部署自动生成独立密钥并注入，日志敏感模式扫描为 0。 |
| DS-07 | P1 | 待实施 | Thinking Tool Calls 的持久多步循环；工具轮必须保存/回传 `reasoning_content`；工具权限、幂等、审计、重启恢复与循环上限。 |
| DS-08 | P1 | 模型 JSON Planner 首切片已生产上线；完整工具 Planner 未完成 | Flash JSON 模型调用、严格 JSON/Zod、DAG/总预算、证据链和最终人工 review 门已接入持久研究计划；服务端 authority canonicalization 精确恢复 objective/唯一 chat_text deliverable、平台+用户约束及用户来源要求，不让模型扩大权限或来源。每次调用 25 秒、有界重试，显式 fallback 有独立来源标识且配置/认证错误不得伪装成功；UI 可见 Planner 来源。Thinking Tool Calls、多步工具循环、动态重规划、检查点与工具副作用恢复仍属于 DS-07/后续切片，不把本项写成完整工具 Planner。 |
| DS-09 | P1 | 观测与看板本地完成，策略/生产基准待实施 | 已读取并持久化 provider usage/cache hit/cost snapshot，管理端按总输入派生 cache miss 与命中率；已修复缓存 token 同时按普通输入价和缓存价重复估算的问题。待补稳定前缀策略及按用户/项目隔离后的真实重复长前缀基准；不自行伪造缓存开关。 |
| DS-10 | P1 | 待实施 | Beta strict tools 独立 feature flag，使用 `/beta`；覆盖官方 JSON Schema 子集，不影响稳定主通道。 |
| DS-11 | P1 | 定向证据包首切片已生产上线；1M/长窗策略仍进行中 | 不可变 context packet 已按精确计划版本、当前解析代、token 预算、每来源上限与 selected/rejected 理由组包，Agent 只读选中证据；解析代切换/来源撤权后包失效且正文不可见。仍坚持分层摘要/RAG，禁止把整个 corpus 塞进单次请求；1M 真实长窗、动态压缩、稳定前缀/缓存与千万字生产 SLO 待后续证明。 |
| DS-12 | P1 | 待实施 | 周期性 `/models`、弃用、价格、并发与能力审计；禁止自动加入未获负责人授权的付费模型。 |
| DS-13 | P0 | 生产主链完成，真实长窗故障演练待补 | 官方空行和 SSE `: keep-alive` 只算连接活动，不当正文/坏 JSON；正文、隐藏思考、finish reason、usage-only 和无换行尾帧分别处理；空流/仅思考/仅坏帧不再冒充成功，失败原因只记录安全计数。快速/思考真实 SSE 均通过，仍需 staging 验证长等待、idle/总超时与代理窗口。 |
| DS-14 | P1 | 待实施 | 余额与成本运维：发布前安全查询余额、低余额告警、峰谷价格版本化快照；不得每次问答都查余额，也不得把余额接口错误正文暴露给用户。 |
| DS-15 | P1 | 兼容性实验，未进入主链 | Flash Responses API 单独做会话状态、SSE、工具、usage、取消和幂等契约测试；未通过前不替换稳定 Chat Completions。 |
| DS-16 | P2 | 按需启用 | Anthropic-compatible API 只服务明确的 Claude 客户端兼容需求；不得让同一会话在两套协议间静默切换。 |
| DS-17 | P2 | 按需启用 | FIM/前缀续写只用于未来的代码文本补全或受控续写，保持独立 Beta 开关；当前论文问答不需要。 |
| DS-18 | P0 | 生产完成 | `deepseek-v4-pro` 快速/深度思考通道注册、显式 thinking 契约、usage 与成本快照；只允许手选，不进入自动降级。公网选择器、真实流式正文和隐藏思考隔离均已验收。 |

## 官方能力映射

- [思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode)：快速/研究双模式、`reasoning_content`、工具轮上下文规则。
- [Tool Calls](https://api-docs.deepseek.com/zh-cn/guides/tool_calls)：普通与思考工具调用、Beta strict schema。
- [JSON Output](https://api-docs.deepseek.com/zh-cn/guides/json_mode/)：合法 JSON、空内容与输出截断边界。
- [限速与隔离](https://api-docs.deepseek.com/zh-cn/quick_start/rate_limit)：账号并发、429、`user_id` 隔离。
- [上下文缓存](https://api-docs.deepseek.com/zh-cn/guides/kv_cache)：默认启用，按 usage 观测命中。
- [错误码](https://api-docs.deepseek.com/zh-cn/quick_start/error_codes/)：400/401/402/422/429/500/503 分类。
- [模型与价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)：上下文、输出、计价和并发均属于可变事实，发布前复核。
- [Responses API](https://api-docs.deepseek.com/zh-cn/guides/responses_api/)：仅进入隔离兼容性实验，不作为当前主链的无风险替代品。

## Skills

仓库以 `skills/` 作为可版本化源，避免个人工作区或服务器重装后丢失；安装副本不得成为唯一真相。

- `integrate-deepseek-v4`：官方 API/模型/模式/流式/JSON/Tools/缓存/隔离和错误分类，附不泄密真实探针。
- `operate-deepseek-production`：部署、容器重建、公共入口验收、故障分层定位、回滚和二次落盘。
- `orchestrate-deepseek-research`：科研计划契约、持久 DAG、thinking tool loop、长文献上下文、证据与人机审批。

此前个人 Skill `/Users/ai4s/.codex/skills/integrate-deepseek-v4` 仍可用；本批将在审批通道恢复后从仓库源同步安装三个 Skill。所有 Skill 只固化流程与门禁，不复制整站文档、不携带密钥，也不自动启用付费模型或 Beta 能力。

## 配置取舍

| 场景 | 模型/模式 | 主要配置 | 当前决策 |
|---|---|---|---|
| 普通问答、短改写 | Flash 非思考 | `thinking=disabled`，低 TTFT，流式 usage | 稳定主链 |
| 研究计划、矛盾核验 | Flash 思考 | `thinking=enabled`，显式 effort，更大首字预算 | 稳定入口，需生产验收 |
| 高难度论文研究、长文档任务 | Pro 快速/思考 | 稳定别名 `deepseek-v4-pro`，显式 thinking，价格快照 | 负责人手动选择；禁止自动兜底 |
| Planner/内部结构 | Flash JSON Output | json 指令+固定示例、严格 Zod/DAG/预算/人工终点、authority canonicalization、25 秒单次上限与有界恢复 | 模型 JSON Planner 首切片已进入生产；工具循环与动态重规划未完成 |
| 工具化研究 | Flash Thinking Tools | 保存/回传 reasoning、权限/幂等/检查点/轮数上限 | P1，不能复用当前一次性工具调用冒充完成 |
| 多文献长上下文 | 分层摘要+RAG+Flash | 当前解析代、三层摘要、定向证据包、节点预算、cache usage | 三层摘要+可解释 packet 首版已上线；长窗/动态压缩仍属 P1，不整库入 prompt |
| Responses/Anthropic/FIM | 隔离实验 | 独立 feature flag、协议契约和回滚 | 不进入当前主链 |

## 2026-08-06 首次生产验收与 2026-08-08 二次验收

- 上线源码基线：`c0a12ac`；当时使用临时公网测试环境，地址不纳入交付材料。
- 新镜像：backend `sha256:ff46dc4444ad9c00f822ec58d050f7346fe9d4d97e5f6f50cdcff2ecb117cfa1`；frontend `sha256:6fefe2bda12dfbee2b6de46038938286152c3588ac163d8c5c68bcef93afad9b`。
- 六服务运行：MySQL、Redis、SearXNG、backend、ingestion-worker、frontend；`/api-health/ready` 返回 database connected、model reachable、search reachable、breaker closed。
- 公网基础验收 8/8：入口、用户登录、期刊/资源、真实 AI、SSE 增长、二级路由刷新、就绪探针、模型选择器。
- DeepSeek 专项 2/2：快速和深度思考均可见、可选、真实流式完成。生产台账两条均命中 `deepseek-v4-flash`、provider usage、finish reason `stop`；快速 TTFT 763ms、思考 TTFT 1466ms，思考模式记录 65 reasoning tokens。
- 三角色和管理端 2/2：用户 `121212`、专家 `expert`、管理员 `admin` 均可登录；管理端显示 DeepSeek 逐模型首字、Token、成本、缓存命中/未命中和熔断正常。
- 最近 20 分钟后端日志对密钥、Authorization、`reasoning_content`、provider user ID、raw provider、prompt/answer 模式匹配为 0。
- 公网验收额外发现“比较系统综述与叙述性综述”被误判为深度调研，以及纯中文主题允许无关英文权威来源的 P1。已增加失败样例并修复，34/34 专项测试通过；提交 `09f08fe` 已于 2026-08-08 二次部署，公网验收⑳真实调用通过并明确排除无关 genome/population/spatial-omics 内容。
- 二次部署回滚版本 `20260808T121341Z`；backend `sha256:cddf43b7c061b9ded4e532bd0fb39fddbd53721a1cee5e6c44671ec4460f466d`，frontend `sha256:74e33760703193598df451966b8bf79928c65dad523cbef44b47ccec92e13306`。公网专项⑯～⑳ 5/5、完整套件 20/20，均为零重试通过；六服务、63 张表、19 条迁移、963 种期刊和 ready 探针全部正常。
- 负责人询问的 `deepseek-v4-pro-0807` 未出现在生产账户 `/models`；实际开放的是稳定别名 `deepseek-v4-pro`。最小真实请求 HTTP 200 后，提交 `ff487ef` 注册 Pro 快速/思考入口并修复供应商前缀导致 Flash 成本可能误记为零的问题；Pro 明确禁止进入自动降级。
- 首次发布暴露同名镜像标签下 frontend 未被 Compose 重建，旧 Nginx 缓存失效 backend 私网 IP 并造成 502；自动回滚成功。提交 `9bf7d3a` 将 backend、worker、frontend 固化为强制重建的同一发布单元并加入工程门禁，第二次发布完整通过。
- Pro 上线回滚版本 `20260808T131245Z`；backend `sha256:e45152dfb01653c4ebbb7b6f816b5eed6b9a6b9c2ebfac68383341beff0eee4b`，frontend `sha256:6b14c4d2b9c4481812cc0cbef22fd916a1f32dc3c506a529ff1890c6d04d0158`。Pro 专项 2/2、管理端复核 7/7、完整公网套件 22/22 均零重试通过；六服务、63 张表、19 条迁移、963 种期刊和 database/model/search ready 全部正常。

## 2026-08-10 B3 / DS-08 模型 JSON Planner 生产证据

- 源码基线为提交 `544c8b8`。Planner 使用 `deepseek-v4-flash` 的 JSON 模式生成结构化研究计划：响应先经严格 JSON 与 strict Zod，再经 DAG、节点/总预算、retrieve→draft→人工 review 证据路径及“所有终点必须是人工 review”策略。服务端随后以 authority canonicalization 精确覆盖用户授权的 objective、唯一 `chat_text` 交付物及 title，补齐并约束平台+用户 constraints、顶层 sources 和 retrieve 的用户 source requirements；模型不能决定 actor、项目、文稿、来源快照或放宽执行权限。
- 模型调用每次上限为 25 秒并执行有界重试。只有显式 `model_with_fallback` 才能转入确定性计划，fallback 的 source、prompt version 与失败类别单独持久化并在 UI 可见；模型/密钥配置错误和 401/403 认证错误不得被 fallback 掩盖。生产验收不接受 fallback 作为模型成功的假绿。
- 生产专项 2/2 通过：真实科研计划 API 与数据库读取的不可变 plan v1 均确认 `modelAlias=deepseek-v4-flash`、`modelMode=json`、`plannerSource=model`、`promptVersion=research-plan-model-json-v1`，没有接受 fallback。公共生产套件最终 24/24 零重试，六服务健康；生产数据库为 25 条迁移、68 张表，迁移 0024 同时把项目/run/node/command 的研究计划血缘固化为数据库约束。
- 本批 backend 与 ingestion-worker 受控异常类别计数为 0。SearXNG 出现 2 条外部引擎 traceback，但双检索返回非空；Nginx/Redis 的通用 `5xx` 正则命中属于日志格式文本误命中，不作为真实 HTTP 5xx。该观察窗口只证明本批运行状态，不替代长期告警和故障注入。
- DS-08 当前完成的是“模型 JSON 结构化 Planner”切片，不包含 Thinking Tool Calls、持久多工具轮、动态重规划、节点级检查点、工具权限/幂等和重启恢复；这些仍由 DS-07 及后续 Agent 执行器任务承接，不能据本节宣称完整 Claude/Codex 式工具 Planner 已完成。
