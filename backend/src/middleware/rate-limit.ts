import type { Context, Next } from "hono";
import { addressHash, clientAddress } from "../lib/client-address.js";
import { consumeRateLimit } from "../lib/distributed-rate-limit.js";

// 按来源地址限流：生产通过 Redis 共享计数，多实例扩容后策略仍然一致；
// Redis 短暂不可用时由底层自动降级到本机计数，避免基础设施抖动拖垮全站。
function clientKey(c: Context): string {
  // 只存地址哈希，Redis key 和日志中都不保留可直接定位个人的原始地址。
  return addressHash(clientAddress(c.req.raw.headers)) ?? "unknown";
}

export function rateLimit(options: {
  scope: "trpc" | "ai" | "research-upload" | "research-word-import" | "research-image-upload";
  windowMs: number;
  max: number;
}) {
  return async (c: Context, next: Next) => {
    // 识别不到来源 IP（本机直连、自动化测试）时不限流；生产 Nginx 会覆盖写入规范内部头。
    if (clientKey(c) === "unknown") return next();
    const decision = await consumeRateLimit(`${options.scope}:ip:${clientKey(c)}`, options.max, options.windowMs);
    c.header("x-ratelimit-remaining", String(decision.remaining));
    if (!decision.allowed) {
      c.header("retry-after", String(decision.retryAfterSeconds));
      return c.json({ ok: false, message: "请求过于频繁，请稍后再试。" }, 429);
    }
    await next();
  };
}
