# 解耦、适配层与模型迁移

## 一、三层耦合（回答一切"换模型要改多少"的起点）

| 层 | 内容 | 能否解耦 |
|---|---|---|
| 传输层 | HTTP 端点、鉴权头、SDK 差异、流式事件格式 | 完全可以 |
| 语义层 | 消息结构、角色、工具调用格式、停止原因、多模态编码 | 大部分可以（有泄漏，见第四节） |
| **行为层** | 指令遵循强度、格式稳定性、拒答倾向、工具选择偏好、推理深度 | **完全不能** |

行为层不是接口差异，是模型能力和性格差异，只能靠评测和调优应对。这是"业务效果不存在完全解耦"的根本原因。

## 二、统一中间表示（IR）

抽象层的核心是定义自己的消息结构，而不是照抄任何一家的格式。

```
Message {
  role: system | user | assistant | tool
  blocks: Block[]
}

Block =
  | Text     { text }
  | Image    { data, mime }
  | Document { data, mime }
  | Thinking { text, signature? }
  | ToolUse  { id, name, input }
  | ToolResult { tool_use_id, content, is_error }
```

**content 必须是 block 数组而不是字符串。**多模态、工具调用、思维链都无法用纯字符串表达。一开始定义成 `content: string` 的项目，后面接图片和工具调用时会被迫大改——评审早期项目时这是值得提前提醒的一点。

流式事件同样统一，各厂商适配器负责翻译：

```
StreamEvent =
  | MessageStart  { model, request_id }
  | TextDelta     { text }
  | ThinkingDelta { text }
  | ToolUseStart  { id, name }
  | ToolUseDelta  { partial_json }
  | BlockStop
  | MessageStop   { stop_reason, usage }
  | Error         { category, retryable, raw }
```

`usage` 统一成 `{input, output, cache_read, cache_write, reasoning}` 五字段，缺失填 0，否则成本核算代码会写满 if-else。

## 三、能力声明（capability declaration）

适配器自报能力，上层据此降级，而不是硬编码 `if provider == "xxx"`：

```
capabilities: {
  native_json_schema: bool
  parallel_tool_calls: bool
  prompt_caching: "explicit" | "automatic" | "none"
  vision / pdf_input / reasoning: bool
  max_context: int
  supports_system_role: bool
  supports_assistant_prefill: bool
}
```

上层写成：`if caps.native_json_schema: 用原生约束 else: prompt 引导 + 校验重试`。

## 四、适配层一定会泄漏的地方

**统一抽象必然有泄漏；更糟的是过度抽象会丢掉模型特有的成本和能力优势。**

| 泄漏点 | 差异 | 抽象掉的代价 |
|---|---|---|
| 缓存机制 | 显式断点 vs 自动前缀缓存；最小长度、TTL、计费倍率都不同 | 白扔一个数量级的成本优化 |
| 推理型模型 | thinking token 单独计费；显式 CoT 指令可能失效甚至有害；采样参数可能不可用；thinking 内容多轮是否回传各家不同 | 参数无效或报错，成本估算错误 |
| stop reason 语义 | 长度截断 / 工具调用 / 停止序列 / 内容拦截的表达不一致 | 无法区分"被截断"和"正常结束"，续写逻辑失效 |
| 结构化输出 | 原生 schema 约束（解码期强制）vs 仅 prompt 引导 | 强模型的原生能力被拉低到最弱模型水平 |
| 并行工具调用 | 有的一次返回多个 tool_use，有的只能串行；是否支持强制调用某工具 | 延迟成倍增加 |
| 多模态编码 | base64/URL 传法、尺寸限制、token 计量；PDF 原生支持还是要自己转图 | 要么用不了，要么成本算错 |
| system role | 独立顶层参数 vs messages 里的一条 | 消息构造逻辑分叉 |
| assistant prefill | 是否允许以 assistant 消息结尾强制续写 | 一种强力格式控制手段丢失 |
| 限流口径 | RPM / TPM / 并发数 / 是否区分输入输出 | 限流器算法要按厂商定制 |

**正确做法：统一路径 + 逃生舱。**

```
Request {
  // 统一字段，覆盖 80% 场景
  messages, tools, max_tokens, temperature, ...

  // 逃生舱：透传厂商特有参数
  provider_extra: {
    "anthropic": { cache_control_hints: [...], thinking: {...} },
    ...
  }
}
```

为了抽象的纯洁性放弃 prompt caching 这类硬收益，是典型的过度设计。逃生舱让抽象看起来"不干净"，但它保住的是真金白银——评审时如果看到有人正在为了"纯洁"砍掉 caching，明确指出这一点。

