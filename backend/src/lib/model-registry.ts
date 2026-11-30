// 可选模型注册表。
//
// 安全前提：**前端只能传这里的 id，绝不能传接口地址或密钥**。
// 如果让前端直接指定 endpoint，等于把服务端变成任意 HTTP 代理，
// 攻击者可以借它探测内网；密钥更不能下发到浏览器。
//
// 模型可以来自云端或目标环境的本地 OpenAI-compatible 服务；本平台统一通过服务端 API 调用。
// 实测数据（4 道代表性题目：常识、学科方法、结构化大纲、抗注入）见下方备注。

import type { LLMTransportDialect } from "./llm-provider-transport.js";

export interface ModelOption {
  /** 前端传的标识，只能是这些值 */
  id: string;
  /** 给用户看的名字 */
  label: string;
  /** 一句话说明它适合什么，供界面提示 */
  hint: string;
  /** API 供应商（内部用：决定用哪个密钥、故障时按它整体禁用） */
  provider: string;
  /** 模型训练商（对外用：选项卡的一级分组，如 Qwen / GLM / DeepSeek） */
  family: string;
  baseUrl: string;
  model: string;
  /** 密钥取自哪个环境变量 */
  apiKeyEnv: string;
  /** HTTP 与流式事件方言；业务链不得再从 provider/model 名字猜协议。 */
  transport: LLMTransportDialect;
  /** 推理型模型会先输出思考过程，需要更大的输出预算 */
  reasoning: boolean;
  /** 兼容端点支持流尾 usage 时，由服务端显式打开，前端不能覆盖。 */
  includeStreamUsage?: boolean;
  /** 供应商支持时显式控制思考模式；未设置则保持其兼容默认值。 */
  thinkingMode?: "enabled" | "disabled";
  reasoningEffort?: "high" | "max";
  /** 是否允许在用户未指定模型时进入普通问答自动降级链 */
  autoFallback?: boolean;
  /** 主备顺序，越小越优先 */
  priority: number;
}

const SF = "https://api.siliconflow.cn/v1";
const SF_KEY = "SILICONFLOW_API_KEY";
const DEEPSEEK = "https://api.deepseek.com";
const DEEPSEEK_KEY = "DEEPSEEK_API_KEY";

const TRANSPORTS = new Set<LLMTransportDialect>([
  "openai_chat_completions",
  "openai_responses",
  "anthropic_messages"
]);

function transportFromEnvironment(
  value: string | undefined,
  environmentName: string,
  inferred: LLMTransportDialect
): LLMTransportDialect {
  const normalized = value?.trim();
  if (!normalized) return inferred;
  if (!TRANSPORTS.has(normalized as LLMTransportDialect)) {
    throw new Error(`${environmentName} 配置不合法；仅支持 openai_chat_completions、openai_responses、anthropic_messages`);
  }
  return normalized as LLMTransportDialect;
}

function enabledFromEnvironment(name: string): boolean {
  return process.env[name]?.trim().toLowerCase() === "true";
}

function safeConfiguredUrl(raw: string | undefined): { baseUrl: string; url: URL } | undefined {
  const baseUrl = raw?.trim().replace(/\/+$/, "");
  if (!baseUrl) return undefined;
  try {
    const url = new URL(baseUrl);
    if (!(url.protocol === "http:" || url.protocol === "https:")) return undefined;
    return { baseUrl, url };
  } catch {
    return undefined;
  }
}

