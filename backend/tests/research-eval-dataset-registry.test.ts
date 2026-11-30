import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RESEARCH_EVAL_CANARY_CASES,
  RESEARCH_EVAL_CANARY_DATASET_VERSION,
  RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH,
  RESEARCH_EVAL_CANARY_MANIFEST,
  RESEARCH_EVAL_CANARY_MANIFEST_HASH,
  RESEARCH_EVAL_CANARY_SCHEMA_VERSION,
  researchEvalSha256
} from "../src/lib/research-eval-canary.ts";
import {
  RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_CASE,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_KEY,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_MANIFEST,
  RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION
} from "../src/lib/research-eval-judge-canary.ts";
import {
  buildResearchEvalProductBatchDataset,
  type ResearchEvalProductBatchBundle,
  type ResearchEvalProductBatchSource
} from "../src/lib/research-eval-product-batch.ts";
import {
  resolveResearchEvalDatasetDescriptor,
  resolveResearchEvalHistoricalDatasetDescriptor,
  ResearchEvalDatasetRegistryError
} from "../src/lib/research-eval-dataset-registry.ts";
import { RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION } from "../src/lib/research-eval-product-lineage.ts";
import {
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
  RESEARCH_EVAL_SEED_CASE,
  RESEARCH_EVAL_SEED_CASE_HASH,
  RESEARCH_EVAL_SEED_CASE_KEY,
  RESEARCH_EVAL_SEED_CASE_VERSION,
  RESEARCH_EVAL_SEED_DATASET_HASH,
  RESEARCH_EVAL_SEED_DATASET_VERSION,
  RESEARCH_EVAL_SEED_FIXTURE_BUNDLE_HASH,
  RESEARCH_EVAL_SEED_FIXTURE_HASH,
  RESEARCH_EVAL_SEED_MANIFEST,
  RESEARCH_EVAL_SEED_SCHEMA_VERSION,
  researchEvalSeedSha256
} from "../src/lib/research-eval-seed-dataset.ts";

