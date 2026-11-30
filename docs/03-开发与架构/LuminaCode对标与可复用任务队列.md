# LuminaCode 对标与可复用任务队列

> 状态：开发期对标队列，不是最终交付包。
>
> 对标基线：LuminaCode `main@106306283e083c2f812cda29a3872c715c0c71cb`（2026-07-26）。
> 原则：只吸收经证据确认且与本项目真缺口对应的机制；不为了“用上对方能力”重复建设。

## 1. 硬边界：不替换甲方技术栈

甲方已确认的 React + TypeScript/Vite 前端、Hono/tRPC/Drizzle 后端、MySQL 8 数据库、Docker/Nginx 部署和 Web 产品形态是强制约束。

因此：

- 不引入 LuminaCode 的 Go 主应用、TypeScript TUI、SQLite/sidecar 作为本项目替代栈。
- 不用本地单用户 `space` 隔离替换项目成员 ACL、BOLA 门禁和 MySQL 复合血缘。
- 不引入 YOLO、无限迭代、无上限 team loop、任意 shell/文件写等与企业科研安全边界冲突的能力。
- 可复用的是数据契约、算法思路、状态机、验收门和测试方法，必须用现有技术栈独立实现。

任何切片如果只能通过替换上述技术栈实现，结论固定为“不采用”，不得以开发便利为理由绕过。

## 2. 源码证据与结论

LuminaCode 的 README 和实现显示它具有 Memory Fabric、可恢复会话、Agent Teams、Skills/MCP 和 benchmark harness。记忆路径是“不可变事件账本 → 语义节点/冲突集 → 可重建多通道索引”；检索实现包含 dense/sparse/FTS、RRF、PPR 和预算化选择。

主要源码证据：

