/** 最近秩百分位：与监控面板的 P95/P99 口径一致，空样本返回 0。 */
export function percentile(values: number[], quantile: number): number {
  if (!values.length) return 0;
  if (!Number.isFinite(quantile) || quantile < 0 || quantile > 1) {
    throw new RangeError("quantile 必须在 0 到 1 之间");
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(sorted.length * quantile) - 1);
  return Math.round(sorted[index] ?? 0);
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface PricingSnapshot {
  currency: "CNY" | "USD";
  inputMicrosPerMillion: number;
  outputMicrosPerMillion: number;
  cacheReadMicrosPerMillion: number;
  cacheWriteMicrosPerMillion: number;
  source: string;
  capturedAt: string;
}

export interface CacheUsageSnapshot {
  inputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  cacheHitRate: number;
}

/**
 * 供应商的 cache-hit 是总输入 token 的子集。统一在这里钳制异常值，既避免负数，
 * 也避免上游 usage 漂移把管理端命中率显示成 100% 以上。
 */
export function cacheUsageSnapshot(inputTokens: number, cacheReadTokens: number): CacheUsageSnapshot {
  const input = Math.max(0, Math.round(Number.isFinite(inputTokens) ? inputTokens : 0));
  const hit = Math.min(input, Math.max(0, Math.round(Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0)));
  const miss = input - hit;
  return {
    inputTokens: input,
    cacheHitTokens: hit,
    cacheMissTokens: miss,
    cacheHitRate: input ? Math.round((hit / input) * 10_000) / 100 : 0
  };
}

/** 无供应商 usage 时的保守估算，只用于运维趋势，绝不冒充供应商账单。 */
export function estimateTextTokens(text: string): number {
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
  const remainder = text.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, " ").trim();
  const asciiLike = remainder ? Math.ceil(remainder.length / 4) : 0;
  return Math.max(0, Math.ceil(cjk / 1.5) + asciiLike);
}

export function estimateMessageTokens(messages: { role: string; content: string }[]): number {
  return messages.reduce((total, message) => total + 4 + estimateTextTokens(message.content), 2);
}

/** 单价单位是“每百万 token 的货币微单位”，结果仍为货币微单位。 */
export function calculateCostMicros(usage: TokenUsage, pricing: PricingSnapshot): number {
  const cache = cacheUsageSnapshot(usage.inputTokens, usage.cacheReadTokens);
  const outputTokens = Math.max(0, Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0);
  const cacheWriteTokens = Math.max(0, Number.isFinite(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0);
  const weighted = cache.cacheMissTokens * pricing.inputMicrosPerMillion
    + outputTokens * pricing.outputMicrosPerMillion
    + cache.cacheHitTokens * pricing.cacheReadMicrosPerMillion
    + cacheWriteTokens * pricing.cacheWriteMicrosPerMillion;
  return Math.max(0, Math.round(weighted / 1_000_000));
}
