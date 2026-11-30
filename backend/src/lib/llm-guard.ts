import { and, count, eq, gte, lt, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { db } from "../db/client.js";
import { chatMessages, llmDailyQuota } from "../db/schema.js";
import { getSharedRedisClient } from "./distributed-rate-limit.js";
import { createSlotGuard, MemorySlotStore, RedisSlotStore, type SlotGuardOptions } from "./distributed-slot-guard.js";

// 大模型调用的护栏：并发排队 + 每人每日额度。
// 目的：换成云端大模型后，几十人同时提问不会把厂商限流打满，也不会因个别用户刷量烧掉经费。
// 配置（环境变量，均有安全默认值）：
//   LLM_MAX_CONCURRENCY  同时在途的模型请求数上限（默认 4）
//   LLM_QUEUE_LIMIT      排队等待的上限，超出直接告知稍后再试（默认 40）
//   LLM_DAILY_QUOTA      每个用户每日提问次数上限（默认 50，设为 0 表示不限）

const MAX_CONCURRENCY = Number(process.env.LLM_MAX_CONCURRENCY) || 4;
const QUEUE_LIMIT = Number(process.env.LLM_QUEUE_LIMIT) || 40;
const DAILY_QUOTA = process.env.LLM_DAILY_QUOTA === undefined ? 50 : Number(process.env.LLM_DAILY_QUOTA);
const QUEUE_TIMEOUT_MS = Number(process.env.LLM_QUEUE_TIMEOUT_MS) || 30_000;
const LEASE_MS = Number(process.env.LLM_SLOT_LEASE_MS) || Math.max(60_000, (Number(process.env.LLM_TIMEOUT_MS) || 180_000) + 30_000);
const POLL_MS = Number(process.env.LLM_QUEUE_POLL_MS) || 100;
const slotOptions: SlotGuardOptions = {
  namespace: "subject-agent:llm-slots",
  maxConcurrency: MAX_CONCURRENCY,
  queueLimit: QUEUE_LIMIT,
  queueTimeoutMs: QUEUE_TIMEOUT_MS,
  leaseMs: LEASE_MS,
  pollMs: POLL_MS
};
const localAcquire = createSlotGuard(new MemorySlotStore(), slotOptions);

/** Redis 原子租约为主；Redis 故障时退回进程内有界闸门，避免基础设施抖动拖垮问答。 */
async function acquireSlot() {
  try {
    const client = await getSharedRedisClient();
    if (client) return await createSlotGuard(new RedisSlotStore(client), slotOptions)();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (reason === "queue_full" || reason === "queue_timeout") {
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "当前提问的人较多，请稍后重试。" });
    }
    console.error("[llm-guard] Redis unavailable; using bounded local fallback", reason);
  }
  try {
    return await localAcquire();
  } catch {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "当前提问的人较多，请稍后重试。" });
  }
}

/** 校验并返回该用户当日剩余额度；超额抛出明确提示。 */
export async function assertDailyQuota(userId: number): Promise<{ used: number; quota: number }> {
  if (!DAILY_QUOTA) return { used: 0, quota: 0 };
  // 原子配额：先数消息再放行会被并发请求一起穿透（都看到未超额然后一起通过）。
  // 改为「条件自增的受影响行数」判定：UPDATE ... WHERE used < quota，
  // 抢不到自增的请求 affectedRows=0 → 拒绝。数据库层原子，多实例同样正确。
  const day = new Date().toLocaleDateString("sv-SE");   // YYYY-MM-DD，本地时区
  await db.insert(llmDailyQuota).ignore().values({ userId, day, used: 0 });
  const result = await db
    .update(llmDailyQuota)
    .set({ used: sql`${llmDailyQuota.used} + 1` })
    .where(and(eq(llmDailyQuota.userId, userId), eq(llmDailyQuota.day, day), lt(llmDailyQuota.used, DAILY_QUOTA)));
  const granted = (result as unknown as { affectedRows?: number }[])[0]?.affectedRows ?? 0;
  if (!granted) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: `今日提问次数已达上限（${DAILY_QUOTA} 次），明天可继续使用。`
    });
  }
  const [row] = await db.select({ used: llmDailyQuota.used }).from(llmDailyQuota)
    .where(and(eq(llmDailyQuota.userId, userId), eq(llmDailyQuota.day, day))).limit(1);
  return { used: Number(row?.used ?? 1), quota: DAILY_QUOTA };
}

/** 在并发护栏内执行模型调用。 */
export async function withLLMSlot<T>(task: () => Promise<T>): Promise<T> {
  const lease = await acquireSlot();
  try {
    return await task();
  } finally {
    await lease.release();
  }
}

export const llmGuardSettings = { MAX_CONCURRENCY, QUEUE_LIMIT, QUEUE_TIMEOUT_MS, LEASE_MS, DAILY_QUOTA };