function configuredClaudeOption(): ModelOption | undefined {
  const configuredUrl = safeConfiguredUrl(process.env.CLAUDE_BASE_URL);
  const model = process.env.CLAUDE_MODEL?.trim();
  const apiKey = process.env.CLAUDE_API_KEY?.trim();
  if (!configuredUrl || !model || !apiKey) return undefined;
  const inferred = configuredUrl.url.hostname === "api.anthropic.com"
    ? "anthropic_messages" as const
    : "openai_chat_completions" as const;
  const transport = transportFromEnvironment(process.env.CLAUDE_TRANSPORT, "CLAUDE_TRANSPORT", inferred);
  return {
    id: "claude-configured",
    family: process.env.CLAUDE_FAMILY?.trim() || "Claude",
    label: process.env.CLAUDE_LABEL?.trim() || "Claude",
    hint: process.env.CLAUDE_HINT?.trim() || "由学校配置的 Claude 模型通道",
    provider: transport === "anthropic_messages" ? "Anthropic" : "Claude 兼容中转",
    baseUrl: configuredUrl.baseUrl,
    model,
    apiKeyEnv: "CLAUDE_API_KEY",
    transport,
    reasoning: process.env.CLAUDE_REASONING === "true",
    includeStreamUsage: transport === "openai_chat_completions"
      && enabledFromEnvironment("CLAUDE_INCLUDE_STREAM_USAGE"),
    autoFallback: false,
    priority: 20
  };
}

function configuredOpenAIOption(): ModelOption | undefined {
  const configuredUrl = safeConfiguredUrl(process.env.OPENAI_BASE_URL);
  const model = process.env.OPENAI_MODEL?.trim();
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!configuredUrl || !model || !apiKey) return undefined;
  const inferred = configuredUrl.url.hostname === "api.openai.com"
    ? "openai_responses" as const
    : "openai_chat_completions" as const;
  const transport = transportFromEnvironment(process.env.OPENAI_TRANSPORT, "OPENAI_TRANSPORT", inferred);
  return {
    id: "openai-configured",
    family: process.env.OPENAI_FAMILY?.trim() || "OpenAI",
    label: process.env.OPENAI_LABEL?.trim() || "ChatGPT",
    hint: process.env.OPENAI_HINT?.trim() || "由学校配置的 OpenAI 模型通道",
    provider: transport === "openai_responses" ? "OpenAI" : "OpenAI 兼容中转",
    baseUrl: configuredUrl.baseUrl,
    model,
    apiKeyEnv: "OPENAI_API_KEY",
    transport,
    reasoning: process.env.OPENAI_REASONING === "true",
    includeStreamUsage: transport === "openai_chat_completions"
      && enabledFromEnvironment("OPENAI_INCLUDE_STREAM_USAGE"),
    autoFallback: false,
    priority: 21
  };
}

/**
 * 甲方 OpenAI 兼容通道由部署环境声明，不写进源码注册表。
 * 前端仍然只能提交固定 id；端点、模型名和密钥全部来自服务端环境变量，
 * 因而不会把后端变成任意地址代理，也无需为每个甲方重新构建一版代码。
 */
function customerModelOption(): ModelOption | undefined {
  const baseUrl = process.env.CUSTOM_LLM_BASE_URL?.trim().replace(/\/+$/, "");
  const model = process.env.CUSTOM_LLM_MODEL?.trim();
  const apiKey = process.env.CUSTOM_LLM_API_KEY?.trim();
  if (!baseUrl || !model || !apiKey) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (!(["http:", "https:"] as string[]).includes(parsed.protocol)) return undefined;
  return {
    id: "customer-openai",
    family: process.env.CUSTOM_LLM_FAMILY?.trim() || "校方模型",
    label: process.env.CUSTOM_LLM_LABEL?.trim() || "校方智能体模型",
    hint: process.env.CUSTOM_LLM_HINT?.trim() || "由学校提供的科研智能体模型服务",
    provider: "甲方 OpenAI 兼容接口",
    baseUrl,
    model,
    apiKeyEnv: "CUSTOM_LLM_API_KEY",
    transport: transportFromEnvironment(
      process.env.CUSTOM_LLM_TRANSPORT,
      "CUSTOM_LLM_TRANSPORT",
      "openai_chat_completions"
    ),
    reasoning: process.env.CUSTOM_LLM_REASONING === "true",
    includeStreamUsage: enabledFromEnvironment("CUSTOM_LLM_INCLUDE_STREAM_USAGE"),
    autoFallback: false,
    priority: -1
  };
}

// 免费模型需经过逐个真实调用验证；负责人明确指定的自定义通道也必须先完成
// 不泄密的真实非流式与流式连通验收，再由部署配置决定是否作为默认对话模型。
// 排除只返回思考过程而正文为空的兼容入口，以及任何未经负责人授权的付费模型。
// 新增模型只要在这里加一条即可，前台选项卡会自动出现。

