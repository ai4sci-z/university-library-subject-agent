import {
  assertResearchEvalDatasetDescriptor,
  type ResearchEvalDatasetDescriptor
} from "./research-eval-dataset-registry.js";
import {
  RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND,
  RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION
} from "./research-eval-product-batch.js";
import {
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
  RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER
} from "./research-eval-model.js";

export const RESEARCH_EVAL_ZERO_EXTERNAL_CAPABILITY_CONTRACT_VERSION =
  "research-eval-zero-external-capability.v1" as const;

declare const zeroExternalCapabilityBrand: unique symbol;

export type ResearchEvalZeroExternalCapability = Readonly<{
  contractVersion: typeof RESEARCH_EVAL_ZERO_EXTERNAL_CAPABILITY_CONTRACT_VERSION;
  authorityScope: "structural_contract_only";
  databaseAuthority: false;
  endToEndEgressEnforced: false;
  executionMode: "zero_external";
  datasetHash: string;
  caseHash: string;
  fixtureHash: string;
  traceInputHash: string;
  processingPolicyVersion: typeof RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION;
  candidateModelAlias: typeof RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS;
  modelVersion: typeof RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION;
  providerAlias: typeof RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER;
  externalProcessing: false;
  [zeroExternalCapabilityBrand]: true;
}>;

export interface ResearchEvalZeroExternalIdentity {
  executionMode: "zero_external";
  datasetHash: string;
  caseHash: string;
  fixtureHash: string;
  traceInputHash: string;
  processingPolicyVersion: typeof RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION;
  candidateModelAlias: typeof RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS;
  modelVersion: typeof RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION;
  providerAlias: typeof RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER;
}

const issuedCapabilities = new WeakSet<object>();

/**
 * Phase A structural contract evidence only. It rejects look-alike descriptors
 * and cross-case replay, but does not prove that rows came from MySQL, that a
 * store/ACL lock was held, or that an executor is unable to perform I/O. A later
 * store-owned integration must establish those facts before consuming it.
 */
export function issueResearchEvalZeroExternalCapability(input: {
  descriptor: ResearchEvalDatasetDescriptor;
  caseHash: string;
  fixtureHash: string;
  traceInputHash: string;
}): ResearchEvalZeroExternalCapability {
  assertResearchEvalDatasetDescriptor(input.descriptor);
  if (input.descriptor.datasetKind !== RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
    || input.descriptor.executionKind !== "product_trace_batch"
    || input.descriptor.processingPolicyVersion !== RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION
    || input.descriptor.externalProcessing !== false) {
    throw new Error("零外发合同能力仅允许严格解析的 product batch dataset");
  }
  if (!input.descriptor.cases.some((item) => item.caseHash === input.caseHash
    && item.fixtureHash === input.fixtureHash)) {
    throw new Error("零外发合同能力必须绑定严格解析 dataset 的冻结用例");
  }
  if (!/^[0-9a-f]{64}$/.test(input.traceInputHash)) {
    throw new Error("零外发合同能力 trace input hash 必须是小写 SHA-256");
  }
  const capability = Object.freeze({
    contractVersion: RESEARCH_EVAL_ZERO_EXTERNAL_CAPABILITY_CONTRACT_VERSION,
    authorityScope: "structural_contract_only" as const,
    databaseAuthority: false as const,
    endToEndEgressEnforced: false as const,
    executionMode: "zero_external" as const,
    datasetHash: input.descriptor.datasetHash,
    caseHash: input.caseHash,
    fixtureHash: input.fixtureHash,
    traceInputHash: input.traceInputHash,
    processingPolicyVersion: RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
    candidateModelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
    modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
    providerAlias: RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER,
    externalProcessing: false as const
  }) as ResearchEvalZeroExternalCapability;
  issuedCapabilities.add(capability);
  return capability;
}

export function assertResearchEvalZeroExternalCapability(
  capability: ResearchEvalZeroExternalCapability,
  identity: ResearchEvalZeroExternalIdentity
): void {
  if (!capability || !issuedCapabilities.has(capability)
    || capability.contractVersion !== RESEARCH_EVAL_ZERO_EXTERNAL_CAPABILITY_CONTRACT_VERSION
    || capability.authorityScope !== "structural_contract_only"
    || capability.databaseAuthority !== false || capability.endToEndEgressEnforced !== false
    || capability.executionMode !== "zero_external" || identity.executionMode !== "zero_external"
    || capability.datasetHash !== identity.datasetHash
    || capability.caseHash !== identity.caseHash
    || capability.fixtureHash !== identity.fixtureHash
    || capability.traceInputHash !== identity.traceInputHash
    || capability.processingPolicyVersion !== identity.processingPolicyVersion
    || capability.candidateModelAlias !== identity.candidateModelAlias
    || capability.modelVersion !== identity.modelVersion
    || capability.providerAlias !== identity.providerAlias
    || capability.externalProcessing !== false) {
    throw new Error("零外发评测缺少进程内签发的结构合同 capability");
  }
}