function source(index: number): ResearchEvalProductBatchSource {
  return {
    goal: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
    answer: `生成式人工智能影响中国高校治理，讨论近五年趋势。case-${index}`,
    bindingHash: researchEvalSeedSha256(`registry-binding-${index}`),
    productLineage: {
      contractVersion: RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION,
      manifestHash: researchEvalSeedSha256(`registry-lineage-${index}`),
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
    cases: bundle.cases.map((item) => ({
      caseKey: item.caseKey,
      caseVersion: item.caseVersion,
      taskKind: item.taskKind,
      ordinal: item.ordinal,
      caseHash: item.caseHash,
      fixtureHash: item.fixtureHash,
      definitionDocument: item.definitionDocument
    }))
  };
}

function canaryCases() {
  return RESEARCH_EVAL_CANARY_CASES.map((definition) => ({
    caseKey: definition.caseKey,
    caseVersion: "1",
    taskKind: definition.taskKind,
    ordinal: definition.ordinal,
    caseHash: researchEvalSha256({
      caseKey: definition.caseKey,
      taskKind: definition.taskKind,
      code: definition.code,
      metric: definition.metric,
      tracePolicy: definition.tracePolicy
    }),
    fixtureHash: researchEvalSha256({ code: definition.code, tracePolicy: definition.tracePolicy }),
    definitionDocument: definition
  }));
}

function seedCases() {
  return [{
    caseKey: RESEARCH_EVAL_SEED_CASE_KEY,
    caseVersion: RESEARCH_EVAL_SEED_CASE_VERSION,
    taskKind: RESEARCH_EVAL_SEED_CASE.taskKind,
    ordinal: 0,
    caseHash: RESEARCH_EVAL_SEED_CASE_HASH,
    fixtureHash: RESEARCH_EVAL_SEED_FIXTURE_HASH,
    definitionDocument: RESEARCH_EVAL_SEED_CASE
  }];
}

function judgeCases() {
  return [{
    caseKey: RESEARCH_EVAL_JUDGE_CANARY_CASE_KEY,
    caseVersion: RESEARCH_EVAL_JUDGE_CANARY_CASE_VERSION,
    taskKind: RESEARCH_EVAL_JUDGE_CANARY_CASE.taskKind,
    ordinal: 0,
    caseHash: RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
    fixtureHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
    definitionDocument: RESEARCH_EVAL_JUDGE_CANARY_CASE
  }];
}

test("descriptor registry 对 batch 固定真实性边界，不把 manifest 当授权", () => {
  const bundle = buildResearchEvalProductBatchDataset([source(1), source(2), source(3)]);
  const descriptor = resolveResearchEvalDatasetDescriptor(registryInput(bundle));

  assert.equal(descriptor.datasetKind, "product_trace_batch");
  assert.equal(descriptor.executionKind, "product_trace_batch");
  assert.equal(descriptor.datasetHash, bundle.manifestHash);
  assert.equal(descriptor.caseCount, 3);
  assert.equal(descriptor.goldEligible, false);
  assert.equal(descriptor.externalProcessing, false);
  assert.equal(descriptor.realJudgeCalls, 0);
  assert.equal(descriptor.original32Coverage, 0);
  assert.equal(Object.isFrozen(descriptor), true);
  assert.equal(Object.isFrozen(descriptor.cases), true);
});

test("descriptor registry 对 unknown、未发布、manifest/definition 漂移全部 fail closed", () => {
  const bundle = buildResearchEvalProductBatchDataset([source(1), source(2)]);
  const valid = registryInput(bundle);
  assert.throws(() => resolveResearchEvalDatasetDescriptor({
    dataset: {
      ...valid.dataset,
      manifestHash: "f".repeat(64),
      manifestDocument: { schemaVersion: "unknown.v1" }
    },
    cases: seedCases()
  }), ResearchEvalDatasetRegistryError);
  assert.throws(() => resolveResearchEvalDatasetDescriptor({
    ...valid,
    dataset: { ...valid.dataset, status: "draft" as const }
  }), /published/);

  const privilegedManifest = {
    ...bundle.manifest,
    goldEligible: true,
    externalProcessing: true,
    realJudgeCalls: 1,
    original32Coverage: 32
  };
  assert.throws(() => resolveResearchEvalDatasetDescriptor({
    ...valid,
    dataset: {
      ...valid.dataset,
      manifestHash: researchEvalSeedSha256(privilegedManifest),
      manifestDocument: privilegedManifest
    }
  }), /真实性边界/);

  const unsafeDefinition = { ...bundle.cases[0]!.definitionDocument, answer: "raw-answer" };
  const unsafeCaseHash = researchEvalSeedSha256(unsafeDefinition);
  const unsafeCases = bundle.cases.map((item, index) => index === 0 ? {
    ...item,
    caseHash: unsafeCaseHash,
    definitionDocument: unsafeDefinition
  } : item);
  const unsafeManifest = {
    ...bundle.manifest,
    cases: bundle.manifest.cases.map((item, index) => index === 0
      ? { ...item, caseHash: unsafeCaseHash }
      : item)
  };
  assert.throws(() => resolveResearchEvalDatasetDescriptor({
    dataset: {
      ...valid.dataset,
      manifestHash: researchEvalSeedSha256(unsafeManifest),
      manifestDocument: unsafeManifest
    },
    cases: unsafeCases
  }), /definition/);
});

test("descriptor registry 保持 legacy S1 精确识别且同样不冒充 gold/Judge/32 runtime", () => {
  const descriptor = resolveResearchEvalDatasetDescriptor({
    dataset: {
      status: "published",
      datasetVersion: RESEARCH_EVAL_SEED_DATASET_VERSION,
      schemaVersion: RESEARCH_EVAL_SEED_SCHEMA_VERSION,
      maturity: "seed",
      manifestHash: RESEARCH_EVAL_SEED_DATASET_HASH,
      manifestDocument: RESEARCH_EVAL_SEED_MANIFEST,
      fixtureBundleHash: RESEARCH_EVAL_SEED_FIXTURE_BUNDLE_HASH,
      caseCount: 1
    },
    cases: seedCases()
  });
  assert.deepEqual({
    kind: descriptor.datasetKind,
    gold: descriptor.goldEligible,
    external: descriptor.externalProcessing,
    judge: descriptor.realJudgeCalls,
    original32: descriptor.original32Coverage
  }, { kind: "seed", gold: false, external: false, judge: 0, original32: 0 });
});

test("descriptor registry 保持 legacy infrastructure/Judge canary 精确识别", () => {
  const canary = resolveResearchEvalDatasetDescriptor({
    dataset: {
      status: "published",
      datasetVersion: RESEARCH_EVAL_CANARY_DATASET_VERSION,
      schemaVersion: RESEARCH_EVAL_CANARY_SCHEMA_VERSION,
      maturity: "canary",
      manifestHash: RESEARCH_EVAL_CANARY_MANIFEST_HASH,
      manifestDocument: RESEARCH_EVAL_CANARY_MANIFEST,
      fixtureBundleHash: RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH,
      caseCount: RESEARCH_EVAL_CANARY_CASES.length
    },
    cases: canaryCases()
  });
  const judge = resolveResearchEvalDatasetDescriptor({
    dataset: {
      status: "published",
      datasetVersion: RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
      schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION,
      maturity: "canary",
      manifestHash: RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
      manifestDocument: RESEARCH_EVAL_JUDGE_CANARY_MANIFEST,
      fixtureBundleHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH,
      caseCount: 1
    },
    cases: judgeCases()
  });

  assert.equal(canary.executionKind, "infrastructure_canary");
  assert.equal(canary.caseCount, RESEARCH_EVAL_CANARY_CASES.length);
  assert.equal(judge.executionKind, "judge_ledger_canary");
  assert.equal(judge.realJudgeCalls, 0);
});

test("descriptor registry 仅为不可变历史读取接受 retired，执行与 draft 仍 fail closed", () => {
  const retired = {
    dataset: {
      status: "retired" as const,
      datasetVersion: RESEARCH_EVAL_CANARY_DATASET_VERSION,
      schemaVersion: RESEARCH_EVAL_CANARY_SCHEMA_VERSION,
      maturity: "canary" as const,
      manifestHash: RESEARCH_EVAL_CANARY_MANIFEST_HASH,
      manifestDocument: RESEARCH_EVAL_CANARY_MANIFEST,
      fixtureBundleHash: RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH,
      caseCount: RESEARCH_EVAL_CANARY_CASES.length
    },
    cases: canaryCases()
  };
  assert.throws(() => resolveResearchEvalDatasetDescriptor(retired), /published/,
    "retired dataset 不能重新进入执行路径");
  assert.equal(resolveResearchEvalHistoricalDatasetDescriptor(retired).datasetKind, "canary");
  assert.throws(() => resolveResearchEvalHistoricalDatasetDescriptor({
    ...retired,
    dataset: { ...retired.dataset, status: "draft" as const }
  }), /published/, "draft dataset 不能伪装成历史已发布证据");
  assert.throws(() => resolveResearchEvalHistoricalDatasetDescriptor({
    ...retired,
    cases: retired.cases.slice(1)
  }), /case ledger/, "retired 历史读取仍必须完整验证全部用例账本");
});

test("descriptor registry 对三类 legacy case ledger 的 missing/extra/任一字段漂移 fail closed", () => {
  const fixtures = [{
    name: "infrastructure canary",
    dataset: {
      status: "published" as const,
      datasetVersion: RESEARCH_EVAL_CANARY_DATASET_VERSION,
      schemaVersion: RESEARCH_EVAL_CANARY_SCHEMA_VERSION,
      maturity: "canary" as const,
      manifestHash: RESEARCH_EVAL_CANARY_MANIFEST_HASH,
      manifestDocument: RESEARCH_EVAL_CANARY_MANIFEST,
      fixtureBundleHash: RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH,
      caseCount: RESEARCH_EVAL_CANARY_CASES.length
    },
    cases: canaryCases()
  }, {
    name: "S1 seed",
    dataset: {
      status: "published" as const,
      datasetVersion: RESEARCH_EVAL_SEED_DATASET_VERSION,
      schemaVersion: RESEARCH_EVAL_SEED_SCHEMA_VERSION,
      maturity: "seed" as const,
      manifestHash: RESEARCH_EVAL_SEED_DATASET_HASH,
      manifestDocument: RESEARCH_EVAL_SEED_MANIFEST,
      fixtureBundleHash: RESEARCH_EVAL_SEED_FIXTURE_BUNDLE_HASH,
      caseCount: 1
    },
    cases: seedCases()
  }, {
    name: "Judge canary",
    dataset: {
      status: "published" as const,
      datasetVersion: RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
      schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION,
      maturity: "canary" as const,
      manifestHash: RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
      manifestDocument: RESEARCH_EVAL_JUDGE_CANARY_MANIFEST,
      fixtureBundleHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH,
      caseCount: 1
    },
    cases: judgeCases()
  }];
  const drifts = [
    { field: "caseKey", value: "drifted-case" },
    { field: "caseVersion", value: "999" },
    { field: "taskKind", value: "artifact" },
    { field: "ordinal", value: 99 },
    { field: "caseHash", value: "f".repeat(64) },
    { field: "fixtureHash", value: "e".repeat(64) },
    { field: "definitionDocument", value: { rawAnswer: "must-fail" } }
  ] as const;

  for (const fixture of fixtures) {
    assert.doesNotThrow(() => resolveResearchEvalDatasetDescriptor(fixture), `${fixture.name} valid ledger`);
    assert.throws(() => resolveResearchEvalDatasetDescriptor({ ...fixture, cases: [] }), /case ledger/,
      `${fixture.name} missing ledger`);
    assert.throws(() => resolveResearchEvalDatasetDescriptor({
      ...fixture,
      cases: [...fixture.cases, fixture.cases[0]!]
    }), /case ledger/, `${fixture.name} extra ledger`);
    for (const drift of drifts) {
      assert.throws(() => resolveResearchEvalDatasetDescriptor({
        ...fixture,
        cases: fixture.cases.map((item, index) => index === 0
          ? { ...item, [drift.field]: drift.value }
          : item)
      }), /case ledger/, `${fixture.name} ${drift.field} drift`);
    }
  }
});