// 新增模型只需在这里加一条，前台选项卡会自动出现（按 provider 自动分成二级标签）。
//
// 判断某个免费模型能不能加：负责人先确认额度，再做一次真实调用；返回 402 就不能按免费入口加入。
// 能正常返回正文的才加。不要按参数量猜——免费与否由服务商的计费策略决定，与大小无关。
//
// 当前状态（实测）：
//   智谱 glm-4-flash        可用
//   硅基流动指定模型        2026-08-02 使用负责人密钥真实调用返回 HTTP 200
//
// 未配置密钥的服务商不会出现在选项卡里（见 availableModels），
// 所以硅基流动的条目保留着——那边余额一恢复就自动回到界面上。

// ⚠️⚠️ 硬性规定：静态注册表只能放负责人书面确认过的免费模型，或负责人明确指定的付费模型。
// 静态付费模型必须 autoFallback=false 并记录价格快照；自定义通道没有可靠单价时保持 unknown。
//
// 真实代价：我曾自行搜索加入 Qwen3-14B、Qwen2.5-14B、混元 A13B 三个模型，
// 以为它们免费。实际是付费模型，调用直接消耗了负责人账户的信用额度，
// 把账户用到欠费——结果连本来免费的 GLM-4-9B / Qwen2.5-7B / DeepSeek-R1-8B
// 也一并被服务商锁住（欠费状态下免费模型同样不可调用）。
// 这不是服务商的问题，是擅自添加未经确认的模型造成的。
//
// 新增模型的唯一正确流程：
//   1. 负责人确认免费额度，或明确授权按量计费模型与用途；
//   2. 负责人把模型 ID 明确交给开发；
//   3. 才写进下面的 REGISTRY，并在 ALLOWLIST 里登记。
// 下方的 ALLOWLIST 是运行时兜底：不在名单里的模型 ID 一律拒绝调用。
//
// 教训：我曾自行搜索加入 Qwen3-14B、Qwen2.5-14B、混元 A13B，
// 结果那几个不在免费范围内，用户一选就报额度用尽，还连带把好模型也搞挂
// （当时熔断器是全局的）。判断某个模型是否免费不能靠参数量猜、也不能靠我探测——
// 得由项目负责人在服务商控制台确认后告知。
//
// 当前清单来源：
//   硅基流动八个普通聊天入口 —— 负责人核验过，确认免费：
//     THUDM/GLM-4-9B-0414
//     Qwen/Qwen2.5-7B-Instruct
//     deepseek-ai/DeepSeek-R1-0528-Qwen3-8B
//     Qwen/Qwen3-8B
//     tencent/Hunyuan-MT-7B
//     THUDM/GLM-Z1-9B-0414
//     deepseek-ai/DeepSeek-OCR
//     PaddlePaddle/PaddleOCR-VL-1.5
//   智谱两个 —— glm-4-flash（实测可用）、glm-4.7-flash（官方文档标注免费）
//     https://docs.bigmodel.cn/cn/guide/models/free/glm-4.7-flash
const REGISTRY: ModelOption[] = [
  {
    id: "glm-4-9b", family: "GLM", label: "GLM-4-9B", hint: "综合表现较好，日常提问推荐",
    provider: "硅基流动", baseUrl: SF, model: "THUDM/GLM-4-9B-0414",
    apiKeyEnv: SF_KEY, transport: "openai_chat_completions", reasoning: false, priority: 3
  },
  {
    id: "qwen-7b", family: "Qwen", label: "Qwen2.5-7B", hint: "响应较快",
    provider: "硅基流动", baseUrl: SF, model: "Qwen/Qwen2.5-7B-Instruct",
    apiKeyEnv: SF_KEY, transport: "openai_chat_completions", reasoning: false, priority: 2
  },
  {
    id: "qwen3-8b", family: "Qwen", label: "Qwen3-8B", hint: "先推理再作答，适合复杂学术问题",
    provider: "硅基流动", baseUrl: SF, model: "Qwen/Qwen3-8B",
    apiKeyEnv: SF_KEY, transport: "openai_chat_completions", reasoning: true, priority: 4
  },
  {
    id: "hunyuan-mt-7b", family: "Hunyuan", label: "Hunyuan-MT-7B", hint: "翻译专用，适合学术文本多语种互译",
    provider: "硅基流动", baseUrl: SF, model: "tencent/Hunyuan-MT-7B",
    apiKeyEnv: SF_KEY, transport: "openai_chat_completions", reasoning: false, autoFallback: false, priority: 5
  },
  {
    id: "glm-z1-9b", family: "GLM", label: "GLM-Z1-9B", hint: "推理型模型，适合分析与复杂任务",
    provider: "硅基流动", baseUrl: SF, model: "THUDM/GLM-Z1-9B-0414",
    apiKeyEnv: SF_KEY, transport: "openai_chat_completions", reasoning: true, priority: 5
  },
  {
    id: "deepseek-ocr", family: "DeepSeek", label: "DeepSeek-OCR", hint: "当前可用于文本问答，后续接入图像识别专用能力",
    provider: "硅基流动", baseUrl: SF, model: "deepseek-ai/DeepSeek-OCR",
    apiKeyEnv: SF_KEY, transport: "openai_chat_completions", reasoning: false, autoFallback: false, priority: 6
  },
  {
    id: "paddleocr-vl-1.5", family: "PaddleOCR", label: "PaddleOCR-VL-1.5", hint: "当前可手动选择，后续接入文档图像识别专用能力",
    provider: "硅基流动", baseUrl: SF, model: "PaddlePaddle/PaddleOCR-VL-1.5",
    apiKeyEnv: SF_KEY, transport: "openai_chat_completions", reasoning: false, autoFallback: false, priority: 6
  },
  {
    id: "glm-4-flash", family: "GLM", label: "GLM-4-Flash", hint: "回答简洁，响应快",
    provider: "智谱", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-flash",
    apiKeyEnv: "LLM_API_KEY", transport: "openai_chat_completions", reasoning: false, priority: 0
  },
  {
    id: "glm-4.7-flash", family: "GLM", label: "GLM-4.7-Flash", hint: "20 万字上下文，先推理再作答",
    provider: "智谱", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.7-flash",
    // 推理型：先输出思考再输出正文，输出预算要放大，否则正文是空的
    apiKeyEnv: "LLM_API_KEY", transport: "openai_chat_completions", reasoning: true, priority: 4
  },
  {
    id: "deepseek-v4-flash", family: "DeepSeek", label: "DeepSeek-V4-Flash", hint: "响应快，综合表现好",
    provider: "DeepSeek 官方", baseUrl: DEEPSEEK, model: "deepseek-v4-flash",
    apiKeyEnv: DEEPSEEK_KEY, transport: "openai_chat_completions", reasoning: false, thinkingMode: "disabled",
    includeStreamUsage: true, priority: 1
  },
  {
    id: "deepseek-v4-flash-thinking", family: "DeepSeek", label: "DeepSeek-V4-Flash 深度思考", hint: "适合复杂推理与研究规划，首字等待更久",
    provider: "DeepSeek 官方", baseUrl: DEEPSEEK, model: "deepseek-v4-flash",
    apiKeyEnv: DEEPSEEK_KEY, transport: "openai_chat_completions", reasoning: true, thinkingMode: "enabled", reasoningEffort: "max",
    includeStreamUsage: true,
    autoFallback: false, priority: 4
  },
  {
    id: "deepseek-v4-pro", family: "DeepSeek", label: "DeepSeek-V4-Pro", hint: "适合高难度论文研究与长文档任务",
    provider: "DeepSeek 官方", baseUrl: DEEPSEEK, model: "deepseek-v4-pro",
    apiKeyEnv: DEEPSEEK_KEY, transport: "openai_chat_completions", reasoning: false, thinkingMode: "disabled",
    includeStreamUsage: true,
    // Pro 为负责人明确要求加入的按量计费模型，只允许手动选择，禁止普通问答自动降级时静默产生费用。
    autoFallback: false, priority: 2
  },
  {
    id: "deepseek-v4-pro-thinking", family: "DeepSeek", label: "DeepSeek-V4-Pro 深度思考", hint: "适合复杂研究规划与高难度证据综合，首字等待更久",
    provider: "DeepSeek 官方", baseUrl: DEEPSEEK, model: "deepseek-v4-pro",
    apiKeyEnv: DEEPSEEK_KEY, transport: "openai_chat_completions", reasoning: true, thinkingMode: "enabled", reasoningEffort: "max",
    includeStreamUsage: true,
    autoFallback: false, priority: 4
  },
  {
    id: "deepseek-r1", family: "DeepSeek", label: "DeepSeek-R1-8B", hint: "先推理再作答，适合复杂问题，等待较久",
    provider: "硅基流动", baseUrl: SF, model: "deepseek-ai/DeepSeek-R1-0528-Qwen3-8B",
    apiKeyEnv: SF_KEY, transport: "openai_chat_completions", reasoning: true, priority: 4
  }
];

