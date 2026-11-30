export interface OpenAICompatibleStreamPayload {
  id?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
    cache_write_tokens?: number;
  };
  choices?: {
    delta?: { content?: string; reasoning_content?: string };
    finish_reason?: string | null;
  }[];
}

export type OpenAISseLine =
  | { kind: "ignore" }
  | { kind: "done" }
  | { kind: "malformed" }
  | { kind: "data"; payload: OpenAICompatibleStreamPayload };

export type OpenAISseCompletion =
  | { ok: true }
  | { ok: false; safeReason: string };

/**
 * 解析 OpenAI-compatible SSE 单行。DeepSeek 长等待期间会发送 `: keep-alive`
 * 注释；它与空行、event/id/retry 元数据都属于连接活动，不是正文或坏 JSON。
 */
export function parseOpenAISseLine(line: string): OpenAISseLine {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(":")) return { kind: "ignore" };
  if (!trimmed.startsWith("data:")) return { kind: "ignore" };
  const data = trimmed.slice(5).trim();
  if (!data) return { kind: "ignore" };
  if (data === "[DONE]") return { kind: "done" };
  try {
    const payload = JSON.parse(data) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { kind: "malformed" };
    return { kind: "data", payload: payload as OpenAICompatibleStreamPayload };
  } catch {
    return { kind: "malformed" };
  }
}

/** 空流、只有思考或只有坏帧都不能冒充成功；原因只含计数，不包含供应商正文。 */
export function validateOpenAISseCompletion(sawAnswerContent: boolean, malformedFrames: number): OpenAISseCompletion {
  if (sawAnswerContent) return { ok: true };
  const safeCount = Math.max(0, Math.min(10_000, Math.round(Number.isFinite(malformedFrames) ? malformedFrames : 0)));
  return { ok: false, safeReason: `empty_stream|malformed_frames=${safeCount}` };
}
