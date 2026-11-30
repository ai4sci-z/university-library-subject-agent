import assert from "node:assert/strict";
import { test } from "node:test";
import {
  executeResearchEvalProductBatchReplay,
  type ResearchEvalProductBatchExecutionInput
} from "../src/lib/research-eval-executor.ts";
import {
  buildResearchEvalProductBatchDataset,
  createResearchEvalProductBatchFixtureHash,
  RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
  type ResearchEvalProductBatchBundle,
  type ResearchEvalProductBatchSource
} from "../src/lib/research-eval-product-batch.ts";
import { resolveResearchEvalDatasetDescriptor } from "../src/lib/research-eval-dataset-registry.ts";
import { RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION } from "../src/lib/research-eval-product-lineage.ts";
import {
  assertResearchEvalTraceModelCallResult,
  createProductTraceResearchEvalModelAdapter,
  createResearchEvalProductTraceInputHash,
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
  RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER,
  type ResearchEvalProductTraceInput,
  type ResearchEvalTraceModelCallResult
} from "../src/lib/research-eval-model.ts";
import {
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
  researchEvalSeedSha256
} from "../src/lib/research-eval-seed-dataset.ts";
import { issueResearchEvalZeroExternalCapability } from "../src/lib/research-eval-zero-external-capability.ts";

const RAW_ANSWER_SENTINEL = "BATCH-EXECUTOR-RAW-ANSWER-MUST-NOT-ESCAPE";

function source(index: number): ResearchEvalProductBatchSource {
  return {
    goal: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
    answer: `近五年生成式人工智能对中国高校治理的影响。${RAW_ANSWER_SENTINEL}-${index}`,
    bindingHash: researchEvalSeedSha256(`batch-executor-binding-${index}`),
    productLineage: {
      contractVersion: RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION,
      manifestHash: researchEvalSeedSha256(`batch-executor-lineage-${index}`),
      sourceCount: 1,
      claimCount: 1,
      evidenceCount: 1,
      artifactCount: 1
    }
  };
}

function registryInput(bundle: ResearchEvalProductBatchBundle) {
  return {
    dataset: {
      status: "published" as const,
      datasetVersion: bundle.datasetVersion,
      schemaVersion: bundle.manifest.schemaVersion,
      maturity: "seed" as const,
      manifestHash: bundle.manifestHash,
      manifestDocument: bundle.manifest,
      fixtureBundleHash: bundle.fixtureBundleHash,
      caseCount: bundle.cases.length
    },
    cases: bundle.cases
  };
}

function traceFor(sourceValue: ResearchEvalProductBatchSource, index: number): ResearchEvalProductTraceInput {
  return {
    agentRunId: index,
    bindingVersion: 1,
    bindingHash: sourceValue.bindingHash,
    goal: sourceValue.goal,
    answer: sourceValue.answer
  };
}

function executionFixture() {
  const sources = [source(1), source(2)] as const;
  const bundle = buildResearchEvalProductBatchDataset(sources);
  const descriptor = resolveResearchEvalDatasetDescriptor(registryInput(bundle));
  const create = (sourceValue: ResearchEvalProductBatchSource, index: number) => {
    const fixtureHash = createResearchEvalProductBatchFixtureHash(sourceValue);
    const batchCase = bundle.cases.find((item) => item.fixtureHash === fixtureHash)!;
    const trace = traceFor(sourceValue, index);
    const traceInputHash = createResearchEvalProductTraceInputHash(trace);
    const capability = issueResearchEvalZeroExternalCapability({
      descriptor,
      caseHash: batchCase.caseHash,
      fixtureHash: batchCase.fixtureHash,
      traceInputHash
    });
    const identity = {
      executionMode: "zero_external" as const,
      datasetHash: capability.datasetHash,
      caseHash: capability.caseHash,
      fixtureHash: capability.fixtureHash,
      traceInputHash,
      processingPolicyVersion: RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
      candidateModelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
      modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
      providerAlias: RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER
    };
    return { capability, identity, trace } satisfies ResearchEvalProductBatchExecutionInput;
  };
  return { first: create(sources[0], 1), second: create(sources[1], 2) };
}

