import assert from "node:assert/strict";
import { test } from "node:test";
import {
  alignResearchEvalProductBatchBindingsToCases,
  createResearchEvalProductBatchSafeSummary,
  normalizeResearchEvalProductBatchRunSelection,
  resolveResearchEvalProductBatchRunOutcome,
  selectResearchEvalProductBatchRunCase
} from "../src/lib/research-eval-store.ts";
import {
  buildResearchEvalProductBatchDataset,
  createResearchEvalProductBatchFixtureHash
} from "../src/lib/research-eval-product-batch.ts";
import { RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION } from "../src/lib/research-eval-product-lineage.ts";
import {
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
  RESEARCH_EVAL_SEED_METRIC_DEFINITIONS,
  researchEvalSeedSha256
} from "../src/lib/research-eval-seed-dataset.ts";

function runPublicId(index: number): string {
  return `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

test("product batch create 选择严格限制 2–120 个唯一 agent run，且锁序与输入顺序无关", () => {
  const first = normalizeResearchEvalProductBatchRunSelection([runPublicId(2), runPublicId(1)]);
  const second = normalizeResearchEvalProductBatchRunSelection([runPublicId(1), runPublicId(2)]);
  assert.deepEqual(first, second);
  assert.deepEqual(first, [runPublicId(1), runPublicId(2)]);
  assert.equal(normalizeResearchEvalProductBatchRunSelection(
    Array.from({ length: 120 }, (_, index) => runPublicId(index + 1))
  ).length, 120);

  assert.throws(() => normalizeResearchEvalProductBatchRunSelection([runPublicId(1)]), /2.*120/);
  assert.throws(() => normalizeResearchEvalProductBatchRunSelection(
    Array.from({ length: 121 }, (_, index) => runPublicId(index + 1))
  ), /2.*120/);
  assert.throws(() => normalizeResearchEvalProductBatchRunSelection([
    runPublicId(1), runPublicId(1)
  ]), /重复/);
  assert.throws(() => normalizeResearchEvalProductBatchRunSelection([
    runPublicId(1), "not-a-run-id"
  ]), /UUID/);
});

test("product batch case trace 按 fixtureHash 对齐，不把 DB 锁序与内容寻址 ordinal 直接 zip", () => {
  const bindings = [3, 1, 2].map((index) => ({
    agentRunId: index,
    agentRunPublicId: runPublicId(index),
    bindingVersion: 1,
    bindingHash: researchEvalSeedSha256(`runtime-binding-${index}`),
    goal: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
    answer: `生成式人工智能对近五年中国高校治理的影响。runtime-${index}`,
    productLineage: {
      contractVersion: RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION,
      manifestHash: researchEvalSeedSha256(`runtime-lineage-${index}`),
      sourceCount: 1,
      claimCount: 1,
      evidenceCount: 1,
      artifactCount: 1
    }
  }));
  const bundle = buildResearchEvalProductBatchDataset(bindings);
  const aligned = alignResearchEvalProductBatchBindingsToCases(bundle.cases, bindings);

  assert.notDeepEqual(aligned.map((item) => item.agentRunId), bindings.map((item) => item.agentRunId));
  assert.deepEqual(aligned.map((item) => createResearchEvalProductBatchFixtureHash(item)),
    bundle.cases.map((item) => item.fixtureHash));
  assert.throws(() => alignResearchEvalProductBatchBindingsToCases(bundle.cases, bindings.slice(0, 2)), /映射/);
});

test("product batch prepare 优先恢复最低 ordinal running，否则选择最低 pending", () => {
  assert.deepEqual(selectResearchEvalProductBatchRunCase([
    { id: 4, ordinal: 3, status: "pending" },
    { id: 2, ordinal: 1, status: "running" },
    { id: 1, ordinal: 0, status: "passed" },
    { id: 3, ordinal: 2, status: "running" }
  ]), { id: 2, ordinal: 1, status: "running" });

  assert.deepEqual(selectResearchEvalProductBatchRunCase([
    { id: 4, ordinal: 3, status: "pending" },
    { id: 2, ordinal: 1, status: "failed" },
    { id: 1, ordinal: 0, status: "passed" },
    { id: 3, ordinal: 2, status: "pending" }
  ]), { id: 3, ordinal: 2, status: "pending" });

  assert.equal(selectResearchEvalProductBatchRunCase([
    { id: 1, ordinal: 0, status: "passed" },
    { id: 2, ordinal: 1, status: "failed" }
  ]), null);
});

test("product batch 单案语义失败仍推进后案，只有全终态后才汇总 run 结果", () => {
  assert.equal(resolveResearchEvalProductBatchRunOutcome(["passed", "pending"]), "progressed");
  assert.equal(resolveResearchEvalProductBatchRunOutcome(["failed", "pending"]), "progressed");
  assert.equal(resolveResearchEvalProductBatchRunOutcome(["passed", "passed"]), "completed");
  assert.equal(resolveResearchEvalProductBatchRunOutcome(["passed", "failed"]), "failed");
  assert.equal(resolveResearchEvalProductBatchRunOutcome(["error", "passed"]), "failed");
  assert.throws(() => resolveResearchEvalProductBatchRunOutcome(["passed", "running"]), /running/);
  assert.throws(() => resolveResearchEvalProductBatchRunOutcome([]), /不能为空/);
});

test("product batch safe report 只聚合零外发状态，不输出产品/血缘标识或原文", () => {
  const metrics = RESEARCH_EVAL_SEED_METRIC_DEFINITIONS.map((definition) => ({
    evaluatorType: definition.evaluatorType,
    name: definition.metricName,
    passed: true
  }));
  const summary = createResearchEvalProductBatchSafeSummary({
    caseCount: 2,
    cases: [{
      status: "passed",
      trace: { verified: true, scope: "product_lineage" },
      metrics
    }, {
      status: "pending",
      trace: { verified: false, scope: "product_lineage" },
      metrics: []
    }],
    calls: [{
      callKind: "candidate",
      status: "succeeded",
      dispatchState: "none",
      usageSource: "none",
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0
    }]
  });
  assert.deepEqual(summary, {
    datasetKind: "product_trace_batch",
    caseCount: 2,
    terminalCases: 1,
    passedCases: 1,
    failedCases: 0,
    traceVerifiedCases: 1,
    candidateCalls: 1,
    externalProcessing: false,
    externalModelCalls: 0,
    realJudgeCalls: 0,
    goldEligible: false,
    original32Coverage: 0,
    usage: { inputTokens: 0, outputTokens: 0, costMicros: 0 }
  });
  assert.equal(/goal|answer|agentRun|binding|lineage|manifestHash/.test(JSON.stringify(summary)), false);

  assert.throws(() => createResearchEvalProductBatchSafeSummary({
    caseCount: 2,
    cases: [{ status: "pending", trace: { verified: false, scope: "agent_binding" }, metrics: [] },
      { status: "pending", trace: { verified: false, scope: "product_lineage" }, metrics: [] }],
    calls: []
  }), /聚合/);
  assert.throws(() => createResearchEvalProductBatchSafeSummary({
    caseCount: 2,
    cases: [{ status: "pending", trace: { verified: false, scope: "product_lineage" }, metrics: [] },
      { status: "pending", trace: { verified: false, scope: "product_lineage" }, metrics: [] }],
    calls: [{
      callKind: "judge_ab", status: "succeeded", dispatchState: "none", usageSource: "none",
      inputTokens: 0, outputTokens: 0, costMicros: 0
    }]
  }), /零外发/);
});
