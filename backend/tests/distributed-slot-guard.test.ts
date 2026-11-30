import assert from "node:assert/strict";
import { test } from "node:test";
import { createSlotGuard, MemorySlotStore, type SlotGuardOptions } from "../src/lib/distributed-slot-guard.ts";

const options: SlotGuardOptions = {
  namespace: "test:slots",
  maxConcurrency: 2,
  queueLimit: 1,
  queueTimeoutMs: 50,
  leaseMs: 100,
  pollMs: 2
};

test("本地语义模型严格限制并发与跨调用队列容量", async () => {
  const store = new MemorySlotStore();
  assert.equal(await store.tryAcquire("w1", "l1", 1_000, options), "granted");
  assert.equal(await store.tryAcquire("w2", "l2", 1_000, options), "granted");
  assert.equal(await store.tryAcquire("w3", "l3", 1_000, options), "queued");
  assert.equal(await store.tryAcquire("w4", "l4", 1_000, options), "rejected");
  await store.release("l1", options);
  assert.equal(await store.tryAcquire("w3", "l3", 1_001, options), "granted");
});

test("过期租约自动释放且续租可延后释放时间", async () => {
  const store = new MemorySlotStore();
  const single = { ...options, maxConcurrency: 1 };
  assert.equal(await store.tryAcquire("w1", "l1", 2_000, single), "granted");
  assert.equal(await store.renew("l1", 2_050, single), true);
  assert.equal(await store.tryAcquire("w2", "l2", 2_101, single), "queued");
  assert.equal(await store.tryAcquire("w2", "l2", 2_151, single), "granted");
});

test("高层闸门排队超时、任务异常与重复释放均不会泄漏名额", async () => {
  const store = new MemorySlotStore();
  const acquire = createSlotGuard(store, { ...options, maxConcurrency: 1, queueLimit: 2, queueTimeoutMs: 15, leaseMs: 100 });
  const first = await acquire();
  await assert.rejects(acquire(), /queue_timeout/);
  await first.release();
  await first.release();
  const next = await acquire();
  await next.release();
});
