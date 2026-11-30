import {
  normalizeResearchEvalSeedGoal,
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH,
  RESEARCH_EVAL_SEED_DATASET_HASH,
  RESEARCH_EVAL_SEED_METRIC_DEFINITIONS,
  researchEvalSeedSha256
} from "./research-eval-seed-dataset.js";
import {
  assertResearchEvalTraceModelCallResult,
  createProductTraceResearchEvalModelAdapter,
  createResearchEvalProductTraceInputHash,
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
  RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
  RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER,
  type ResearchEvalBehaviorSignals,
  type ResearchEvalModelAdapter,
  type ResearchEvalProductTraceInput,
  type ResearchEvalTraceModelCallResult
} from "./research-eval-model.js";
import { RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION } from "./research-eval-product-batch.js";
import {
  assertResearchEvalZeroExternalCapability,
  type ResearchEvalZeroExternalCapability,
  type ResearchEvalZeroExternalIdentity
} from "./research-eval-zero-external-capability.js";

export { RESEARCH_EVAL_SEED_METRIC_DEFINITIONS } from "./research-eval-seed-dataset.js";

export interface ResearchEvalSeedMetricResult {
  evaluatorType: "rule";
  metricName: "constraint_retention" | "topic_continuity";
  value: "0.000000" | "1.000000";
  threshold: "1.000000";
  direction: "gte";
  passed: boolean;
  definitionHash: string;
}

export interface ResearchEvalSeedExecutionInput {
  datasetHash: string;
  candidateModelAlias: string;
  trace: ResearchEvalProductTraceInput;
}

export interface ResearchEvalProductBatchExecutionInput {
  capability: ResearchEvalZeroExternalCapability;
  identity: ResearchEvalZeroExternalIdentity;
  trace: ResearchEvalProductTraceInput;
}

/** Safe execution envelope. It intentionally excludes product goal/answer. */
export interface ResearchEvalSeedExecutionResult extends ResearchEvalTraceModelCallResult {
  metrics: readonly [ResearchEvalSeedMetricResult, ResearchEvalSeedMetricResult];
}

