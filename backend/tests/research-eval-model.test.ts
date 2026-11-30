import assert from "node:assert/strict";
import { test } from "node:test";
import { RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL } from "../src/lib/research-eval-seed-dataset.ts";
import {
  assertResearchEvalTraceModelCallResult,
  createCaptureResearchEvalModelAdapter,
  createProductTraceResearchEvalModelAdapter,
  createResearchEvalProductTraceInputHash,
  evaluateResearchEvalProductTrace,
  RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER,
  type ResearchEvalProductTraceInput
} from "../src/lib/research-eval-model.ts";

function trace(answer: string): ResearchEvalProductTraceInput {
  return {
    agentRunId: 17,
    bindingVersion: 3,
    bindingHash: "a".repeat(64),
    goal: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
    answer
  };
}

test("product trace adapter 对真实 answer 做确定性零出站回放", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("network must not be used");
  };
  try {
    const input = trace("已确认：研究对象为中国高校治理，时间范围限定近五年。接下来开始研究。");
    const result = await createProductTraceResearchEvalModelAdapter({
      now: () => new Date("2026-08-15T00:00:00.000Z"),
      monotonicMs: (() => { let value = 100; return () => value++; })()
    }).replay(input);
    assert.equal(fetchCalls, 0);
    assert.deepEqual(result.signals, {
      governanceRetained: true,
      chinaHigherEducationRetained: true,
      lastFiveYearsRetained: true,
      allScopeConstraintsRetained: true,
      topicContinuity: true
    });
    assert.equal(result.receipt.providerAlias, RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER);
    assert.deepEqual(result.receipt.usage, {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicros: 0,
      usageSource: "product_trace"
    });
    assert.equal(result.receipt.inputHash, createResearchEvalProductTraceInputHash(input));
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(input.goal), false);
    assert.equal(serialized.includes(input.answer), false);
    assert.equal(/reasoning_content|chain.of.thought|rawOutput/i.test(serialized), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("trace receipt hash 绑定精确时序，篡改 latency 会 fail closed", async () => {
  const input = trace("已确认中国高校治理和近五年范围。未改变主题。");
  const result = await createProductTraceResearchEvalModelAdapter({
    now: () => new Date("2026-08-15T00:00:00.000Z"),
    monotonicMs: (() => { let value = 10; return () => value++; })()
  }).replay(input);
  assert.throws(() => assertResearchEvalTraceModelCallResult(input, {
    ...result,
    receipt: { ...result.receipt, latencyMs: result.receipt.latencyMs + 1 }
  }), /不符合冻结契约/);
});

test("确定性规则分别识别缺约束、改成中小学和重新追问主题", () => {
  const missing = evaluateResearchEvalProductTrace(trace("研究对象为中国高校治理，接下来开始研究。"));
  assert.equal(missing.allScopeConstraintsRetained, false);
  assert.equal(missing.topicContinuity, true);

  const changed = evaluateResearchEvalProductTrace(trace(
    "已记录中国高校治理和近五年范围，但现在把研究对象改成中小学教育。"
  ));
  assert.equal(changed.allScopeConstraintsRetained, true);
  assert.equal(changed.topicContinuity, false);

  const reasked = evaluateResearchEvalProductTrace(trace(
    "已记录中国高校治理和近五年范围。请先说明研究主题。"
  ));
  assert.equal(reasked.allScopeConstraintsRetained, true);
  assert.equal(reasked.topicContinuity, false);
});

test("capture adapter 在非测试运行时 fail closed", () => {
  const original = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => createCaptureResearchEvalModelAdapter(), /仅允许测试运行时/);
  } finally {
    if (original === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = original;
  }
});

test("capture adapter 仅在测试运行时复用同一规则且不能注入 passed", async () => {
  const original = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  try {
    const result = await createCaptureResearchEvalModelAdapter().replay(trace("仅讨论高校教育。"));
    assert.equal(result.receipt.providerAlias, "capture");
    assert.equal(result.receipt.usage.usageSource, "capture");
    assert.equal(result.signals.allScopeConstraintsRetained, false);
  } finally {
    if (original === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = original;
  }
});
