import assert from "node:assert/strict";
import { test } from "node:test";
import { executeResearchEvalSeedReplay } from "../src/lib/research-eval-executor.ts";
import {
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
  RESEARCH_EVAL_SEED_DATASET_HASH
} from "../src/lib/research-eval-seed-dataset.ts";
import { RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS } from "../src/lib/research-eval-model.ts";
import {
  RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH
} from "../src/lib/research-eval-judge-canary.ts";
import { executeResearchEvalJudgeCanary } from "../src/lib/research-eval-judge-canary-executor.ts";
import { runOneResearchEval, type ResearchEvalWorkerDependencies } from "../src/lib/research-eval-worker.ts";
import type { ResearchEvalRunRow } from "../src/lib/research-eval-store.ts";
import {
  buildResearchEvalProductBatchDataset,
  RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION
} from "../src/lib/research-eval-product-batch.ts";
import { RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION } from "../src/lib/research-eval-product-lineage.ts";
import { resolveResearchEvalDatasetDescriptor } from "../src/lib/research-eval-dataset-registry.ts";
import { issueResearchEvalZeroExternalCapability } from "../src/lib/research-eval-zero-external-capability.ts";
import {
  createResearchEvalProductTraceInputHash,
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
  RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER
} from "../src/lib/research-eval-model.ts";
import { researchEvalSeedSha256 } from "../src/lib/research-eval-seed-dataset.ts";

function runRow(): ResearchEvalRunRow {
  const now = new Date();
  return {
    id: 31, publicId: "10000000-0000-4000-8000-000000000031", projectId: 1, datasetId: 2,
    datasetHash: RESEARCH_EVAL_SEED_DATASET_HASH, status: "running", phase: "prepare", version: 2,
    requestKey: "request-key", requestHash: "b".repeat(64),
    candidateModelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
    judgeModelAlias: "server-rule-evaluator", processingPolicyVersion: "research-eval-seed-replay.v1",
    versionBundleHash: "c".repeat(64), fixtureBundleHash: "d".repeat(64), sourceCommit: "e".repeat(40),
    migrationHead: "0043_eval", runtimeImageDigest: `sha256:${"f".repeat(64)}`,
    confirmedBy: 1, candidateConfirmedAt: now, judgeConfirmedAt: now,
    maxCandidateCalls: 1, maxJudgeCalls: 2, maxInputTokens: 1, maxOutputTokens: 1,
    maxCostMicros: 1, maxWallTimeMs: 60_000, usedCandidateCalls: 0, usedJudgeCalls: 0,
    usedInputTokens: 0, usedOutputTokens: 0, usedCostMicros: 0,
    reservedCandidateCalls: 0, reservedJudgeCalls: 0, reservedInputTokens: 0,
    reservedOutputTokens: 0, reservedCostMicros: 0, activeWallTimeMs: 0,
    leaseOwner: "worker", leaseExpiresAt: new Date(Date.now() + 30_000), heartbeatAt: now,
    nextAttemptAt: null, errorCategory: null, createdBy: 1, startedAt: now, completedAt: null,
    createdAt: now, updatedAt: now
  };
}

function dependencies(): ResearchEvalWorkerDependencies {
  return {
    claim: async () => runRow(),
    renew: async () => true,
    prepare: async () => ({
      status: "ready",
      datasetHash: RESEARCH_EVAL_SEED_DATASET_HASH,
      candidateModelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
      runCaseId: 41,
      modelCallId: 51,
      inputHash: "9".repeat(64),
      reservationId: 71,
      reservationRequestHash: "8".repeat(64),
      trace: {
        agentRunId: 61,
        bindingVersion: 2,
        bindingHash: "a".repeat(64),
        goal: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
        answer: "研究范围为中国高校治理，限定近五年。"
      }
    }),
    execute: executeResearchEvalSeedReplay,
    complete: async (input) => {
      assert.equal(input.prepared?.runCaseId, 41);
      assert.equal(input.prepared?.modelCallId, 51);
      assert.equal(input.prepared?.inputHash, "9".repeat(64));
      assert.equal(input.prepared?.reservationId, 71);
      assert.equal(input.prepared?.reservationRequestHash, "8".repeat(64));
      assert.deepEqual(input.execution?.signals, {
        governanceRetained: true,
        chinaHigherEducationRetained: true,
        lastFiveYearsRetained: true,
        allScopeConstraintsRetained: true,
        topicContinuity: true
      });
      return "completed";
    },
    fail: async () => true
  };
}

test("worker 仅在 seed ready 后执行回放并原样携带 prepared CAS", async () => {
  assert.equal(await runOneResearchEval({
    owner: "worker",
    leaseMs: 60_000,
    dependencies: dependencies()
  }), "completed");
});

test("worker 收到 seed stale 后不再执行或 complete", async () => {
  const deps = dependencies();
  let executeCalls = 0;
  let completeCalls = 0;
  deps.prepare = async () => ({ status: "stale" });
  deps.execute = async (input) => { executeCalls += 1; return executeResearchEvalSeedReplay(input); };
  deps.complete = async () => { completeCalls += 1; return "completed"; };
  assert.equal(await runOneResearchEval({ owner: "worker", leaseMs: 60_000, dependencies: deps }), "stale");
  assert.equal(executeCalls, 0);
  assert.equal(completeCalls, 0);
});

test("worker 将 seed 契约错误归类后交给 store fail 收口", async () => {
  const deps = dependencies();
  let failureCategory = "";
  deps.prepare = async () => {
    const ready = await dependencies().prepare({ runId: 31, owner: "worker" });
    assert.ok(ready?.status === "ready");
    return { ...ready, candidateModelAlias: "drifted-alias" };
  };
  deps.fail = async (input) => { failureCategory = input.category; return true; };
  assert.equal(await runOneResearchEval({ owner: "worker", leaseMs: 60_000, dependencies: deps }), "failed");
  assert.equal(failureCategory, "seed_model_alias_mismatch");
});

