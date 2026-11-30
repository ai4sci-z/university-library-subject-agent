import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createClient } from "redis";
import { RedisSlotStore, type SlotGuardOptions } from "../src/lib/distributed-slot-guard.ts";

const redisUrl = process.env.REDIS_INTEGRATION_URL?.trim();

test("Redis 原子信号量跨实例共享并发、队列与租约过期", { skip: !redisUrl }, async (t) => {
  const clientA = createClient({ url: redisUrl });
  const clientB = createClient({ url: redisUrl });
  await Promise.all([clientA.connect(), clientB.connect()]);
  const namespace = `subject-agent:test:llm-slots:${randomUUID()}`;
  const options: SlotGuardOptions = { namespace, maxConcurrency: 1, queueLimit: 1, queueTimeoutMs: 1000, leaseMs: 80, pollMs: 5 };
  t.after(async () => {
    await clientA.del(`${namespace}:active`, `${namespace}:waiting`);
    await Promise.all([clientA.quit(), clientB.quit()]);
  });
  const a = new RedisSlotStore(clientA);
  const b = new RedisSlotStore(clientB);

  assert.equal(await a.tryAcquire("wait-a", "lease-a", Date.now(), options), "granted");
  assert.equal(await b.tryAcquire("wait-b", "lease-b", Date.now(), options), "queued");
  assert.equal(await b.tryAcquire("wait-c", "lease-c", Date.now(), options), "rejected");
  await a.release("lease-a", options);
  assert.equal(await b.tryAcquire("wait-b", "lease-b", Date.now(), options), "granted");

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await a.tryAcquire("wait-c", "lease-c", Date.now(), options), "granted");
});
