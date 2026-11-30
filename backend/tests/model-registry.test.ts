// 模型注册表的单元测试（被测代码：src/lib/model-registry.ts）。
// 两条安全底线：
//   1. ALLOWLIST 是最后一道闸——不在负责人确认的免费/明确授权付费名单里的模型一律拒绝调用
//      （付费模型还必须禁止自动降级，避免静默产生费用）；
//   2. 前端只能看到 id/label/hint/group，接口地址与密钥环境变量名绝不下发。
// 运行方式：npm test。

import { test } from "node:test";
import assert from "node:assert/strict";

// Always use fixtures, including when callers explicitly disable real keys with empty values.
// This file only inspects the registry; it never calls a model provider.
process.env.SILICONFLOW_API_KEY = "test-placeholder";
process.env.LLM_API_KEY = "test-placeholder";
process.env.DEEPSEEK_API_KEY = "test-placeholder";

const {
  assertModelAllowed,
  publicModelList,
  findModel,
  automaticModel,
  defaultModel,
  fallbackChain,
  pricingSnapshotForModel
} = await import("../src/lib/model-registry.ts");

test("ALLOWLIST 拒绝未登记的模型 ID", () => {
  // 模拟有人往 REGISTRY 里"手滑"加了一个没确认过免费的模型
  const rogue = {
    id: "rogue", label: "未确认模型", hint: "", provider: "测试", family: "测试",
    baseUrl: "https://example.com/v1", model: "some-vendor/Expensive-Model-72B",
    apiKeyEnv: "LLM_API_KEY", transport: "openai_chat_completions", reasoning: false, priority: 99
  };
  assert.throws(() => assertModelAllowed(rogue), /不在负责人已确认的调用名单/);
});

test("ALLOWLIST 放行已登记的模型（glm-4-flash）", () => {
  const option = findModel("glm-4-flash");
  assert.ok(option, "glm-4-flash 应在注册表中且密钥已配置");
  assert.doesNotThrow(() => assertModelAllowed(option));
});

test("Claude Opus 5 复用甲方兼容通道且仅由完整服务端环境配置生成", () => {
  process.env.CUSTOM_LLM_BASE_URL = "https://main.weiye.xyz/v1/";
  process.env.CUSTOM_LLM_MODEL = "claude-opus-5";
  process.env.CUSTOM_LLM_API_KEY = "customer-placeholder";
  process.env.CUSTOM_LLM_LABEL = "Claude Opus 5";
  process.env.CUSTOM_LLM_REASONING = "false";
  delete process.env.CUSTOM_LLM_INCLUDE_STREAM_USAGE;
  const option = findModel("customer-openai");
  assert.ok(option);
  assert.equal(option.baseUrl, "https://main.weiye.xyz/v1");
  assert.equal(option.model, "claude-opus-5");
  assert.equal(option.apiKeyEnv, "CUSTOM_LLM_API_KEY");
  assert.equal(option.transport, "openai_chat_completions");
  assert.equal(option.includeStreamUsage, false,
    "第三方兼容端点不得默认附加可能不受支持的 stream_options");
  process.env.CUSTOM_LLM_INCLUDE_STREAM_USAGE = "true";
  assert.equal(findModel("customer-openai")?.includeStreamUsage, true,
    "只有服务端完成真实兼容验收后才能显式打开流尾 usage");
  assert.equal(option.reasoning, false, "兼容端点未声明 reasoning_content 时不能冒充显式思考流");
  assert.equal(pricingSnapshotForModel("甲方 OpenAI 兼容接口/claude-opus-5"), null,
    "第三方通道未提供可靠价格时必须保持未知，不能冒充免费或人民币");
  assert.equal(automaticModel("customer-openai"), undefined,
    "负责人指定通道仍需手动选择，不能因配置完成就进入普通问答自动路由");
  assert.notEqual(defaultModel()?.id, "customer-openai");
  assert.doesNotThrow(() => assertModelAllowed(option));
  assert.deepEqual(
    Object.keys(publicModelList().find((entry) => entry.id === "customer-openai")!).sort(),
    ["group", "hint", "id", "label"]
  );
  delete process.env.CUSTOM_LLM_BASE_URL;
  delete process.env.CUSTOM_LLM_MODEL;
  delete process.env.CUSTOM_LLM_API_KEY;
  delete process.env.CUSTOM_LLM_LABEL;
  delete process.env.CUSTOM_LLM_REASONING;
  delete process.env.CUSTOM_LLM_INCLUDE_STREAM_USAGE;
});

