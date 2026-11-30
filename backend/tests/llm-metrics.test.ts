import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheUsageSnapshot, calculateCostMicros, estimateMessageTokens, estimateTextTokens, percentile } from "../src/lib/llm-metrics.ts";

test("percentile 使用最近秩口径计算 P95", () => {
  assert.equal(percentile([], 0.95), 0);
  assert.equal(percentile([100], 0.95), 100);
  assert.equal(percentile(Array.from({ length: 100 }, (_, index) => index + 1), 0.95), 95);
  assert.equal(percentile([900, 100, 300, 200], 0.5), 200);
});

test("percentile 拒绝非法分位值", () => {
  assert.throws(() => percentile([1], 1.1), /0 到 1/);
});

test("token 估算对中文与英文均返回稳定正数", () => {
  assert.equal(estimateTextTokens(""), 0);
  assert.equal(estimateTextTokens("高校图书馆智能服务"), 6);
  assert.ok(estimateTextTokens("OpenAI compatible streaming response") >= 8);
  assert.ok(estimateMessageTokens([{ role: "user", content: "你好" }]) > estimateTextTokens("你好"));
});

test("成本使用调用时单价快照计算且不产生负数", () => {
  const pricing = {
    currency: "CNY" as const,
    inputMicrosPerMillion: 1_000_000,
    outputMicrosPerMillion: 5_000_000,
    cacheReadMicrosPerMillion: 100_000,
    cacheWriteMicrosPerMillion: 1_250_000,
    source: "test",
    capturedAt: "2026-08-02T00:00:00.000Z"
  };
  assert.equal(calculateCostMicros({ inputTokens: 1_000_000, outputTokens: 100_000, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, pricing), 1_500_000);
  assert.equal(calculateCostMicros({ inputTokens: 1_000_000, outputTokens: 100_000, reasoningTokens: 0, cacheReadTokens: 600_000, cacheWriteTokens: 0 }, pricing), 960_000);
  assert.equal(calculateCostMicros({ inputTokens: -1, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, pricing), 0);
});

test("缓存命中是总输入子集并产生稳定的未命中量和百分比", () => {
  assert.deepEqual(cacheUsageSnapshot(1_000, 250), {
    inputTokens: 1_000,
    cacheHitTokens: 250,
    cacheMissTokens: 750,
    cacheHitRate: 25
  });
  assert.deepEqual(cacheUsageSnapshot(100, 999), {
    inputTokens: 100,
    cacheHitTokens: 100,
    cacheMissTokens: 0,
    cacheHitRate: 100
  });
  assert.deepEqual(cacheUsageSnapshot(-1, -10), {
    inputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    cacheHitRate: 0
  });
});