/** 配好密钥的全部模型 */
export function listedModels(): ModelOption[] {
  const customer = customerModelOption();
  const claude = configuredClaudeOption();
  const openai = configuredOpenAIOption();
  return [
    ...(customer ? [customer] : []),
    ...(claude ? [claude] : []),
    ...(openai ? [openai] : []),
    ...REGISTRY
  ]
    .filter((option) => Boolean(process.env[option.apiKeyEnv]?.trim()))
    .sort((a, b) => a.priority - b.priority);
}

/** 可调用的模型。凡配了密钥的一律列出——
 *  能不能用交给真实调用去回答，不由本地探测预判。
 *  之前用探测结果给模型置灰，结果把实际可用的模型也挡掉了，是错的。 */
export function availableModels(): ModelOption[] {
  return listedModels();
}

/** 供前端展示：不含接口地址与密钥字段 */
export function publicModelList() {
  // 只下发用户需要知道的：叫什么、适合什么、出自哪个模型家族（用于一级分组）。
  // 分组按「模型训练商」（Qwen / GLM / DeepSeek）而不是 API 供应商——
  // 用户认的是模型本身，供应商是我们的采购路径，属于内部信息。
  // 接口地址、密钥、是否免费、成本档位都属于内部信息，不出现在前台。
  return listedModels().map((option) => ({
    id: option.id,
    label: option.label,
    hint: option.hint,
    group: option.family
  }));
}