test("独立 Claude 三元组按官方主机选择 Messages，中转保持 Chat Completions", () => {
  const previous = {
    key: process.env.CLAUDE_API_KEY,
    baseUrl: process.env.CLAUDE_BASE_URL,
    model: process.env.CLAUDE_MODEL,
    transport: process.env.CLAUDE_TRANSPORT,
    includeStreamUsage: process.env.CLAUDE_INCLUDE_STREAM_USAGE
  };
  try {
    process.env.CLAUDE_API_KEY = "claude-test-placeholder";
    process.env.CLAUDE_MODEL = "claude-test-snapshot";
    process.env.CLAUDE_BASE_URL = "https://api.anthropic.com/v1";
    delete process.env.CLAUDE_TRANSPORT;
    const official = findModel("claude-configured");
    assert.ok(official);
    assert.equal(official.transport, "anthropic_messages");
    assert.equal(official.apiKeyEnv, "CLAUDE_API_KEY");
    assert.equal(official.autoFallback, false);
    assert.doesNotThrow(() => assertModelAllowed(official));
    assert.equal(pricingSnapshotForModel(`Anthropic/${official.model}`), null);

    process.env.CLAUDE_BASE_URL = "https://claude-relay.example.invalid/v1";
    delete process.env.CLAUDE_INCLUDE_STREAM_USAGE;
    const relay = findModel("claude-configured");
    assert.equal(relay?.transport, "openai_chat_completions");
    assert.equal(relay?.includeStreamUsage, false);
    process.env.CLAUDE_INCLUDE_STREAM_USAGE = "true";
    assert.equal(findModel("claude-configured")?.includeStreamUsage, true);
  } finally {
    if (previous.key === undefined) delete process.env.CLAUDE_API_KEY; else process.env.CLAUDE_API_KEY = previous.key;
    if (previous.baseUrl === undefined) delete process.env.CLAUDE_BASE_URL; else process.env.CLAUDE_BASE_URL = previous.baseUrl;
    if (previous.model === undefined) delete process.env.CLAUDE_MODEL; else process.env.CLAUDE_MODEL = previous.model;
    if (previous.transport === undefined) delete process.env.CLAUDE_TRANSPORT; else process.env.CLAUDE_TRANSPORT = previous.transport;
    if (previous.includeStreamUsage === undefined) delete process.env.CLAUDE_INCLUDE_STREAM_USAGE; else process.env.CLAUDE_INCLUDE_STREAM_USAGE = previous.includeStreamUsage;
  }
});