export class ResearchEvalExecutorError extends Error {
  constructor(
    public readonly category: "dataset_stale" | "model_alias_mismatch" | "trace_invalid"
      | "receipt_invalid" | "input_invalid" | "capability_invalid",
    message: string
  ) {
    super(message);
    this.name = "ResearchEvalExecutorError";
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return keys.length === wanted.length && keys.every((key, index) => key === wanted[index]);
}

function assertProductBatchExecutionInput(
  value: unknown
): asserts value is ResearchEvalProductBatchExecutionInput {
  const input = record(value);
  if (!input || !hasExactKeys(input, ["capability", "identity", "trace"])) {
    throw new ResearchEvalExecutorError(
      "input_invalid",
      "product batch executor 只允许 capability、identity 和 trace"
    );
  }
  const identity = record(input.identity);
  if (!identity || !hasExactKeys(identity, [
    "executionMode", "datasetHash", "caseHash", "fixtureHash", "traceInputHash",
    "processingPolicyVersion", "candidateModelAlias", "modelVersion", "providerAlias"
  ])) {
    throw new ResearchEvalExecutorError("input_invalid", "product batch identity 必须使用严格字段合同");
  }
  const trace = record(input.trace);
  if (!trace || !hasExactKeys(trace, ["agentRunId", "bindingVersion", "bindingHash", "goal", "answer"])) {
    throw new ResearchEvalExecutorError("input_invalid", "product batch trace 必须使用严格字段合同");
  }
}

export function deriveResearchEvalSeedMetrics(
  signals: ResearchEvalBehaviorSignals
): readonly [ResearchEvalSeedMetricResult, ResearchEvalSeedMetricResult] {
  const retained = signals.governanceRetained
    && signals.chinaHigherEducationRetained
    && signals.lastFiveYearsRetained
    && signals.allScopeConstraintsRetained;
  const values = [retained, signals.topicContinuity] as const;
  return RESEARCH_EVAL_SEED_METRIC_DEFINITIONS.map((definition, index) => Object.freeze({
    evaluatorType: definition.evaluatorType,
    metricName: definition.metricName,
    value: values[index] ? "1.000000" as const : "0.000000" as const,
    threshold: definition.threshold,
    direction: definition.direction,
    passed: values[index],
    definitionHash: researchEvalSeedSha256(definition)
  })) as unknown as readonly [ResearchEvalSeedMetricResult, ResearchEvalSeedMetricResult];
}

function sanitizeResearchEvalExecutionResult(input: {
  trace: ResearchEvalProductTraceInput;
  candidateModelAlias: string;
  result: ResearchEvalTraceModelCallResult;
  allowCapture?: boolean;
}): ResearchEvalSeedExecutionResult {
  assertResearchEvalTraceModelCallResult(input.trace, input.result, {
    allowCapture: input.allowCapture === true
  });
  if (input.result.receipt.modelAlias !== input.candidateModelAlias) {
    throw new ResearchEvalExecutorError("receipt_invalid", "产品 trace 回放回执 alias 不符合运行契约");
  }
  const metrics = deriveResearchEvalSeedMetrics(input.result.signals);
  const signals = Object.freeze({
    governanceRetained: input.result.signals.governanceRetained,
    chinaHigherEducationRetained: input.result.signals.chinaHigherEducationRetained,
    lastFiveYearsRetained: input.result.signals.lastFiveYearsRetained,
    allScopeConstraintsRetained: input.result.signals.allScopeConstraintsRetained,
    topicContinuity: input.result.signals.topicContinuity
  });
  const usage = Object.freeze({
    inputTokens: input.result.receipt.usage.inputTokens,
    outputTokens: input.result.receipt.usage.outputTokens,
    reasoningTokens: input.result.receipt.usage.reasoningTokens,
    cacheReadTokens: input.result.receipt.usage.cacheReadTokens,
    cacheWriteTokens: input.result.receipt.usage.cacheWriteTokens,
    costMicros: input.result.receipt.usage.costMicros,
    usageSource: input.result.receipt.usage.usageSource
  });
  const receipt = Object.freeze({
    callKind: input.result.receipt.callKind,
    callNo: input.result.receipt.callNo,
    status: input.result.receipt.status,
    modelAlias: input.result.receipt.modelAlias,
    modelVersion: input.result.receipt.modelVersion,
    providerAlias: input.result.receipt.providerAlias,
    executionContractVersion: input.result.receipt.executionContractVersion,
    receiptSchemaVersion: input.result.receipt.receiptSchemaVersion,
    inputHash: input.result.receipt.inputHash,
    outputHash: input.result.receipt.outputHash,
    receiptHash: input.result.receipt.receiptHash,
    usage,
    latencyMs: input.result.receipt.latencyMs,
    startedAt: input.result.receipt.startedAt,
    completedAt: input.result.receipt.completedAt
  });
  return Object.freeze({ signals, receipt, metrics });
}

/**
 * Phase B1 deterministic product-batch executor. The single strict input has no
 * dependency/provider/network injection surface; database authority remains a
 * separate store-owned Phase B contract.
 */
export async function executeResearchEvalProductBatchReplay(
  input: ResearchEvalProductBatchExecutionInput
): Promise<ResearchEvalSeedExecutionResult> {
  if (arguments.length !== 1) {
    throw new ResearchEvalExecutorError("input_invalid", "product batch executor 只接受单一 input 参数");
  }
  assertProductBatchExecutionInput(input);
  assertResearchEvalZeroExternalCapability(input.capability, input.identity);
  const identity = input.identity;
  if (identity.executionMode !== "zero_external"
    || identity.processingPolicyVersion !== RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION
    || identity.candidateModelAlias !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS
    || identity.modelVersion !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION
    || identity.providerAlias !== RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER
    || ![identity.datasetHash, identity.caseHash, identity.fixtureHash, identity.traceInputHash]
      .every((value) => /^[0-9a-f]{64}$/.test(value))) {
    throw new ResearchEvalExecutorError("capability_invalid", "product batch capability 固定合同已漂移");
  }
  let traceInputHash: string;
  try {
    traceInputHash = createResearchEvalProductTraceInputHash(input.trace);
  } catch {
    throw new ResearchEvalExecutorError("trace_invalid", "product batch trace 不符合冻结输入合同");
  }
  if (traceInputHash !== input.capability.traceInputHash || traceInputHash !== identity.traceInputHash) {
    throw new ResearchEvalExecutorError("trace_invalid", "product batch trace input hash 与结构能力不一致");
  }
  if (researchEvalSeedSha256(normalizeResearchEvalSeedGoal(input.trace.goal))
    !== RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH) {
    throw new ResearchEvalExecutorError("trace_invalid", "产品 Agent goal 不符合冻结 batch 契约");
  }
  // Deliberately no caller-provided adapter/options: this factory is the only
  // execution path and performs deterministic in-process rules without fetch.
  const result = await createProductTraceResearchEvalModelAdapter().replay(input.trace);
  return sanitizeResearchEvalExecutionResult({
    trace: input.trace,
    candidateModelAlias: identity.candidateModelAlias,
    result
  });
}

export async function executeResearchEvalSeedReplay(
  input: ResearchEvalSeedExecutionInput,
  dependencies: { modelAdapter?: ResearchEvalModelAdapter } = {}
): Promise<ResearchEvalSeedExecutionResult> {
  if (input.datasetHash !== RESEARCH_EVAL_SEED_DATASET_HASH) {
    throw new ResearchEvalExecutorError("dataset_stale", "seed dataset hash 不匹配");
  }
  if (input.candidateModelAlias !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS) {
    throw new ResearchEvalExecutorError("model_alias_mismatch", "seed candidate model alias 不匹配");
  }
  if (researchEvalSeedSha256(normalizeResearchEvalSeedGoal(input.trace.goal))
    !== RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH) {
    throw new ResearchEvalExecutorError("trace_invalid", "产品 Agent goal 不符合冻结 seed 契约");
  }
  const modelAdapter = dependencies.modelAdapter ?? createProductTraceResearchEvalModelAdapter();
  if (modelAdapter.providerKind === "capture" && process.env.NODE_ENV !== "test") {
    throw new ResearchEvalExecutorError("receipt_invalid", "capture adapter 仅允许测试运行时");
  }
  const result = await modelAdapter.replay(input.trace);
  return sanitizeResearchEvalExecutionResult({
    trace: input.trace,
    candidateModelAlias: input.candidateModelAlias,
    result,
    allowCapture: modelAdapter.providerKind === "capture"
  });
}
