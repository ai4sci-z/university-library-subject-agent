import { createClient, type RedisClientType } from "redis";

export interface CounterStore {
  increment(key: string, windowMs: number): Promise<{ count: number; ttlMs: number }>;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export class MemoryCounterStore implements CounterStore {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  async increment(key: string, windowMs: number) {
    const now = Date.now();
    const current = this.buckets.get(key);
    if (!current || current.resetAt <= now) {
      const next = { count: 1, resetAt: now + windowMs };
      this.buckets.set(key, next);
      return { count: next.count, ttlMs: windowMs };
    }
    current.count += 1;
    return { count: current.count, ttlMs: Math.max(1, current.resetAt - now) };
  }
}

export function createFixedWindowLimiter(store: CounterStore) {
  return async (key: string, limit: number, windowMs: number): Promise<RateLimitDecision> => {
    const bucket = await store.increment(key, windowMs);
    return {
      allowed: bucket.count <= limit,
      remaining: Math.max(0, limit - bucket.count),
      retryAfterSeconds: Math.max(1, Math.ceil(bucket.ttlMs / 1000))
    };
  };
}

class RedisCounterStore implements CounterStore {
  constructor(private readonly client: RedisClientType) {}

  async increment(key: string, windowMs: number) {
    const result = await this.client.eval(
      "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end; return {n,redis.call('PTTL',KEYS[1])}",
      { keys: [key], arguments: [String(windowMs)] }
    ) as [number, number];
    return { count: Number(result[0]), ttlMs: Math.max(1, Number(result[1])) };
  }
}

const memoryFallback = new MemoryCounterStore();
const fallbackLimiter = createFixedWindowLimiter(memoryFallback);
let redisClient: RedisClientType | null = null;
let connectPromise: Promise<unknown> | null = null;

/** 进程内共享 Redis 连接，供限流与 LLM 分布式并发闸门复用。 */
export async function getSharedRedisClient(): Promise<RedisClientType | null> {
  const url = process.env.REDIS_URL?.trim();
  if (!url) return null;
  if (!redisClient) {
    redisClient = createClient({
      url,
      disableOfflineQueue: true,
      socket: {
        connectTimeout: Number(process.env.REDIS_CONNECT_TIMEOUT_MS) || 1_500,
        reconnectStrategy: (retries) => Math.min(100 + retries * 100, 1_000)
      }
    });
    redisClient.on("error", (error) => console.error("[redis] connection error", error instanceof Error ? error.message : error));
  }
  if (!redisClient.isOpen) {
    const connecting = redisClient;
    connectPromise ??= connecting.connect().finally(() => { connectPromise = null; });
    const timeoutMs = Number(process.env.REDIS_CONNECT_TIMEOUT_MS) || 1_500;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        connectPromise,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Redis connect timeout")), timeoutMs); })
      ]);
    } catch (error) {
      if (redisClient === connecting) redisClient = null;
      try { connecting.destroy(); } catch { /* 尚未打开的连接可能已自行关闭 */ }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return redisClient;
}

async function redisStore(): Promise<RedisCounterStore | null> {
  const client = await getSharedRedisClient();
  return client ? new RedisCounterStore(client) : null;
}

/** Redis 为主；故障时降级到进程内计数，避免基础设施抖动拖垮全站。 */
export async function consumeRateLimit(key: string, limit: number, windowMs: number) {
  try {
    const store = await redisStore();
    if (store) return createFixedWindowLimiter(store)(`subject-agent:${key}`, limit, windowMs);
  } catch (error) {
    console.error("[rate-limit] falling back to memory", error instanceof Error ? error.message : error);
  }
  return fallbackLimiter(key, limit, windowMs);
}
