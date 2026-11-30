import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildResearchEvalProductBatchDataset,
  RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
  type ResearchEvalProductBatchSource
} from "../src/lib/research-eval-product-batch.ts";
import { resolveResearchEvalDatasetDescriptor } from "../src/lib/research-eval-dataset-registry.ts";
import { RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION } from "../src/lib/research-eval-product-lineage.ts";
import {
  assertResearchEvalProviderDispatchCapability,
  createResearchEvalProviderDispatchCapabilityTestAdapter,
  type ResearchEvalProviderDispatchCapability
} from "../src/lib/research-eval-provider-registry.ts";
import {
  assertResearchEvalZeroExternalCapability,
  issueResearchEvalZeroExternalCapability,
  RESEARCH_EVAL_ZERO_EXTERNAL_CAPABILITY_CONTRACT_VERSION,
  type ResearchEvalZeroExternalCapability
} from "../src/lib/research-eval-zero-external-capability.ts";
import {
  createResearchEvalProductTraceInputHash,
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
  RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER,
  type ResearchEvalProductTraceInput
} from "../src/lib/research-eval-model.ts";
import {
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
  researchEvalSeedSha256
} from "../src/lib/research-eval-seed-dataset.ts";

function source(index: number): ResearchEvalProductBatchSource {
  return {
    goal: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
    answer: `近五年生成式人工智能对中国高校治理的影响。capability-${index}`,
    bindingHash: researchEvalSeedSha256(`cap-binding-${index}`),
    productLineage: {
      contractVersion: RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION,
      manifestHash: researchEvalSeedSha256(`cap-lineage-${index}`),
      sourceCount: 1,
      claimCount: 1,
      evidenceCount: 1,
      artifactCount: 1
    }
  };
}

function withEnvironment(name: string, value: string | undefined, run: () => void): void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try { run(); } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

test("zero-external capability 只能从 registry 已验证 descriptor 签发并绑定到单案", () => {
  const bundle = buildResearchEvalProductBatchDataset([source(1), source(2)]);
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
  const first = bundle.cases[0]!;
  const second = bundle.cases[1]!;
  const trace: ResearchEvalProductTraceInput = {
    agentRunId: 1,
    bindingVersion: 1,
    bindingHash: researchEvalSeedSha256("capability-trace-binding"),
    goal: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
    answer: "近五年生成式人工智能对中国高校治理的影响。"
  };
  const traceInputHash = createResearchEvalProductTraceInputHash(trace);
  const identity = {
    datasetHash: bundle.manifestHash,
    caseHash: first.caseHash,
    fixtureHash: first.fixtureHash,
    processingPolicyVersion: RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
    candidateModelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
    modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
    providerAlias: RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER,
    traceInputHash,
    executionMode: "zero_external" as const
  };
  const capability = issueResearchEvalZeroExternalCapability({
    descriptor,
    caseHash: first.caseHash,
    fixtureHash: first.fixtureHash,
    traceInputHash
  });

  assert.equal(capability.contractVersion, RESEARCH_EVAL_ZERO_EXTERNAL_CAPABILITY_CONTRACT_VERSION);
  assert.equal(capability.externalProcessing, false);
  assert.equal(capability.authorityScope, "structural_contract_only");
  assert.equal(capability.databaseAuthority, false);
  assert.equal(capability.endToEndEgressEnforced, false);
  assert.doesNotThrow(() => assertResearchEvalZeroExternalCapability(capability, identity));
  assert.throws(() => assertResearchEvalZeroExternalCapability({ ...capability }, identity), /结构合同 capability/);
  assert.throws(() => assertResearchEvalZeroExternalCapability(capability, {
    ...identity,
    caseHash: second.caseHash,
    fixtureHash: second.fixtureHash
  }), /结构合同 capability/);
  assert.throws(() => issueResearchEvalZeroExternalCapability({
    descriptor,
    caseHash: "f".repeat(64),
    fixtureHash: "e".repeat(64),
    traceInputHash
  }), /冻结用例/);
  assert.throws(() => issueResearchEvalZeroExternalCapability({
    descriptor,
    caseHash: first.caseHash,
    fixtureHash: first.fixtureHash,
    traceInputHash: "not-a-hash"
  }), /trace input hash/);
  assert.throws(() => issueResearchEvalZeroExternalCapability({
    descriptor: { ...descriptor } as typeof descriptor,
    caseHash: first.caseHash,
    fixtureHash: first.fixtureHash,
    traceInputHash
  }), /严格结构 resolver/);
});

test("zero-external capability 与 provider dispatch capability 互不承认", () => {
  const bundle = buildResearchEvalProductBatchDataset([source(1), source(2)]);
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
  const first = bundle.cases[0]!;
  const traceInputHash = createResearchEvalProductTraceInputHash({
    agentRunId: 1,
    bindingVersion: 1,
    bindingHash: researchEvalSeedSha256("mutual-capability-binding"),
    goal: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
    answer: "近五年生成式人工智能对中国高校治理的影响。"
  });
  const zeroExternal = issueResearchEvalZeroExternalCapability({
    descriptor,
    caseHash: first.caseHash,
    fixtureHash: first.fixtureHash,
    traceInputHash
  });

  withEnvironment("NODE_ENV", "test", () => {
    const provider = createResearchEvalProviderDispatchCapabilityTestAdapter();
    assert.throws(() => assertResearchEvalZeroExternalCapability(
      provider as unknown as ResearchEvalZeroExternalCapability,
      {
        datasetHash: bundle.manifestHash,
        caseHash: first.caseHash,
        fixtureHash: first.fixtureHash,
        processingPolicyVersion: RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
        candidateModelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
        modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
        providerAlias: RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER,
        traceInputHash,
        executionMode: "zero_external"
      }
    ), /结构合同 capability/);
    assert.throws(() => assertResearchEvalProviderDispatchCapability(
      zeroExternal as unknown as ResearchEvalProviderDispatchCapability,
      { providerAlias: RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER, modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION }
    ), /服务端签发/);
  });
});
