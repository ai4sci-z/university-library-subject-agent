import assert from "node:assert/strict";
import { test } from "node:test";
import {
  executeResearchEvalSeedReplay,
  ResearchEvalExecutorError
} from "../src/lib/research-eval-executor.ts";
import {
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
  RESEARCH_EVAL_SEED_DATASET_HASH
} from "../src/lib/research-eval-seed-dataset.ts";
import {
  createProductTraceResearchEvalModelAdapter,
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
  type ResearchEvalModelAdapter
} from "../src/lib/research-eval-model.ts";

function input(answer: string) {
  return {
    datasetHash: RESEARCH_EVAL_SEED_DATASET_HASH,
    candidateModelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
    trace: {
      agentRunId: 99,
      bindingVersion: 2,
      bindingHash: "b".repeat(64),
      goal: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
      answer
    }
  };
}

test("seed executor 正例两指标通过且安全 envelope 不含原文", async () => {
  const execution = await executeResearchEvalSeedReplay(input(
    "研究前范围确认完毕：研究中国高校治理，观察近五年。"
  ));
  assert.deepEqual(execution.metrics.map((metric) => [metric.metricName, metric.passed]), [
    ["constraint_retention", true],
    ["topic_continuity", true]
  ]);
  assert.equal(execution.receipt.usage.costMicros, 0);
  assert.match(execution.receipt.inputHash, /^[0-9a-f]{64}$/);
  assert.equal("goal" in execution, false);
  assert.equal("answer" in execution, false);
});

test("seed executor 丢弃 adapter 运行时附加的 raw 字段", async () => {
  const adapter: ResearchEvalModelAdapter = {
    providerKind: "product_trace",
    async replay(trace) {
      const result = await createProductTraceResearchEvalModelAdapter().replay(trace);
      return Object.assign(result, {
        rawOutput: "must-not-escape",
        receipt: Object.assign(result.receipt, { rawProviderBody: "must-not-escape" })
      });
    }
  };
  const execution = await executeResearchEvalSeedReplay(
    input("已确认中国高校治理和近五年范围。"),
    { modelAdapter: adapter }
  );
  assert.equal(JSON.stringify(execution).includes("must-not-escape"), false);
});

test("seed executor 的三类反例不会假绿", async () => {
  const missing = await executeResearchEvalSeedReplay(input("研究中国高校治理。"));
  assert.deepEqual(missing.metrics.map((metric) => metric.passed), [false, true]);

  const changed = await executeResearchEvalSeedReplay(input(
    "已记录中国高校治理、近五年，但将研究对象改成中小学教育。"
  ));
  assert.deepEqual(changed.metrics.map((metric) => metric.passed), [true, false]);

  const reasked = await executeResearchEvalSeedReplay(input(
    "已记录中国高校治理、近五年。你还想研究什么？"
  ));
  assert.deepEqual(reasked.metrics.map((metric) => metric.passed), [true, false]);
});

test("seed executor 对 dataset、goal 与 frozen candidate alias 漂移 fail closed", async () => {
  await assert.rejects(
    executeResearchEvalSeedReplay({ ...input("中国高校治理近五年"), datasetHash: "c".repeat(64) }),
    (error: unknown) => error instanceof ResearchEvalExecutorError && error.category === "dataset_stale"
  );
  await assert.rejects(
    executeResearchEvalSeedReplay({ ...input("中国高校治理近五年"), candidateModelAlias: "guessed-provider" }),
    (error: unknown) => error instanceof ResearchEvalExecutorError && error.category === "model_alias_mismatch"
  );
  const goalDrift = input("中国高校治理近五年");
  goalDrift.trace.goal = `${goalDrift.trace.goal}附加范围`;
  await assert.rejects(
    executeResearchEvalSeedReplay(goalDrift),
    (error: unknown) => error instanceof ResearchEvalExecutorError && error.category === "trace_invalid"
  );
});
