import { randomUUID } from "node:crypto";
import type { RedisClientType } from "redis";

export interface SlotGuardOptions {
  namespace: string;
  maxConcurrency: number;
  queueLimit: number;
  queueTimeoutMs: number;
  leaseMs: number;
  pollMs: number;
}

export type SlotDecision = "granted" | "queued" | "rejected";

export interface SlotStore {
  tryAcquire(waiterId: string, leaseId: string, now: number, options: SlotGuardOptions): Promise<SlotDecision>;
  renew(leaseId: string, now: number, options: SlotGuardOptions): Promise<boolean>;
  release(leaseId: string, options: SlotGuardOptions): Promise<void>;
  cancel(waiterId: string, options: SlotGuardOptions): Promise<void>;
}

const ACQUIRE_SCRIPT = `
local active=KEYS[1]
local waiting=KEYS[2]
local now=tonumber(ARGV[1])
local leaseUntil=tonumber(ARGV[2])
local waitUntil=tonumber(ARGV[3])
local maxActive=tonumber(ARGV[4])
local maxWaiting=tonumber(ARGV[5])
local waiter=ARGV[6]
local lease=ARGV[7]
redis.call('ZREMRANGEBYSCORE',active,'-inf',now)
redis.call('ZREMRANGEBYSCORE',waiting,'-inf',now)
local waitingScore=redis.call('ZSCORE',waiting,waiter)
if not waitingScore then
  if redis.call('ZCARD',waiting)>=maxWaiting and redis.call('ZCARD',active)>=maxActive then return 0 end
  redis.call('ZADD',waiting,waitUntil,waiter)
end
local first=redis.call('ZRANGE',waiting,0,0)[1]
if redis.call('ZCARD',active)<maxActive and first==waiter then
  redis.call('ZREM',waiting,waiter)
  redis.call('ZADD',active,leaseUntil,lease)
  redis.call('PEXPIRE',active,math.max(1000,leaseUntil-now+1000))
  redis.call('PEXPIRE',waiting,math.max(1000,waitUntil-now+1000))
  return 2
end
return 1`;

const RENEW_SCRIPT = `
if redis.call('ZSCORE',KEYS[1],ARGV[1]) then
  redis.call('ZADD',KEYS[1],ARGV[2],ARGV[1])
  redis.call('PEXPIRE',KEYS[1],ARGV[3])
  return 1
end
return 0`;

export class RedisSlotStore implements SlotStore {
  constructor(private readonly client: RedisClientType) {}
  private keys(namespace: string) {
    return [`${namespace}:active`, `${namespace}:waiting`] as const;
  }
  async tryAcquire(waiterId: string, leaseId: string, now: number, options: SlotGuardOptions) {
    const [active, waiting] = this.keys(options.namespace);
    const result = Number(await this.client.eval(ACQUIRE_SCRIPT, {
      keys: [active, waiting],
      arguments: [String(now), String(now + options.leaseMs), String(now + options.queueTimeoutMs), String(options.maxConcurrency), String(options.queueLimit), waiterId, leaseId]
    }));
    return result === 2 ? "granted" : result === 1 ? "queued" : "rejected";
  }
  async renew(leaseId: string, now: number, options: SlotGuardOptions) {
    const [active] = this.keys(options.namespace);
    const result = await this.client.eval(RENEW_SCRIPT, {
      keys: [active], arguments: [leaseId, String(now + options.leaseMs), String(options.leaseMs + 1000)]
    });
    return Number(result) === 1;
  }
  async release(leaseId: string, options: SlotGuardOptions) {
    const [active] = this.keys(options.namespace);
    await this.client.zRem(active, leaseId);
  }
  async cancel(waiterId: string, options: SlotGuardOptions) {
    const [, waiting] = this.keys(options.namespace);
    await this.client.zRem(waiting, waiterId);
  }
}

/** 测试与 Redis 故障降级共用的有界本地实现，语义与 Redis 脚本一致。 */
export class MemorySlotStore implements SlotStore {
  private readonly active = new Map<string, number>();
  private readonly waiting = new Map<string, number>();
  private clean(now: number) {
    for (const [key, expires] of this.active) if (expires <= now) this.active.delete(key);
    for (const [key, expires] of this.waiting) if (expires <= now) this.waiting.delete(key);
  }
  async tryAcquire(waiterId: string, leaseId: string, now: number, options: SlotGuardOptions): Promise<SlotDecision> {
    this.clean(now);
    if (!this.waiting.has(waiterId)) {
      if (this.active.size >= options.maxConcurrency && this.waiting.size >= options.queueLimit) return "rejected";
      this.waiting.set(waiterId, now + options.queueTimeoutMs);
    }
    const first = this.waiting.keys().next().value as string | undefined;
    if (this.active.size < options.maxConcurrency && first === waiterId) {
      this.waiting.delete(waiterId);
      this.active.set(leaseId, now + options.leaseMs);
      return "granted";
    }
    return "queued";
  }
  async renew(leaseId: string, now: number, options: SlotGuardOptions) {
    this.clean(now);
    if (!this.active.has(leaseId)) return false;
    this.active.set(leaseId, now + options.leaseMs);
    return true;
  }
  async release(leaseId: string) { this.active.delete(leaseId); }
  async cancel(waiterId: string) { this.waiting.delete(waiterId); }
}

export interface SlotLease { release(): Promise<void>; }

export function createSlotGuard(store: SlotStore, options: SlotGuardOptions, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))) {
  return async function acquire(): Promise<SlotLease> {
    const waiterId = randomUUID();
    const leaseId = randomUUID();
    const deadline = Date.now() + options.queueTimeoutMs;
    while (true) {
      const decision = await store.tryAcquire(waiterId, leaseId, Date.now(), options);
      if (decision === "rejected") throw new Error("queue_full");
      if (decision === "granted") {
        let released = false;
        const heartbeat = setInterval(() => { void store.renew(leaseId, Date.now(), options).catch(() => undefined); }, Math.max(250, Math.floor(options.leaseMs / 3)));
        heartbeat.unref?.();
        return {
          async release() {
            if (released) return;
            released = true;
            clearInterval(heartbeat);
            await store.release(leaseId, options).catch(() => undefined);
          }
        };
      }
      if (Date.now() >= deadline) {
        await store.cancel(waiterId, options).catch(() => undefined);
        throw new Error("queue_timeout");
      }
      await sleep(Math.min(options.pollMs, Math.max(1, deadline - Date.now())));
    }
  };
}
