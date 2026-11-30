import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aggregateResearchEvalJudgeCanaryDecisions,
  assertResearchEvalJudgeCanaryExecutionResult,
  executeResearchEvalJudgeCanary,
  normalizeResearchEvalJudgeCanaryDecision,
  ResearchEvalJudgeCanaryError
} from "../src/lib/research-eval-judge-canary-executor.ts";
import {
  RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH
} from "../src/lib/research-eval-judge-canary.ts";

const validInput = {
  datasetHash: RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
  caseHash: RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH
};

function withNodeEnv<T>(value: string | undefined, action: () => T): T {
  const previous = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    return action();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
}

test("Judge canary 固定 AB first + BA second 归一为 candidate_a agreed", () => {
  withNodeEnv("test", () => {
    const first = executeResearchEvalJudgeCanary(validInput);
    const second = executeResearchEvalJudgeCanary(validInput);
    assert.deepEqual(first, second);
    assert.deepEqual(first.receipts.map((receipt) => [
      receipt.presentationOrder,
      receipt.decision,
      receipt.normalizedDecision
    ]), [
      ["A_B", "first", "candidate_a"],
      ["B_A", "second", "candidate_a"]
    ]);
    assert.equal(first.aggregate.status, "agreed");
    assert.equal(first.aggregate.outcome, "candidate_a");
    assert.deepEqual(first.usage, {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicros: 0
    });
    for (const receipt of first.receipts) {
      assert.equal(receipt.latencyMs, 0);
      assert.equal(receipt.startedAt, receipt.completedAt);
      assert.deepEqual(receipt.usage, first.usage);
    }
    assertResearchEvalJudgeCanaryExecutionResult(first);
  });
});

test("Judge canary 执行器不调用 fetch 且回执不含正文、prompt 或 reasoning", () => {
  withNodeEnv("development", () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      throw new Error("fetch must not be called");
    }) as typeof fetch;
    try {
      const serialized = JSON.stringify(executeResearchEvalJudgeCanary(validInput));
      assert.equal(fetchCalls, 0);
      assert.doesNotMatch(serialized, /reading room closes|"prompt"\s*:|"reasoning"\s*:|decisionPolicy|criteria/i);
      assert.doesNotMatch(serialized, /inputText|outputText|rawBody|rawOutput/i);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("Judge canary production、空环境与未知环境永久拒绝", () => {
  for (const environment of ["production", undefined, "staging"] as const) {
    withNodeEnv(environment, () => {
      assert.throws(
        () => executeResearchEvalJudgeCanary(validInput),
        (error: unknown) => error instanceof ResearchEvalJudgeCanaryError
          && error.category === "environment_forbidden"
      );
    });
  }
});

test("Judge canary dataset/case 漂移独立 fail closed", () => {
  withNodeEnv("test", () => {
    assert.throws(
      () => executeResearchEvalJudgeCanary({ ...validInput, datasetHash: "a".repeat(64) }),
      (error: unknown) => error instanceof ResearchEvalJudgeCanaryError
        && error.category === "dataset_stale"
    );
    assert.throws(
      () => executeResearchEvalJudgeCanary({ ...validInput, caseHash: "b".repeat(64) }),
      (error: unknown) => error instanceof ResearchEvalJudgeCanaryError
        && error.category === "case_stale"
    );
  });
});

test("Judge canary 位置归一覆盖双方、tie、uncertain 与冲突", () => {
  assert.equal(normalizeResearchEvalJudgeCanaryDecision("A_B", "first"), "candidate_a");
  assert.equal(normalizeResearchEvalJudgeCanaryDecision("A_B", "second"), "candidate_b");
  assert.equal(normalizeResearchEvalJudgeCanaryDecision("B_A", "first"), "candidate_b");
  assert.equal(normalizeResearchEvalJudgeCanaryDecision("B_A", "second"), "candidate_a");
  assert.equal(aggregateResearchEvalJudgeCanaryDecisions("tie", "tie").outcome, "tie");
  assert.equal(aggregateResearchEvalJudgeCanaryDecisions("uncertain", "uncertain").outcome, "uncertain");
  for (const decisions of [["first", "first"], ["tie", "uncertain"]] as const) {
    assert.throws(
      () => aggregateResearchEvalJudgeCanaryDecisions(...decisions),
      (error: unknown) => error instanceof ResearchEvalJudgeCanaryError
        && error.category === "position_bias"
    );
  }
  assert.throws(
    () => normalizeResearchEvalJudgeCanaryDecision("A_B", "invalid" as never),
    (error: unknown) => error instanceof ResearchEvalJudgeCanaryError
      && error.category === "decision_invalid"
  );
});

test("Judge canary 被篡改的 hash-only 结果无法通过独立断言", () => {
  withNodeEnv("test", () => {
    const result = executeResearchEvalJudgeCanary(validInput);
    const changed = structuredClone(result);
    changed.receipts[0].outputHash = "f".repeat(64);
    assert.throws(
      () => assertResearchEvalJudgeCanaryExecutionResult(changed),
      (error: unknown) => error instanceof ResearchEvalJudgeCanaryError
        && error.category === "result_invalid"
    );
  });
});