/**
 * 运维成本快照。免费入口为 0；负责人明确授权的官方付费模型按接入时币种与官方价格记录。
 * 单价随每次调用写入台账；未来若加入付费模型，必须在这里返回当时的真实单价，
 * 不能用“当前价格”回算历史，也不能从前端或环境变量接收任意价格。
 */
export function pricingSnapshotForModel(modelName: string | null) {
  if (!modelName) return null;
  // 运维台账保存为“供应商/原始模型 ID”。官方 DeepSeek 只有一个斜杠，
  // SiliconFlow 的原始模型 ID 自身也含斜杠，不能用斜杠数量猜边界；应以注册表后缀精确解析。
  const registered = REGISTRY.find((option) => modelName === option.model || modelName.endsWith(`/${option.model}`));
  if (!registered) return null;
  const normalized = registered.model;
  if (normalized === "deepseek-v4-flash") {
    return {
      currency: "CNY" as const,
      inputMicrosPerMillion: 1_000_000,
      outputMicrosPerMillion: 2_000_000,
      cacheReadMicrosPerMillion: 20_000,
      cacheWriteMicrosPerMillion: 0,
      source: "deepseek_official_pricing_2026-08-05",
      capturedAt: new Date().toISOString()
    };
  }
  if (normalized === "deepseek-v4-pro") {
    return {
      currency: "CNY" as const,
      inputMicrosPerMillion: 3_000_000,
      outputMicrosPerMillion: 6_000_000,
      cacheReadMicrosPerMillion: 25_000,
      cacheWriteMicrosPerMillion: 0,
      source: "deepseek_official_pricing_2026-08-08",
      capturedAt: new Date().toISOString()
    };
  }
  return {
    currency: "CNY" as const,
    inputMicrosPerMillion: 0,
    outputMicrosPerMillion: 0,
    cacheReadMicrosPerMillion: 0,
    cacheWriteMicrosPerMillion: 0,
    source: "owner_confirmed_free_registry",
    capturedAt: new Date().toISOString()
  };
}

