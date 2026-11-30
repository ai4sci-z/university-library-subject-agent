# AI 与检索评测

项目保留两条互不替代的评测链：

1. `backend/samples/eval/golden-set.jsonl` + `npm run eval`：现有聊天/RAG 模型在线回归，适合比较模型与提示词变化。
2. `backend/samples/eval/research-agent/`：面向论文工作的科研智能体契约，覆盖多轮、计划、证据、长语料、Artifact、Word、图片输入、代码文本、恢复与安全。

## 科研智能体契约

- `manifest.json` 固定 dataset/schema/model/prompt/skill/judge/tools/parser 版本，并规定 80–120 条专家金标目标。
- `cases.jsonl` 每条记录能力、任务类型、多轮输入、合成 fixture、证据级别、产物/代码/恢复/ACL 预期及 evaluator。
- `research-eval-run.v2` 固定运行快照：每条结果必须带 case 版本、可复算指标/阈值、失败码、run/claim/evidence/source/artifact/model-call 追踪、延迟、token 和成本。门禁不信任调用方上报的 `passed`，会重新计算指标并核对用例声明；缺题、重复题、版本漂移、证据/产物追踪缺失或任一失败均阻断发布。
- 当前 maturity 为 `seed`：32 条契约种子用于驱动实现和防止 schema 漂移，不代表已经完成 80–120 条专家金标，也不代表系统已通过对应能力。
- 10 万、100 万、1000 万字符 fixture 由确定性生成器创建，包含事实、冲突、方法和尾部检索锚点；生成物写入忽略目录，不提交大文件。真实摄取到产品知识库和规模查询仍是 P0-00 后续工作。
- `corpus-generation-baseline.json` 保存生成器的字符数、分片数、SHA-256 和落盘吞吐。这里的吞吐只衡量 fixture 生成，不得替代产品摄取/向量化/查询性能。

本地静态校验：

```bash
npm run eval:research:validate --workspace=library-subject-agent-api
node --import tsx --test backend/tests/research-eval-contract.test.ts
```

生成一个合成规模语料（命令拒绝覆盖已有输出）：

```bash
npm run eval:research:corpus --workspace=library-subject-agent-api -- \
  --fixture synthetic-multi-document-10m-v1 \
  --out /tmp/research-eval-corpora
```

## 评分口径

- 规则：schema、必需/禁止行为、年份、代码语法、DOCX 包结构、权限与副作用。
- 检索：Recall@k、MRR、权威来源率和来源层级准确率。
- 证据：claim coverage、citation entailment、unsupported claim rate、摘要忠实度和冲突保留。
- 写作：与被测模型不同家族的 Judge，固定 rubric，A/B 与 B/A 双顺序 pairwise；至少 20% 专家抽检。
- 运行：摄取吞吐、查询 P50/P95、token/费用、恢复成功率、重复副作用、峰值内存。

评测集禁止生产业务数据、真实密钥和可识别个人信息；当前语料 fixture 必须是合成数据。任何模型、Prompt、Skill、工具、解析器或 Planner 变更，都必须保存完整版本束和失败 run/source 定位信息。
