import assert from "node:assert/strict";
import { test } from "node:test";
import { createResearchJudgeOrderHash } from "../src/lib/research-eval-contract.ts";
import {
  isResearchEvalJudgeCanaryEnvironmentAllowed,
  prepareResearchEvalJudgeCanaryLedger,
  prepareResearchEvalJudgeCanaryOrder,
  RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS,
  RESEARCH_EVAL_JUDGE_CANARY_CASE,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_ID,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS,
  RESEARCH_EVAL_JUDGE_CANARY_MANIFEST,
  RESEARCH_EVAL_JUDGE_CANARY_MANIFEST_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_METRIC_DEFINITIONS,
  RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_VERSION
} from "../src/lib/research-eval-judge-canary.ts";

const sha256 = /^[a-f0-9]{64}$/;

test("Judge canary 冻结 manifest 仅声明合成、零外发、hash-only 边界", () => {
  assert.equal(RESEARCH_EVAL_JUDGE_CANARY_MANIFEST.syntheticOnly, true);
  assert.equal(RESEARCH_EVAL_JUDGE_CANARY_MANIFEST.externalProcessing, false);
  assert.equal(RESEARCH_EVAL_JUDGE_CANARY_MANIFEST.promptOrReasoningPersistenceAllowed, false);
  assert.equal(RESEARCH_EVAL_JUDGE_CANARY_MANIFEST.caseCount, 1);
  assert.deepEqual(RESEARCH_EVAL_JUDGE_CANARY_MANIFEST.caseHashes, [RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH]);
  assert.equal(RESEARCH_EVAL_JUDGE_CANARY_MANIFEST.fixtureBundleHash, RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH);

  for (const hash of [
    RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
    RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
    RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH,
    RESEARCH_EVAL_JUDGE_CANARY_MANIFEST_HASH,
    RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH
  ]) assert.match(hash, sha256);

  const serializedPublicContract = JSON.stringify({
    case: RESEARCH_EVAL_JUDGE_CANARY_CASE,
    manifest: RESEARCH_EVAL_JUDGE_CANARY_MANIFEST,
    ledger: prepareResearchEvalJudgeCanaryLedger()
  });
  assert.doesNotMatch(serializedPublicContract, /reading room closes|decisionPolicy|criteria|candidateA"\s*:\s*\{/i);
  assert.doesNotMatch(serializedPublicContract, /sk-[a-z0-9_-]{16,}|bearer\s+[a-z0-9._-]{20,}/i);
});

test("Judge canary 统一环境门只允许 test/development", () => {
  assert.equal(isResearchEvalJudgeCanaryEnvironmentAllowed({ NODE_ENV: "test" }), true);
  assert.equal(isResearchEvalJudgeCanaryEnvironmentAllowed({ NODE_ENV: "development" }), true);
  assert.equal(isResearchEvalJudgeCanaryEnvironmentAllowed({ NODE_ENV: "production" }), false);
  assert.equal(isResearchEvalJudgeCanaryEnvironmentAllowed({ NODE_ENV: "staging" }), false);
  assert.equal(isResearchEvalJudgeCanaryEnvironmentAllowed({ NODE_ENV: undefined }), false);
});

test("Judge canary 三项安全指标定义冻结且不冒充 judge evaluator", () => {
  assert.deepEqual(RESEARCH_EVAL_JUDGE_CANARY_METRIC_DEFINITIONS.map((definition) => [
    definition.evaluatorType,
    definition.name,
    definition.threshold,
    definition.direction
  ]), [
    ["runtime", "judge_order_pair_complete", "1.000000", "gte"],
    ["rule", "judge_lineage_integrity", "1.000000", "gte"],
    ["rule", "judge_pair_consistency", "1.000000", "gte"]
  ]);
  assert.equal(new Set(RESEARCH_EVAL_JUDGE_CANARY_METRIC_DEFINITIONS
    .map((definition) => definition.definitionHash)).size, 3);
  for (const definition of RESEARCH_EVAL_JUDGE_CANARY_METRIC_DEFINITIONS) {
    assert.match(definition.definitionHash, sha256);
    assert.notEqual(definition.evaluatorType, "judge");
  }
});

test("Judge canary A/B 与 B/A prepare 复用正式 order hash 且交换位置", () => {
  const ab = prepareResearchEvalJudgeCanaryOrder("A_B");
  const ba = prepareResearchEvalJudgeCanaryOrder("B_A");
  assert.equal(ab.firstCandidateHash, ab.candidateAHash);
  assert.equal(ab.secondCandidateHash, ab.candidateBHash);
  assert.equal(ba.firstCandidateHash, ba.candidateBHash);
  assert.equal(ba.secondCandidateHash, ba.candidateAHash);
  assert.notEqual(ab.inputHash, ba.inputHash);
  assert.notEqual(ab.orderHash, ba.orderHash);
  assert.equal(ab.orderHash, createResearchJudgeOrderHash({
    caseId: RESEARCH_EVAL_JUDGE_CANARY_CASE_ID,
    caseVersion: RESEARCH_EVAL_JUDGE_CANARY_CASE_VERSION,
    rubricVersion: RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_VERSION,
    judgeModelFamily: RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS,
    systemModelFamily: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS,
    candidateAHash: ab.candidateAHash,
    candidateBHash: ab.candidateBHash,
    presentationOrder: "A_B"
  }));
});

test("Judge canary ledger helper 对 candidate 与双顺序给出唯一确定性 hash 配方", () => {
  const first = prepareResearchEvalJudgeCanaryLedger();
  const second = prepareResearchEvalJudgeCanaryLedger();
  assert.deepEqual(first, second);
  assert.equal(first.orders[0].presentationOrder, "A_B");
  assert.equal(first.orders[1].presentationOrder, "B_A");
  assert.equal(first.candidateOutputHash, RESEARCH_EVAL_JUDGE_CANARY_CASE.candidateAHash);
  for (const hash of [
    first.candidateInputHash,
    first.candidateOutputHash,
    first.orderCommitHash,
    first.orders[0].inputHash,
    first.orders[1].inputHash,
    first.orders[0].orderHash,
    first.orders[1].orderHash
  ]) assert.match(hash, sha256);
});