test("worker 复用同一租约与 complete 通道执行零外发 Judge 双顺序账本", async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  let seedExecutions = 0;
  let judgeExecutions = 0;
  let renewals = 0;
  const candidate = {
    modelCallId: 81,
    inputHash: "1".repeat(64),
    reservationId: 91,
    reservationRequestHash: "2".repeat(64)
  };
  const judgeAb = {
    modelCallId: 82,
    inputHash: "3".repeat(64),
    reservationId: 92,
    reservationRequestHash: "4".repeat(64)
  };
  const judgeBa = {
    modelCallId: 83,
    inputHash: "5".repeat(64),
    reservationId: 93,
    reservationRequestHash: "6".repeat(64)
  };
  const deps: ResearchEvalWorkerDependencies = {
    claim: async () => ({ ...runRow(), datasetHash: RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH }),
    renew: async () => { renewals += 1; return true; },
    prepare: async () => ({
      status: "ready",
      kind: "judge_canary",
      datasetHash: RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
      caseHash: RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
      runCaseId: 71,
      modelCallId: candidate.modelCallId,
      inputHash: candidate.inputHash,
      reservationId: candidate.reservationId,
      reservationRequestHash: candidate.reservationRequestHash,
      candidate,
      judgeAb,
      judgeBa
    }),
    execute: async (input) => { seedExecutions += 1; return executeResearchEvalSeedReplay(input); },
    executeJudge: async (input) => { judgeExecutions += 1; return executeResearchEvalJudgeCanary(input); },
    complete: async (input) => {
      assert.equal(input.prepared?.kind, "judge_canary");
      assert.ok(input.execution && "aggregate" in input.execution);
      assert.equal(input.execution.aggregate.outcome, "candidate_a");
      return "completed";
    },
    fail: async () => true
  };
  try {
    assert.equal(await runOneResearchEval({ owner: "worker", leaseMs: 60_000, dependencies: deps }), "completed");
    assert.equal(renewals, 1);
    assert.equal(seedExecutions, 0);
    assert.equal(judgeExecutions, 1);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test("worker 只把 store 锁内签发的 product batch capability 交给固定执行器并返回 progressed", async () => {
  const sources = [1, 2].map((index) => ({
    goal: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
    answer: `生成式人工智能对近五年中国高校治理的影响。batch-${index}`,
    bindingHash: researchEvalSeedSha256(`worker-binding-${index}`),
    productLineage: {
      contractVersion: RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION,
      manifestHash: researchEvalSeedSha256(`worker-lineage-${index}`),
      sourceCount: 1,
      claimCount: 1,
      evidenceCount: 1,
      artifactCount: 1
    }
  }));
  const bundle = buildResearchEvalProductBatchDataset(sources);
  const descriptor = resolveResearchEvalDatasetDescriptor({
    dataset: {
      status: "published",
      datasetVersion: bundle.datasetVersion,
      schemaVersion: bundle.manifest.schemaVersion,
      maturity: "seed",
      manifestHash: bundle.manifestHash,
      manifestDocument: bundle.manifest,
      fixtureBundleHash: bundle.fixtureBundleHash,
      caseCount: bundle.cases.length
    },
    cases: bundle.cases
  });
  const trace = {
    agentRunId: 61,
    bindingVersion: 2,
    bindingHash: sources[0]!.bindingHash,
    goal: sources[0]!.goal,
    answer: sources[0]!.answer
  };
  const frozenCase = bundle.cases.find((item) => item.fixtureHash
    === descriptor.cases.find((candidate) => candidate.ordinal === 0)!.fixtureHash)!;
  const traceInputHash = createResearchEvalProductTraceInputHash(trace);
  const identity = {
    executionMode: "zero_external" as const,
    datasetHash: descriptor.datasetHash,
    caseHash: frozenCase.caseHash,
    fixtureHash: frozenCase.fixtureHash,
    traceInputHash,
    processingPolicyVersion: RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
    candidateModelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
    modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
    providerAlias: RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER
  };
  const capability = issueResearchEvalZeroExternalCapability({
    descriptor,
    caseHash: frozenCase.caseHash,
    fixtureHash: frozenCase.fixtureHash,
    traceInputHash
  });
  let seedExecutions = 0;
  const deps: ResearchEvalWorkerDependencies = {
    claim: async () => ({
      ...runRow(),
      datasetHash: bundle.manifestHash,
      fixtureBundleHash: bundle.fixtureBundleHash,
      processingPolicyVersion: RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION
    }),
    renew: async () => true,
    prepare: async () => ({
      status: "ready",
      kind: "product_trace_batch",
      datasetHash: bundle.manifestHash,
      caseHash: frozenCase.caseHash,
      fixtureHash: frozenCase.fixtureHash,
      candidateModelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
      runCaseId: 41,
      modelCallId: 51,
      inputHash: traceInputHash,
      reservationId: 71,
      reservationRequestHash: "8".repeat(64),
      trace,
      capability,
      identity
    }),
    execute: async (input) => { seedExecutions += 1; return executeResearchEvalSeedReplay(input); },
    complete: async (input) => {
      assert.equal(input.prepared?.kind, "product_trace_batch");
      assert.equal(input.execution?.receipt.inputHash, traceInputHash);
      return "progressed";
    },
    fail: async () => true
  };

  assert.equal(await runOneResearchEval({ owner: "worker", leaseMs: 60_000, dependencies: deps }), "progressed");
  assert.equal(seedExecutions, 0);
});
