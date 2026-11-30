import assert from "node:assert/strict";
import { test } from "node:test";
import { RESEARCH_EVAL_SEED_METRIC_DEFINITIONS } from "../src/lib/research-eval-executor.ts";
import { RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION } from "../src/lib/research-eval-product-lineage.ts";
import {
  buildResearchEvalProductBatchDataset,
  RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND,
  RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES,
  RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES,
  researchEvalProductBatchEvaluatorContractHash,
  type ResearchEvalProductBatchSource
} from "../src/lib/research-eval-product-batch.ts";
import {
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
  researchEvalSeedSha256
} from "../src/lib/research-eval-seed-dataset.ts";

const RAW_SENTINEL = "RAW-PRODUCT-ANSWER-MUST-NOT-PERSIST";
const PRODUCT_ID_SENTINEL = "11111111-2222-4333-8444-555555555555";

function source(index: number): ResearchEvalProductBatchSource {
  return {
    goal: index % 2 === 0
      ? `  ${RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL}\n`
      : RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
    answer: `围绕生成式人工智能、中国高校治理与近五年展开。${RAW_SENTINEL}-${index}-${PRODUCT_ID_SENTINEL}`,
    bindingHash: researchEvalSeedSha256(`binding-${index}`),
    productLineage: {
      contractVersion: RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION,
      manifestHash: researchEvalSeedSha256(`lineage-${index}`),
      sourceCount: index + 1,
      claimCount: index + 2,
      evidenceCount: index + 3,
      artifactCount: index + 4
    }
  };
}

test("product batch 只接受 2–120 个完整产品 trace，并拒绝重复 fixture", () => {
  assert.equal(RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES, 2);
  assert.equal(RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES, 120);
  assert.equal(buildResearchEvalProductBatchDataset([source(1), source(2)]).manifest.caseCount, 2);
  assert.equal(
    buildResearchEvalProductBatchDataset(Array.from({ length: 120 }, (_, index) => source(index))).manifest.caseCount,
    120
  );
  assert.throws(() => buildResearchEvalProductBatchDataset([source(1)]), /2.*120/);
  assert.throws(
    () => buildResearchEvalProductBatchDataset(Array.from({ length: 121 }, (_, index) => source(index))),
    /2.*120/
  );
  assert.throws(() => buildResearchEvalProductBatchDataset([source(1), source(1)]), /重复/);
  assert.throws(() => buildResearchEvalProductBatchDataset([
    source(1),
    {
      ...source(2),
      answer: "近五年生成式人工智能对中国高校治理的另一份输出。",
      bindingHash: source(1).bindingHash,
      productLineage: {
        ...source(2).productLineage,
        manifestHash: researchEvalSeedSha256("different-lineage-for-the-same-binding")
      }
    }
  ]), /binding/);
  assert.throws(() => buildResearchEvalProductBatchDataset([
    source(1),
    { ...source(2), goal: `${RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL}附加范围` }
  ]), /canonical goal/);
  assert.throws(() => buildResearchEvalProductBatchDataset([
    source(1),
    { ...source(2), answer: " " }
  ]), /answer/);
  assert.throws(() => buildResearchEvalProductBatchDataset([
    source(1),
    {
      ...source(2),
      productLineage: { ...source(2).productLineage, artifactCount: 0 }
    }
  ]), /product lineage/);
});

test("product batch 按内容寻址且与输入顺序无关，manifest 与 definition 不保存原文或产品 ID", () => {
  const first = buildResearchEvalProductBatchDataset([source(3), source(1), source(2)]);
  const second = buildResearchEvalProductBatchDataset([source(2), source(3), source(1)]);

  assert.equal(first.manifest.datasetKind, RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND);
  assert.equal(first.manifest.caseCount, 3);
  assert.equal(first.manifestHash, second.manifestHash);
  assert.equal(first.fixtureBundleHash, second.fixtureBundleHash);
  assert.equal(first.datasetVersion, second.datasetVersion);
  assert.deepEqual(first.manifest, second.manifest);
  assert.deepEqual(first.cases, second.cases);
  assert.match(first.datasetVersion, /^research-agent-product-scope-batch\.v1\.[0-9a-f]{16}$/);

  const persisted = JSON.stringify({ manifest: first.manifest, cases: first.cases });
  assert.equal(persisted.includes(RAW_SENTINEL), false);
  assert.equal(persisted.includes(PRODUCT_ID_SENTINEL), false);
  assert.equal(persisted.includes(RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL), false);
  assert.equal(persisted.includes("\"goal\""), false);
  assert.equal(persisted.includes("\"answer\""), false);
  assert.equal(persisted.includes("agentRun"), false);
});

test("product batch 直接提交到 S1 metric definitions，不复制第二套 evaluator", () => {
  const built = buildResearchEvalProductBatchDataset([source(1), source(2)]);
  const expectedDefinitions = RESEARCH_EVAL_SEED_METRIC_DEFINITIONS.map((definition) => ({
    ...definition,
    definitionHash: researchEvalSeedSha256(definition)
  }));
  const expectedContractHash = researchEvalSeedSha256(expectedDefinitions);

  assert.equal(researchEvalProductBatchEvaluatorContractHash(), expectedContractHash);
  for (const item of built.cases) {
    assert.deepEqual(item.definitionDocument.evaluators, expectedDefinitions);
    assert.equal(item.definitionDocument.executionContract.evaluatorContractHash, expectedContractHash);
  }
});