## 五、强耦合反例清单（出现即为抽象失败）

- 直接访问厂商响应结构：`resp.choices[0].message.content`、`resp.content[0].text`
- 硬编码模型名字符串散落各处
- 判断 `finish_reason == "length"` 这类厂商特有枚举
- prompt 里写死某家模型才认的特殊标记
- 直接依赖某家的 function calling schema 方言
- 在业务层处理 429 重试（应在适配层统一做）

可以用 lint 规则或 CI 检查拦截厂商 SDK 类型在业务层出现。

## 六、换模型：哪些能省，哪些不能

| 类别 | 需要重做 | 说明 |
|---|---|---|
| HTTP / SDK 调用代码 | ❌ | 新增一个适配器 |
| 前端交互、渲染 | ❌ | 与底层无关 |
| 会话存储、消息架构 | ❌ | 不受影响 |
| 检索管线（chunk/rerank/hybrid） | ❌ | 与 LLM 无关（但与 embedding 强相关） |
| 可观测埋点 | ❌ | 字段已统一 |
| 限流、重试、熔断 | ⚠️ 微调 | 错误码映射重写，退避参数可能要调 |
| **提示词** | ✅ 必须重做 | 指令遵循能力、对长 prompt 敏感度差异大 |
| **输出格式约束** | ✅ 必须调整 | 弱模型需冗长约束，强模型冗余约束反而干扰 |
| **工具描述** | ✅ 必须重调 | 工具描述本质就是 prompt |
| **Agent 循环稳定性** | ✅ 全量重测 | 工具选择准确率、参数正确率、终止判断差异巨大 |
| **采样参数** | ✅ 重调 | 最优 temperature 不同；推理型模型可能不支持 |
| **缓存断点位置** | ✅ 重设 | 缓存机制不同 |
| **成本模型与限流配额** | ✅ 重算 | 单价、tokenizer、输出长度都不同 |
| **业务效果** | ✅ 全量回归 | 必须跑评测集 |

## 七、迁移标准流程

```
1. 接入适配器 → 冒烟测试（能跑通即可）
2. 用现有 prompt 直接跑金标集 → 拿到 baseline（大概率下降，正常，不要因此否定新模型）
3. 分析失败模式并归类：格式错 / 拒答 / 事实错 / 工具用错 / 过于啰嗦
4. 针对性调 prompt，一次只改一个变量
5. 重跑评测，新旧模型逐条 diff
6. 成本 / 延迟 / 稳定性对比（P50/P95/P99）
7. 影子流量：线上真实请求双跑，新模型结果只落库不出口
8. 灰度 1% → 10% → 50% → 100%，每级观察线上指标
9. 保留一键回滚开关，回滚必须包含 prompt 版本
```

第 9 步是高频翻车点：**模型和 prompt 是一对，必须成对回滚。**只滚模型不滚 prompt，效果可能比两者都不滚还差。

第 2 步也要提前给用户打预防针：baseline 下降是正常现象，不代表新模型更差，代表现有 prompt 是针对旧模型调的。

## 八、版本治理

- **禁用 `latest` 类别名**。供应商静默更新导致效果无声漂移：没改任何代码，某天线上效果就变了且无法归因。锁 snapshot 版本。
- **监控 deprecation 公告**，主动迁移而非等报错。
- **Prompt 即代码**：进版本库、走 code review、有唯一版本 ID、**运行时写进 trace**（这样任何线上 badcase 都能追溯到当时用的哪版 prompt）、与评测结果绑定。
- **单一变量原则**：一次只改一个东西（模型 / prompt / 检索参数 / 温度）。同时改两个，效果变化无法归因。

## 九、发布策略

| 方式 | 做法 | 适用 |
|---|---|---|
| 影子流量 | 真实请求同时打给新模型，结果只落库对比不返回用户 | **最早发现问题，用户零风险，只付双倍 token 成本** |
| 金丝雀 | 1% 流量走新版本 | 验证真实用户反馈 |
| A/B | 分流对比业务指标 | 需要足够样本量和统计检验 |
| 灰度放量 | 1% → 10% → 50% → 100% | 标准发布路径 |

**影子流量优于 A/B**：A/B 已经把新版本暴露给真实用户，出问题时用户已受影响；影子流量在零用户影响的前提下拿到真实分布下的对比数据，代价只是多付一份 token 钱。多数团队没想到这个选项，值得主动提。