- [README 与能力边界](https://github.com/GongShichen/LuminaCode/blob/106306283e083c2f812cda29a3872c715c0c71cb/README.md)
- [Memory Fabric 数据契约](https://github.com/GongShichen/LuminaCode/blob/106306283e083c2f812cda29a3872c715c0c71cb/memory/schema.go)
- [检索管线](https://github.com/GongShichen/LuminaCode/blob/106306283e083c2f812cda29a3872c715c0c71cb/memory/retrieval_search.go)
- [冲突和忘却治理](https://github.com/GongShichen/LuminaCode/blob/106306283e083c2f812cda29a3872c715c0c71cb/memory/governance.go)
- [Deep Research Team 契约](https://github.com/GongShichen/LuminaCode/blob/106306283e083c2f812cda29a3872c715c0c71cb/.Lumina/TEAM/deep-research/team.yaml)
- [Deep Research 完成政策](https://github.com/GongShichen/LuminaCode/blob/106306283e083c2f812cda29a3872c715c0c71cb/.Lumina/TEAM/deep-research/completion-policy.md)
- [AppRoot 运行时所有权契约](https://github.com/GongShichen/LuminaCode/blob/106306283e083c2f812cda29a3872c715c0c71cb/docs/app-root.md)

审计结论：

- 显著比我们强：跨会话记忆权威账本、可重建派生索引、冲突/有效时间/忘却治理、逐案 benchmark 报告、验收合同与独立 gate。
- 与我们重复或我们已更强：项目 ACL、MySQL 强血缘、worker lease/CAS、不可变计划、人工门、来源撤权、分层摘要、Context Packet、BGE-M3/RRF 检索、Skills/MCP、子任务和会话恢复。
- 不能验证为更强：README 中 LongMemEval-S `83% (415/500)` 是项目自报结果；固定提交中未找到能与该数字完整对账的 dataset hash、运行工件和独立人工抽检报告，不作为我们的验收基准。

## 3. 去重后的任务队列

下列项目是已有权威队列的子切片，不新造一套平行编号。

### P0-00C 科研评测 Runner 与 Agent 可观测报告

目标：把当前评测契约升级为可回放、逐案可对账的正式 runner。

实现范围：

- 每次运行冻结 dataset/case、源码 commit、迁移、模型、prompt/schema/skill 版本和 Context Packet hash。
- 逐案记录 TTFT、总耗时、节点/检索阶段耗时、input/output/cache token、费用、重试/降级和失败分类。
- 输出 claim → evidence → source → artifact trace，不接受执行器自报“完成”。
- 增加 80–120 条专家金标；Judge 使用异家族模型、A/B 与 B/A 双顺序、人工抽检。
- 报告 P50/P90/P95、分能力通过率、上下文占用和 4C8G 资源峰值。

验收：

- 同一 manifest 重放结果可对账，失败案例保留安全的 run/case 血缘。
- benchmark 专用 prompt 不得进入产品 Agent；不得把自评或单次运行写成通用能力。
- 正式验收同轮跑隔离 MySQL、真浏览器、产品等价模型路由和生产 4C8G 报告。

### P1-03B 科研记忆权威账本

目标：在现有 MySQL 和项目 ACL 中建立“原始证据先持久，语义索引可重建”的记忆底座。

实现范围：

- 只管理用户偏好、研究决策、明确纠正、术语约定、未决问题和运行摘要；不复制文献全文，不再建一套 Evidence 系统。
- 每条事件绑定 project/user/session/run/revision 和精确来源区间、checksum、访问/撤权代。
- 事件事务先提交；语义节点、检索索引、节点摘要经 outbox + lease/CAS 异步派生。
- 记录 projection generation/index lag/rebuild checkpoint；记忆只能通过既有 Context Packet 进入 Agent。

验收：

- 同键重放、双 worker、崩溃恢复、索引迟到、删除派生索引后全量重建均不改变权威视图。
- 项目 A/B、成员降权/移除、归档、来源撤销、旧 worker 提交均 fail-closed，且拒绝零副作用。
- DTO/日志/审计不返回原始 prompt、隐藏推理、provider body、密钥或内部 ID。

### P1-03C 证据保真动态压缩与 Context Inspector

目标：在长程任务中压缩上下文，但不丢失科研纠正、主张、证据血缘和人工决策。

实现范围：

- 压缩前冻结 objective、用户纠正、plan version、artifact revision、claim/evidence/source ID 和人工门状态。
- 生成 strict handoff + stable hash，记录 retained/dropped 条目、原因、压缩谱系、token 前后值和证据覆盖率。
- 使用实际模型 tokenizer，不复制 LuminaCode 的 `runes/4` 粗估或“保留首句”编程会话压缩策略。
- UI 展示上下文类别、预算、压缩次数、来源覆盖和选中/淘汰理由，不展示隐藏思维链。

验收：

- 100+ 轮金标同时对比“最近窗口”“无压缩”“科研保真压缩”。
- 必须证明纠错保持率、证据可追溯率、任务恢复率改善，且跨项目泄漏为 0。

### P1-03D 记忆冲突、时间与忘却传播

目标：让后续纠正、时效更新和撤权可解释，而不是静默覆盖。

实现范围：

- 语义节点保存 authority、valid time、supersedes/conflicts 和 `active/superseded/pending_conflict/tombstoned` 状态。
- 权威/时间规则能唯一裁决时服务端确定处理；模糊冲突保持 pending，由人工确认。
- forget/revoke 传播到摘要、语义索引、缓存、Context Packet 和在途 Agent。
- 文献证据保留审计必需的 hash/定位，撤销正文可见性；不套用偏好记忆的直接物理删除。

验收：

- 冲突顺序重放结果稳定，pending 冲突不会以无限定事实进入 context。
- 撤权与 worker/context/run 并发时旧内容不可读、不可重生、不可完成。

### P1-04A Evidence-first 生成—独立评审—修订门

目标：吸收 LuminaCode Deep Research 的验收合同和独立 gate，但首片保持在现有耐久单 Agent DAG 内，不提前引入自由多 Agent 网络。

流程：

`research contract → 来源类别检查 → evidence matrix → generator → 独立 rubric reviewer → patch proposal → 人工接受`

验收：

- 搜索摘要不能作为最终证据；核心主张必须映射到已获取、未撤权的 source/region。
- 缺少契约指定的官方/监管/原始来源时，阻断对应强结论或显式降级。
- Reviewer 只能生成 finding/patch proposal，不能直改 current revision。
- 取消证据、撤权或 base revision 变化后必须重评或冲突，不静默 rebase。
- 模型/节点/循环/并发/费用/墙钟时间全部有硬上限，不采用 `max_iterations: 0` 类无限语义。

### SEC-14B 运行时所有权清单与升级 Doctor

目标：借鉴 AppRoot 的 app/config/data/state/cache 责任分层，把现有容器、env、命名卷、临时状态和回滚资产自动对账。

实现边界：

- 不引入 AppRoot CLI，只在现有 Docker/Compose/一键部署中生成 ownership manifest 和只读 doctor。
- 清单区分镜像可替换资产、env/证书、MySQL/对象卷、临时缓存、心跳/租约和回滚点。
- 发布前 dry-run 检查覆盖/缺失/权限/空间/迁移，发布后用运行容器 image ID、迁移 hash和命名卷完整性对账。

### 安全和供应链吸收项（并入已有队列）

这些不新建 LuminaCode 专用编号，只补强已有项：

- `P0-04`：将“只读工具”与“可读敏感文件”拆开分级；未来真代码执行必须 sandbox 缺失即 fail-closed，无 host fallback/YOLO，并按 project/object capability 授权。
- `P2-04`：Skill/MCP Registry 增加不可变 source/package/image digest、tool capability、egress host 和审批主体；command/args/env/header/cwd/url 任一改变即撤销信任，不自动 clone/install/run 项目配置。
- `SEC-07/09/11/14`：模型与运行资产锁定 revision + size + SHA，先 staging，再做加载/推理 probe，原子发布，失败保留旧版；CI action/容器镜像/外部 MCP 仓库固定 SHA/digest，生成 SBOM/provenance 后才可发布。
- `SEC-02/05`：不引入单一全局 token 或 caller-supplied agent identity；team/A2A/memory/session 仍以当前用户、项目成员和对象血缘授权，外呼前与落库前都重验撤权。

必测边界：敏感文件读取→模型外发、MCP 配置变更/跨项目信任重放、sandbox 不可用、符号链接/路径穿越、provider 错误正文含敏感哨兵、资产 hash/size/revision 篡改、应用 doctor 失败后 app + schema + data 恢复。所有拒绝必须 0 外呼、0 DB/object/event/audit 业务副作用。

## 4. 不立项、不替换的能力

- 不替换检索栈：已有 BGE-M3、关键词/向量双路、RRF、Context Packet 和来源覆盖。PPR/ColBERT 只能在金标证明显著改善后作为局部 reranker，不按 LuminaCode 固定权重照搬。
- 不替换任务运行时：本项目的 MySQL 持久 DAG、lease/CAS、审批、撤权、重试/重规划比导入 snapshot 后把任务统一标记 `interrupted` 更强。
- 不复制 TUI/本地单用户产品形态；可只参考 Context Inspector、工具详情折叠和审批卡的信息层级。
- 不开放科研 Agent 任意 shell、文件写和仓库编辑；代码 Artifact 仍维持“静态验证、未执行、不可声称可运行”边界。
- 不引入无限 team loop、模型自己判定完成或绕过权限的 YOLO 模式。
- 不引入 query bearer token 全权 daemon、任意 provider/MCP URL、项目配置自动执行、明文 session/tool/file 缓存或未固定提交的安装脚本。

## 5. 实施顺序

1. P0-00C：先建可信的金标、逐案 runner 和可观测报告，后续任何“更强”都必须用它证明。
2. P1-04A：在当前已开始的生成—评审—proposal 主线中接入 research contract/evidence gate，不引入自由多 Agent。
3. P1-03B：建记忆权威账本、outbox 和可重建 projection，保持现有 MySQL/ACL/Context Packet。
4. P1-03D：在权威账本上补冲突、有效时间和忘却传播。
5. P1-03C：有金标和记忆账本后再做动态压缩，用 100+ 轮对比证明价值。
6. SEC-14B：可与功能线独立推进，但应在下一批生产部署时纳入发布门。
7. P0-04/P2-04/SEC 吸收项：随对应能力切片同步实现，不为这次对标单独替换鉴权、沙箱、部署或供应链。

## 6. Skill 提炼决定

不新建重复 Skill，而是增强现有 `orchestrate-deepseek-research`：

- 原始记忆证据先持久，语义节点/索引是可重建派生物。
- 记忆必须精确绑定 project/user/source span/revocation generation。
- 冲突保留为显式集合，模糊情况不静默裁决。
- 多阶段/多 Agent 研究必须先持久 acceptance contract，最后以证据化 gate verdict 完成。
- 硬限制代理数、并发、迭代、replan、token、费用和墙钟时间，不采用无限循环。

该 Skill 只保存可复用的工程规则，不复制 LuminaCode 的 Go 代码、team prompt、固定参数或品牌内容。