test("独立 OpenAI 三元组按官方主机选择 Responses，中转保持 Chat Completions", () => {
  const previous = {
    key: process.env.OPENAI_API_KEY,
    baseUrl: process.env.OPENAI_BASE_URL,
    model: process.env.OPENAI_MODEL,
    transport: process.env.OPENAI_TRANSPORT,
    includeStreamUsage: process.env.OPENAI_INCLUDE_STREAM_USAGE
  };
  try {
    process.env.OPENAI_API_KEY = "openai-test-placeholder";
    process.env.OPENAI_MODEL = "gpt-test-snapshot";
    process.env.OPENAI_BASE_URL = "https://api.openai.com/v1";
    delete process.env.OPENAI_TRANSPORT;
    const official = findModel("openai-configured");
    assert.ok(official);
    assert.equal(official.transport, "openai_responses");
    assert.equal(official.apiKeyEnv, "OPENAI_API_KEY");
    assert.equal(official.autoFallback, false);
    assert.doesNotThrow(() => assertModelAllowed(official));
    assert.equal(pricingSnapshotForModel(`OpenAI/${official.model}`), null,
      "动态模型没有可信价格快照时必须保持 unknown，不能记 0");

    process.env.OPENAI_BASE_URL = "https://openai-relay.example.invalid/v1";
    delete process.env.OPENAI_INCLUDE_STREAM_USAGE;
    const relay = findModel("openai-configured");
    assert.equal(relay?.transport, "openai_chat_completions");
    assert.equal(relay?.includeStreamUsage, false);
    process.env.OPENAI_INCLUDE_STREAM_USAGE = "true";
    assert.equal(findModel("openai-configured")?.includeStreamUsage, true);
  } finally {
    if (previous.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous.key;
    if (previous.baseUrl === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = previous.baseUrl;
    if (previous.model === undefined) delete process.env.OPENAI_MODEL; else process.env.OPENAI_MODEL = previous.model;
    if (previous.transport === undefined) delete process.env.OPENAI_TRANSPORT; else process.env.OPENAI_TRANSPORT = previous.transport;
    if (previous.includeStreamUsage === undefined) delete process.env.OPENAI_INCLUDE_STREAM_USAGE; else process.env.OPENAI_INCLUDE_STREAM_USAGE = previous.includeStreamUsage;
  }
});

test("unsupported transport 在配置层显式拒绝，不静默伪装兼容协议", () => {
  const previous = {
    key: process.env.OPENAI_API_KEY,
    baseUrl: process.env.OPENAI_BASE_URL,
    model: process.env.OPENAI_MODEL,
    transport: process.env.OPENAI_TRANSPORT
  };
  try {
    process.env.OPENAI_API_KEY = "openai-test-placeholder";
    process.env.OPENAI_BASE_URL = "https://openai-relay.example.invalid/v1";
    process.env.OPENAI_MODEL = "gpt-test-snapshot";
    process.env.OPENAI_TRANSPORT = "some_unknown_dialect";
    assert.throws(() => findModel("openai-configured"), /OPENAI_TRANSPORT/);
  } finally {
    if (previous.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous.key;
    if (previous.baseUrl === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = previous.baseUrl;
    if (previous.model === undefined) delete process.env.OPENAI_MODEL; else process.env.OPENAI_MODEL = previous.model;
    if (previous.transport === undefined) delete process.env.OPENAI_TRANSPORT; else process.env.OPENAI_TRANSPORT = previous.transport;
  }
});

test("甲方通道缺少任一配置或使用非 HTTP 协议时不进入模型选择器", () => {
  process.env.CUSTOM_LLM_BASE_URL = "file:///etc/passwd";
  process.env.CUSTOM_LLM_MODEL = "unsafe";
  process.env.CUSTOM_LLM_API_KEY = "customer-placeholder";
  assert.equal(findModel("customer-openai"), undefined);
  delete process.env.CUSTOM_LLM_BASE_URL;
  delete process.env.CUSTOM_LLM_MODEL;
  delete process.env.CUSTOM_LLM_API_KEY;
});

test("负责人指定的普通聊天模型均已登记并通过白名单", () => {
  for (const id of ["deepseek-r1", "qwen3-8b", "hunyuan-mt-7b", "glm-z1-9b", "deepseek-ocr", "paddleocr-vl-1.5"]) {
    const option = findModel(id);
    assert.ok(option, `${id} 应出现在模型注册表`);
    assert.doesNotThrow(() => assertModelAllowed(option));
  }
});

test("DeepSeek V4 Flash 使用官方端点并区分快速与深度思考配置", () => {
  const fast = findModel("deepseek-v4-flash");
  const thinking = findModel("deepseek-v4-flash-thinking");
  assert.equal(fast?.provider, "DeepSeek 官方");
  assert.equal(fast?.baseUrl, "https://api.deepseek.com");
  assert.equal(fast?.apiKeyEnv, "DEEPSEEK_API_KEY");
  assert.equal(fast?.thinkingMode, "disabled");
  assert.equal(thinking?.thinkingMode, "enabled");
  assert.equal(thinking?.reasoningEffort, "max");
  assert.equal(fast?.includeStreamUsage, true);
  assert.equal(thinking?.includeStreamUsage, true);
  assert.doesNotThrow(() => assertModelAllowed(fast!));
  assert.doesNotThrow(() => assertModelAllowed(thinking!));
  assert.equal(
    pricingSnapshotForModel("DeepSeek 官方/deepseek-v4-flash")?.inputMicrosPerMillion,
    1_000_000,
    "供应商/模型格式必须仍命中官方 Flash 价格，不能误记为免费"
  );
});

test("DeepSeek V4 Pro 使用稳定别名并提供手选快速与深度思考配置", () => {
  const fast = findModel("deepseek-v4-pro");
  const thinking = findModel("deepseek-v4-pro-thinking");
  for (const option of [fast, thinking]) {
    assert.equal(option?.provider, "DeepSeek 官方");
    assert.equal(option?.baseUrl, "https://api.deepseek.com");
    assert.equal(option?.model, "deepseek-v4-pro", "不得虚构未由 /models 返回的 0807 后缀");
    assert.equal(option?.apiKeyEnv, "DEEPSEEK_API_KEY");
    assert.equal(option?.autoFallback, false, "Pro 不能被普通问答静默自动选中并产生费用");
    assert.equal(option?.includeStreamUsage, true, "官方已验收通道显式启用流尾 usage");
    assert.doesNotThrow(() => assertModelAllowed(option!));
  }
  assert.equal(fast?.thinkingMode, "disabled");
  assert.equal(thinking?.thinkingMode, "enabled");
  assert.equal(thinking?.reasoningEffort, "max");
  const pricing = pricingSnapshotForModel("DeepSeek 官方/deepseek-v4-pro");
  assert.deepEqual({
    input: pricing?.inputMicrosPerMillion,
    output: pricing?.outputMicrosPerMillion,
    cacheRead: pricing?.cacheReadMicrosPerMillion,
    source: pricing?.source
  }, {
    input: 3_000_000,
    output: 6_000_000,
    cacheRead: 25_000,
    source: "deepseek_official_pricing_2026-08-08"
  });
});

test("publicModelList 不泄漏 baseUrl / apiKeyEnv / model / provider 字段", () => {
  const list = publicModelList();
  assert.ok(list.length > 0, "至少应有一个模型对外可见");
  for (const entry of list) {
    // 白名单式断言：对外只允许这四个字段，多一个都算泄漏
    assert.deepEqual(
      Object.keys(entry).sort(),
      ["group", "hint", "id", "label"],
      `条目 ${JSON.stringify(entry)} 含有不该下发的字段`
    );
  }
});

test("findModel 对未知 id 与空 id 返回 undefined", () => {
  assert.equal(findModel("gpt-4o"), undefined, "未登记的 id 不应被解析");
  assert.equal(findModel(undefined), undefined);
});

test("默认模型优先选择低首字延迟的 glm-4-flash", () => {
  const fallback = defaultModel();
  assert.ok(fallback);
  assert.equal(fallback.id, "glm-4-flash");
});

test("自动降级链不包含推理型模型，且首选模型排第一", () => {
  const preferred = findModel("glm-4-flash");
  assert.ok(preferred);
  const chain = fallbackChain(preferred);
  assert.equal(chain[0]?.id, "glm-4-flash", "用户选中的模型应最先尝试");
  // 推理型（deepseek-r1、glm-4.7-flash）慢得多，用户没主动选就不该被静默切过去
  assert.ok(
    chain.every((option) => !option.reasoning),
    "降级链里出现了推理型模型"
  );
  assert.ok(!chain.some((option) => option.id === "hunyuan-mt-7b"), "翻译专用模型不应接管普通问答降级");
  assert.ok(!chain.some((option) => option.id === "deepseek-ocr" || option.id === "paddleocr-vl-1.5"), "OCR 模型不应接管普通问答降级");
  assert.ok(!chain.some((option) => option.id.startsWith("deepseek-v4-pro")), "按量计费的 Pro 不应接管普通问答降级");
  assert.ok(chain.length <= 3, "自动故障转移必须有界，不能串行耗尽全部供应商");
});

test("autoFallback=false 的手选模型不能通过默认值进入自动路由", () => {
  const previous = {
    baseUrl: process.env.CUSTOM_LLM_BASE_URL,
    model: process.env.CUSTOM_LLM_MODEL,
    key: process.env.CUSTOM_LLM_API_KEY
  };
  try {
    process.env.CUSTOM_LLM_BASE_URL = "https://manual-only.example.invalid/v1";
    process.env.CUSTOM_LLM_MODEL = "manual-only-model";
    process.env.CUSTOM_LLM_API_KEY = "manual-only-placeholder";
    const manual = findModel("customer-openai");
    assert.ok(manual);
    assert.equal(manual.autoFallback, false);
    assert.equal(automaticModel(manual.id), undefined);
    assert.ok(!fallbackChain(manual).some((option) => option.id === manual.id));
  } finally {
    if (previous.baseUrl === undefined) delete process.env.CUSTOM_LLM_BASE_URL; else process.env.CUSTOM_LLM_BASE_URL = previous.baseUrl;
    if (previous.model === undefined) delete process.env.CUSTOM_LLM_MODEL; else process.env.CUSTOM_LLM_MODEL = previous.model;
    if (previous.key === undefined) delete process.env.CUSTOM_LLM_API_KEY; else process.env.CUSTOM_LLM_API_KEY = previous.key;
  }
});

test("本地 OpenAI-compatible 服务可以作为固定手选通道", () => {
  const previous = {
    baseUrl: process.env.CUSTOM_LLM_BASE_URL,
    model: process.env.CUSTOM_LLM_MODEL,
    key: process.env.CUSTOM_LLM_API_KEY
  };
  try {
    process.env.CUSTOM_LLM_BASE_URL = "http://127.0.0.1:8000/v1";
    process.env.CUSTOM_LLM_MODEL = "local-research-model";
    process.env.CUSTOM_LLM_API_KEY = "local-service-placeholder";
    const local = findModel("customer-openai");
    assert.ok(local);
    assert.equal(local.baseUrl, "http://127.0.0.1:8000/v1");
    assert.equal(local.model, "local-research-model");
    assert.equal(local.autoFallback, false);
  } finally {
    if (previous.baseUrl === undefined) delete process.env.CUSTOM_LLM_BASE_URL; else process.env.CUSTOM_LLM_BASE_URL = previous.baseUrl;
    if (previous.model === undefined) delete process.env.CUSTOM_LLM_MODEL; else process.env.CUSTOM_LLM_MODEL = previous.model;
    if (previous.key === undefined) delete process.env.CUSTOM_LLM_API_KEY; else process.env.CUSTOM_LLM_API_KEY = previous.key;
  }
});
