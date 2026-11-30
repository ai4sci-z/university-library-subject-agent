import assert from "node:assert/strict";
import { test } from "node:test";
import {
  loadResearchEvalRuntimeIdentity,
  RESEARCH_EVAL_CANARY_CASES,
  RESEARCH_EVAL_CANARY_MANIFEST,
  RESEARCH_EVAL_CANARY_MANIFEST_HASH,
  researchEvalCanaryVersionBundleHash,
  researchEvalSha256
} from "../src/lib/research-eval-canary.ts";
import { runOneResearchEval, type ResearchEvalWorkerDependencies } from "../src/lib/research-eval-worker.ts";
import type { ResearchEvalRunRow } from "../src/lib/research-eval-store.ts";

const identityEnv = {
  RESEARCH_EVAL_SOURCE_COMMIT: "a".repeat(40),
  RESEARCH_EVAL_MIGRATION_HEAD: "0030_tricky_wild_child",
  RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST: `sha256:${"b".repeat(64)}`
} as NodeJS.ProcessEnv;

test("科研评测 canary 清单有四条确定性无出站用例与稳定哈希", () => {
  assert.equal(RESEARCH_EVAL_CANARY_CASES.length, 4);
  assert.equal(RESEARCH_EVAL_CANARY_MANIFEST.externalProcessing, false);
  assert.equal(new Set(RESEARCH_EVAL_CANARY_CASES.map((item) => item.caseKey)).size, 4);
  assert.equal(researchEvalSha256(RESEARCH_EVAL_CANARY_MANIFEST), RESEARCH_EVAL_CANARY_MANIFEST_HASH);
  assert.match(researchEvalCanaryVersionBundleHash(loadResearchEvalRuntimeIdentity(identityEnv)), /^[0-9a-f]{64}$/);
});

test("科研评测运行身份缺源码、迁移或镜像 digest 时 fail closed", () => {
  assert.throws(() => loadResearchEvalRuntimeIdentity({ ...identityEnv, RESEARCH_EVAL_SOURCE_COMMIT: "dev" }), /SOURCE_COMMIT/);
  assert.throws(() => loadResearchEvalRuntimeIdentity({ ...identityEnv, RESEARCH_EVAL_MIGRATION_HEAD: "" }), /MIGRATION_HEAD/);
  assert.throws(() => loadResearchEvalRuntimeIdentity({ ...identityEnv, RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST: "latest" }), /IMAGE_DIGEST/);
});

function runRow(): ResearchEvalRunRow {
  const now = new Date();
  return {
    id: 7, publicId: "10000000-0000-4000-8000-000000000007", projectId: 1, datasetId: 2,
    datasetHash: "a".repeat(64), status: "running", phase: "prepare", version: 2,
    requestKey: "request-key", requestHash: "b".repeat(64), candidateModelAlias: "internal-a",
    judgeModelAlias: "internal-b", processingPolicyVersion: "deterministic-no-egress.v1",
    versionBundleHash: "c".repeat(64), fixtureBundleHash: "d".repeat(64), sourceCommit: "e".repeat(40),
    migrationHead: "0030_tricky_wild_child", runtimeImageDigest: `sha256:${"f".repeat(64)}`,
    confirmedBy: 1, candidateConfirmedAt: now, judgeConfirmedAt: now,
    maxCandidateCalls: 1, maxJudgeCalls: 2, maxInputTokens: 1, maxOutputTokens: 1,
    maxCostMicros: 1, maxWallTimeMs: 60_000, usedCandidateCalls: 0, usedJudgeCalls: 0,
    usedInputTokens: 0, usedOutputTokens: 0, usedCostMicros: 0, activeWallTimeMs: 0,
    leaseOwner: "worker", leaseExpiresAt: new Date(Date.now() + 30_000), heartbeatAt: now,
    nextAttemptAt: null, errorCategory: null, createdBy: 1, startedAt: now, completedAt: null,
    createdAt: now, updatedAt: now
  };
}

test("科研评测 worker 的成功与失败均由 store CAS 收口，不执行模型调用", async () => {
  let completeCalls = 0;
  let failCalls = 0;
  const dependencies: ResearchEvalWorkerDependencies = {
    claim: async () => runRow(),
    renew: async () => true,
    prepare: async () => null,
    execute: async () => { throw new Error("canary must not execute"); },
    complete: async (input) => {
      assert.equal(input.execution, null);
      assert.equal(input.prepared, null);
      completeCalls += 1;
      return "completed";
    },
    fail: async () => { failCalls += 1; return true; }
  };
  assert.equal(await runOneResearchEval({ owner: "worker", leaseMs: 60_000, dependencies }), "completed");
  assert.equal(completeCalls, 1);
  assert.equal(failCalls, 0);

  dependencies.complete = async () => { throw new Error("internal sentinel must not escape"); };
  assert.equal(await runOneResearchEval({ owner: "worker", leaseMs: 60_000, dependencies }), "failed");
  assert.equal(failCalls, 1);
});
