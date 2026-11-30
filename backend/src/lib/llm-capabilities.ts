// 模型能力声明与探测。
//
// 目的：上层只说「我需要模型自己选工具」，由这里决定走原生工具调用还是退回规则匹配，
// 而不是在业务代码里写 if (模型 === "某某") 这种硬编码——那样每换一个模型都要改业务。
//
// 探测结果按「接口地址 + 模型名」缓存，避免每次提问都多打一次探测请求。

export interface ModelCapabilities {
  /** 支持 OpenAI tools 协议（模型自己决定调用哪个工具、传什么参数） */
  nativeToolCalls: boolean;
  /** 支持 response_format 强制 JSON 输出 */
  nativeJsonMode: boolean;
  /** 探测是否已完成。未完成时上层一律走保守路径 */
  probed: boolean;
}

const CONSERVATIVE: ModelCapabilities = { nativeToolCalls: false, nativeJsonMode: false, probed: false };
const cache = new Map<string, ModelCapabilities>();

// 能力探测只能测出「接口支持 tools 协议」，测不出「模型会不会用」。
// 实测：qwen2.5:0.5b 的接口支持 tools，但对「门罗主义」这类提问会硬选专家库，
// 把无关条目塞进回答。因此默认走规则匹配，确认模型够强后再用 LLM_TOOL_PLANNING=model 打开。
export function modelDrivenToolPlanningEnabled(): boolean {
  return (process.env.LLM_TOOL_PLANNING ?? "rule").trim() === "model";
}

// 允许运维直接指定，跳过探测（例如内网模型探测请求被拦截时）
function fromEnv(): Partial<ModelCapabilities> {
  const declared = process.env.LLM_CAPABILITIES?.trim();
  if (!declared) return {};
  return {
    nativeToolCalls: declared.includes("tools"),
    nativeJsonMode: declared.includes("json")
  };
}

/**
 * 探测模型是否支持工具调用：发一个极小的请求，带一个假工具，看是否报错。
 * 不支持的服务通常返回 400；支持的会正常返回（无论它是否真的选择调用）。
 */
export async function detectCapabilities(
  endpoint: string, apiKey: string, modelName: string
): Promise<ModelCapabilities> {
  const key = `${endpoint}::${modelName}`;
  const cached = cache.get(key);
  if (cached) return cached;

  const override = fromEnv();
  if (override.nativeToolCalls !== undefined) {
    const declared: ModelCapabilities = {
      nativeToolCalls: Boolean(override.nativeToolCalls),
      nativeJsonMode: Boolean(override.nativeJsonMode),
      probed: true
    };
    cache.set(key, declared);
    return declared;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(`${endpoint}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
      body: JSON.stringify({
        model: modelName,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
        tools: [{
          type: "function",
          function: { name: "ping", description: "探测用", parameters: { type: "object", properties: {} } }
        }]
      })
    });
    const capabilities: ModelCapabilities = {
      nativeToolCalls: response.ok,
      nativeJsonMode: response.ok,
      probed: true
    };
    cache.set(key, capabilities);
    return capabilities;
  } catch {
    // 探测失败一律按不支持处理：宁可走规则路径，也不要让正式提问因为工具参数报错
    const fallback = { ...CONSERVATIVE, probed: true };
    cache.set(key, fallback);
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export function resetCapabilityCache() {
  cache.clear();
}
