import assert from "node:assert/strict";
import { test } from "node:test";

test("Redis 不可达时 LLM 闸门快速降级到有界本地信号量", async () => {
  process.env.REDIS_URL = "redis://127.0.0.1:6399";
  process.env.REDIS_CONNECT_TIMEOUT_MS = "50";
  const { withLLMSlot } = await import("../src/lib/llm-guard.ts");
  const startedAt = Date.now();
  const result = await withLLMSlot(async () => "fallback-ok");
  assert.equal(result, "fallback-ok");
  assert.ok(Date.now() - startedAt < 1_000, "Redis 故障不应把用户请求长时间挂起");
});