test("product batch executor 只用内置 deterministic adapter 且安全 envelope 不含原文", async () => {
  const { first } = executionFixture();
  const globals = globalThis as unknown as Record<string, unknown>;
  const previousFetch = globals.fetch;
  let fetchCalls = 0;
  globals.fetch = async () => {
    fetchCalls += 1;
    throw new Error("network must remain unreachable");
  };
  try {
    const result = await executeResearchEvalProductBatchReplay(first);
    assert.equal(fetchCalls, 0);
    assert.deepEqual(result.metrics.map((metric) => metric.passed), [true, true]);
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
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(RAW_ANSWER_SENTINEL), false);
    assert.equal(serialized.includes(RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL), false);
    assert.equal(["goal", "answer", "prompt", "agentRunId", "bindingHash"]
      .some((key) => serialized.includes(`\"${key}\"`)), false);
  } finally {
    if (previousFetch === undefined) delete globals.fetch;
    else globals.fetch = previousFetch;
  }
});

test("product batch executor 拒绝所有额外 adapter、provider、endpoint、key 与 fetch 注入口", async () => {
  const { first } = executionFixture();
  let injectedAdapterCalls = 0;
  const extras: Record<string, unknown> = {
    dependencies: {},
    modelAdapter: { replay: async () => { injectedAdapterCalls += 1; } },
    provider: "external-provider",
    endpoint: "https://provider.invalid/v1",
    key: "not-a-real-key",
    fetch: async () => { injectedAdapterCalls += 1; }
  };
  for (const [name, value] of Object.entries(extras)) {
    await assert.rejects(
      executeResearchEvalProductBatchReplay({ ...first, [name]: value } as never),
      /只允许 capability、identity 和 trace/
    );
  }
  const callWithDependencies = executeResearchEvalProductBatchReplay as unknown as (
    input: ResearchEvalProductBatchExecutionInput,
    dependencies: unknown
  ) => Promise<unknown>;
  await assert.rejects(callWithDependencies(first, {
    modelAdapter: { replay: async () => { injectedAdapterCalls += 1; } }
  }), /只接受单一 input 参数/);
  await assert.rejects(executeResearchEvalProductBatchReplay({
    ...first,
    identity: { ...first.identity, endpoint: "https://provider.invalid/v1" }
  } as never), /identity.*严格字段/);
  await assert.rejects(executeResearchEvalProductBatchReplay({
    ...first,
    trace: { ...first.trace, prompt: "must-not-be-accepted" }
  } as never), /trace.*严格字段/);
  assert.equal(injectedAdapterCalls, 0);
});

test("product batch executor 拒绝伪 capability、跨案 identity 与签发后替换 trace", async () => {
  const { first, second } = executionFixture();
  await assert.rejects(executeResearchEvalProductBatchReplay({
    ...first,
    capability: { ...first.capability }
  } as never), /结构合同 capability/);
  await assert.rejects(executeResearchEvalProductBatchReplay({
    ...first,
    identity: {
      ...first.identity,
      caseHash: second.identity.caseHash,
      fixtureHash: second.identity.fixtureHash
    }
  }), /结构合同 capability/);
  await assert.rejects(executeResearchEvalProductBatchReplay({
    ...first,
    trace: second.trace
  }), /trace input hash/);
  await assert.rejects(executeResearchEvalProductBatchReplay({
    ...first,
    identity: { ...first.identity, traceInputHash: "f".repeat(64) }
  }), /结构合同 capability/);
});

test("product batch 共用 receipt sanitizer 拒绝非零 usage、alias 与 hash 漂移", async () => {
  const { first } = executionFixture();
  const adapter = createProductTraceResearchEvalModelAdapter({
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    monotonicMs: () => 0
  });
  const valid = await adapter.replay(first.trace);
  const assertReceiptRejected = (receipt: ResearchEvalTraceModelCallResult["receipt"]) => {
    assert.throws(() => assertResearchEvalTraceModelCallResult(first.trace, {
      signals: valid.signals,
      receipt
    }));
  };
  assertReceiptRejected({
    ...valid.receipt,
    usage: { ...valid.receipt.usage, inputTokens: 1 } as never
  });
  assertReceiptRejected({ ...valid.receipt, modelAlias: "drifted-model" } as never);
  assertReceiptRejected({ ...valid.receipt, inputHash: "f".repeat(64) });
  assertReceiptRejected({ ...valid.receipt, outputHash: "e".repeat(64) });
  assertReceiptRejected({ ...valid.receipt, receiptHash: "d".repeat(64) });
});