// 运行时白名单：即使有人往 REGISTRY 里加了没确认过/未授权计费的模型，
// 只要不在这个名单里就不会被真正调用。防的是"手滑加进去就花钱"。
const ALLOWLIST = new Set([
  "deepseek-v4-flash",              // 负责人 2026-08-02 提供，已实测返回正文
  "deepseek-v4-pro",                // 负责人 2026-08-08 明确要求加入，官方账户实测 HTTP 200
  "THUDM/GLM-4-9B-0414",
  "Qwen/Qwen2.5-7B-Instruct",
  "deepseek-ai/DeepSeek-R1-0528-Qwen3-8B",
  "Qwen/Qwen3-8B",
  "tencent/Hunyuan-MT-7B",
  "THUDM/GLM-Z1-9B-0414",
  "deepseek-ai/DeepSeek-OCR",
  "PaddlePaddle/PaddleOCR-VL-1.5",
  "glm-4-flash",
  "glm-4.7-flash"
]);

export function assertModelAllowed(option: ModelOption): void {
  const configured = [customerModelOption(), configuredClaudeOption(), configuredOpenAIOption()]
    .find((candidate) => candidate?.id === option.id);
  if (configured) {
    if (
      option.baseUrl === configured.baseUrl &&
      option.model === configured.model &&
      option.apiKeyEnv === configured.apiKeyEnv &&
      option.transport === configured.transport
    ) return;
    throw new Error("校方模型配置与服务端部署契约不一致，已阻止调用。");
  }
  if (!ALLOWLIST.has(option.model)) {
    throw new Error(`模型「${option.model}」不在负责人已确认的调用名单内，已阻止调用。`);
  }
}

export function findModel(id: string | undefined): ModelOption | undefined {
  if (!id) return undefined;
  return availableModels().find((option) => option.id === id);
}

/** 仅解析可在用户未明确选模型时进入普通问答自动路由的模型。 */
export function automaticModel(id: string | undefined): ModelOption | undefined {
  const option = findModel(id);
  return option && !option.reasoning && option.autoFallback !== false ? option : undefined;
}

/**
 * Read a server-owned registry descriptor without treating key availability as part of its identity.
 *
 * Feature-specific configuration validators use this to bind persisted provenance and disclosure
 * copy to the exact endpoint/model/key slot that the runtime adapter will later use. The returned
 * clone prevents callers from mutating the process-wide registry entry.
 */
export function registeredModel(id: string | undefined): Readonly<ModelOption> | undefined {
  if (!id) return undefined;
  const option = [customerModelOption(), configuredClaudeOption(), configuredOpenAIOption(), ...REGISTRY]
    .find((candidate) => candidate?.id === id);
  return option ? Object.freeze({ ...option }) : undefined;
}

/** 默认模型：优先级最高、已配密钥且允许自动路由的普通模型。 */
export function defaultModel(): ModelOption | undefined {
  return availableModels().find((option) => !option.reasoning && option.autoFallback !== false);
}

/**
 * 降级链：从指定模型往后排，供某个模型限流或故障时依次尝试。
 * 推理型模型不放进自动降级链——它慢得多，用户没主动选就不该被静默切过去。
 */
export function fallbackChain(preferred?: ModelOption): ModelOption[] {
  const pool = availableModels().filter((option) => !option.reasoning && option.autoFallback !== false);
  if (!preferred || preferred.reasoning || preferred.autoFallback === false) return pool.slice(0, 3);
  const others = pool.filter((option) => option.id !== preferred.id);
  // 自动请求最多尝试三个不同通道。每个坏通道都有独立首字超时；无限拉长链条
  // 会把“高可用”变成用户等待一分钟以上，失去降级意义。
  return [preferred, ...others].slice(0, 3);
}

export function resolveApiKey(option: ModelOption): string | undefined {
  return process.env[option.apiKeyEnv]?.trim();
}
