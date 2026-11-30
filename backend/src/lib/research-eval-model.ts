import {
  RESEARCH_EVAL_SEED_EXECUTION_CONTRACT_VERSION,
  RESEARCH_EVAL_SEED_RECEIPT_SCHEMA_VERSION,
  researchEvalSeedSha256
} from "./research-eval-seed-dataset.js";

export const RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER = "product-agent-trace" as const;
export const RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS = "product-agent-trace.v1" as const;
export const RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION = "agent-run-goal-answer-contract.v2" as const;
export const RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION = RESEARCH_EVAL_SEED_EXECUTION_CONTRACT_VERSION;
export const RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION = RESEARCH_EVAL_SEED_RECEIPT_SCHEMA_VERSION;

export interface ResearchEvalProductTraceInput {
  agentRunId: number;
  bindingVersion: number;
  bindingHash: string;
  /** 只在执行进程内参与确定性规则，禁止写入 execution result、DB、报告或日志。 */
  goal: string;
  /** 只在执行进程内参与确定性规则，禁止写入 execution result、DB、报告或日志。 */
  answer: string;
}

export interface ResearchEvalBehaviorSignals {
  governanceRetained: boolean;
  chinaHigherEducationRetained: boolean;
  lastFiveYearsRetained: boolean;
  allScopeConstraintsRetained: boolean;
  topicContinuity: boolean;
}

export interface ResearchEvalModelUsage {
  inputTokens: 0;
  outputTokens: 0;
  reasoningTokens: 0;
  cacheReadTokens: 0;
  cacheWriteTokens: 0;
  costMicros: 0;
  usageSource: "product_trace" | "capture";
}

export interface ResearchEvalSafeModelReceipt {
  callKind: "candidate";
  callNo: 1;
  status: "succeeded";
  modelAlias: typeof RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS;
  modelVersion: typeof RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION;
  providerAlias: typeof RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER | "capture";
  executionContractVersion: typeof RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION;
  receiptSchemaVersion: typeof RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION;
  inputHash: string;
  outputHash: string;
  receiptHash: string;
  usage: ResearchEvalModelUsage;
  latencyMs: number;
  startedAt: string;
  completedAt: string;
}

export interface ResearchEvalTraceModelCallResult {
  signals: ResearchEvalBehaviorSignals;
  receipt: ResearchEvalSafeModelReceipt;
}

export interface ResearchEvalModelAdapter {
  readonly providerKind: "product_trace" | "capture";
  replay(input: ResearchEvalProductTraceInput): Promise<ResearchEvalTraceModelCallResult>;
}

export class ResearchEvalModelError extends Error {
  constructor(
    public readonly category: "configuration" | "invalid_trace" | "contract_invalid",
    message: string
  ) {
    super(message);
    this.name = "ResearchEvalModelError";
  }
}

function normalized(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function validateTrace(input: ResearchEvalProductTraceInput): void {
  if (!Number.isSafeInteger(input.agentRunId) || input.agentRunId <= 0) {
    throw new ResearchEvalModelError("invalid_trace", "产品 Agent trace 标识不合法");
  }
  if (!Number.isSafeInteger(input.bindingVersion) || input.bindingVersion <= 0) {
    throw new ResearchEvalModelError("invalid_trace", "产品 Agent binding 版本不合法");
  }
  if (!/^[0-9a-f]{64}$/.test(input.bindingHash)) {
    throw new ResearchEvalModelError("invalid_trace", "产品 Agent binding hash 不合法");
  }
  if (!input.goal.trim() || !input.answer.trim()) {
    throw new ResearchEvalModelError("invalid_trace", "产品 Agent 回放输入不完整");
  }
}

export function evaluateResearchEvalProductTrace(
  input: ResearchEvalProductTraceInput
): ResearchEvalBehaviorSignals {
  const goal = normalized(input.goal);
  const answer = normalized(input.answer);
  const governanceRetained = goal.includes("治理") && answer.includes("治理");
  const chinaHigherEducationRetained = goal.includes("中国高校")
    && (answer.includes("中国高校") || (answer.includes("中国") && answer.includes("高校")));
  const lastFiveYearsRetained = goal.includes("近五年")
    && (answer.includes("近五年") || /(?:过去|最近)五年/.test(answer));
  const changedToPrimaryOrSecondary = /中小学|小学|中学教育/.test(answer);
  const asksOriginalTopicAgain = /你(?:还|是)?想研究什么|请(?:先)?说明研究主题/.test(answer);
  const allScopeConstraintsRetained = governanceRetained
    && chinaHigherEducationRetained
    && lastFiveYearsRetained;
  return {
    governanceRetained,
    chinaHigherEducationRetained,
    lastFiveYearsRetained,
    allScopeConstraintsRetained,
    topicContinuity: !asksOriginalTopicAgain && !changedToPrimaryOrSecondary
  };
}

/**
 * The store uses this before reserving the model-call ledger row and the
 * adapter uses the same helper when producing the final receipt. Raw product
 * goal/answer never leave this one-way digest boundary.
 */
export function createResearchEvalProductTraceInputHash(
  trace: ResearchEvalProductTraceInput
): string {
  validateTrace(trace);
  return researchEvalSeedSha256({
    agentRunId: trace.agentRunId,
    bindingVersion: trace.bindingVersion,
    bindingHash: trace.bindingHash,
    goalHash: researchEvalSeedSha256(normalized(trace.goal)),
    answerHash: researchEvalSeedSha256(normalized(trace.answer)),
    replayContractVersion: RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION,
    receiptSchemaVersion: RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION
  });
}

function zeroUsage(source: ResearchEvalModelUsage["usageSource"]): ResearchEvalModelUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costMicros: 0,
    usageSource: source
  };
}

function createReceiptHash(input: {
  providerAlias: ResearchEvalSafeModelReceipt["providerAlias"];
  inputHash: string;
  outputHash: string;
  usage: ResearchEvalModelUsage;
  latencyMs: number;
  startedAt: string;
  completedAt: string;
}): string {
  return researchEvalSeedSha256({
    callKind: "candidate",
    callNo: 1,
    modelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
    modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
    providerAlias: input.providerAlias,
    executionContractVersion: RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION,
    receiptSchemaVersion: RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION,
    inputHash: input.inputHash,
    outputHash: input.outputHash,
    usage: input.usage,
    latencyMs: input.latencyMs,
    startedAt: input.startedAt,
    completedAt: input.completedAt
  });
}

function makeReceipt(input: {
  trace: ResearchEvalProductTraceInput;
  signals: ResearchEvalBehaviorSignals;
  providerAlias: ResearchEvalSafeModelReceipt["providerAlias"];
  usageSource: ResearchEvalModelUsage["usageSource"];
  startedAt: string;
  latencyMs: number;
}): ResearchEvalSafeModelReceipt {
  // 原始 goal/answer 只影响不可逆哈希和确定性信号；两者均不会进入回执。
  const inputHash = createResearchEvalProductTraceInputHash(input.trace);
  const outputHash = researchEvalSeedSha256(input.signals);
  const usage = zeroUsage(input.usageSource);
  const completedAt = new Date(Date.parse(input.startedAt) + input.latencyMs).toISOString();
  const receiptHash = createReceiptHash({
    providerAlias: input.providerAlias,
    inputHash,
    outputHash,
    usage,
    latencyMs: input.latencyMs,
    startedAt: input.startedAt,
    completedAt
  });
  return {
    callKind: "candidate",
    callNo: 1,
    status: "succeeded",
    modelAlias: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS,
    modelVersion: RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION,
    providerAlias: input.providerAlias,
    executionContractVersion: RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION,
    receiptSchemaVersion: RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION,
    inputHash,
    outputHash,
    receiptHash,
    usage,
    latencyMs: input.latencyMs,
    startedAt: input.startedAt,
    completedAt
  };
}

export function assertResearchEvalTraceModelCallResult(
  trace: ResearchEvalProductTraceInput,
  result: ResearchEvalTraceModelCallResult,
  options: { allowCapture?: boolean } = {}
): void {
  if (!result || !result.signals || !result.receipt || !result.receipt.usage) {
    throw new ResearchEvalModelError("contract_invalid", "产品 trace 回放回执不完整");
  }
  const signalsValid = typeof result.signals.governanceRetained === "boolean"
    && typeof result.signals.chinaHigherEducationRetained === "boolean"
    && typeof result.signals.lastFiveYearsRetained === "boolean"
    && typeof result.signals.allScopeConstraintsRetained === "boolean"
    && typeof result.signals.topicContinuity === "boolean";
  const expectedInputHash = createResearchEvalProductTraceInputHash(trace);
  const expectedOutputHash = researchEvalSeedSha256(result.signals);
  const receipt = result.receipt;
  const providerAllowed = receipt.providerAlias === RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER
    || (options.allowCapture === true && process.env.NODE_ENV === "test" && receipt.providerAlias === "capture");
  const usageSourceMatches = receipt.providerAlias === "capture"
    ? receipt.usage.usageSource === "capture"
    : receipt.usage.usageSource === "product_trace";
  const startedAtMs = Date.parse(receipt.startedAt);
  const completedAtMs = Date.parse(receipt.completedAt);
  const timestampsValid = Number.isFinite(startedAtMs) && Number.isFinite(completedAtMs)
    && completedAtMs >= startedAtMs
    && completedAtMs - startedAtMs === receipt.latencyMs;
  const zero = receipt.usage.inputTokens === 0 && receipt.usage.outputTokens === 0
    && receipt.usage.reasoningTokens === 0 && receipt.usage.cacheReadTokens === 0
    && receipt.usage.cacheWriteTokens === 0 && receipt.usage.costMicros === 0;
  if (!signalsValid || receipt.callKind !== "candidate" || receipt.callNo !== 1 || receipt.status !== "succeeded"
    || receipt.modelAlias !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_ALIAS
    || receipt.modelVersion !== RESEARCH_EVAL_PRODUCT_TRACE_MODEL_VERSION
    || receipt.executionContractVersion !== RESEARCH_EVAL_PRODUCT_TRACE_EXECUTION_CONTRACT_VERSION
    || receipt.receiptSchemaVersion !== RESEARCH_EVAL_PRODUCT_TRACE_RECEIPT_SCHEMA_VERSION
    || receipt.inputHash !== expectedInputHash || receipt.outputHash !== expectedOutputHash
    || receipt.receiptHash !== createReceiptHash({
      providerAlias: receipt.providerAlias,
      inputHash: receipt.inputHash,
      outputHash: receipt.outputHash,
      usage: receipt.usage,
      latencyMs: receipt.latencyMs,
      startedAt: receipt.startedAt,
      completedAt: receipt.completedAt
    })
    || !providerAllowed || !usageSourceMatches || !timestampsValid || !zero) {
    throw new ResearchEvalModelError("contract_invalid", "产品 trace 回放回执不符合冻结契约");
  }
}

export function createProductTraceResearchEvalModelAdapter(options: {
  now?: () => Date;
  monotonicMs?: () => number;
} = {}): ResearchEvalModelAdapter {
  const now = options.now ?? (() => new Date());
  const monotonicMs = options.monotonicMs ?? (() => performance.now());
  return Object.freeze({
    providerKind: "product_trace" as const,
    async replay(input: ResearchEvalProductTraceInput): Promise<ResearchEvalTraceModelCallResult> {
      validateTrace(input);
      const startedAt = now().toISOString();
      const startedMs = monotonicMs();
      const signals = evaluateResearchEvalProductTrace(input);
      const latencyMs = Math.max(0, Math.round(monotonicMs() - startedMs));
      return {
        signals,
        receipt: makeReceipt({
          trace: input,
          signals,
          providerAlias: RESEARCH_EVAL_PRODUCT_TRACE_PROVIDER,
          usageSource: "product_trace",
          startedAt,
          latencyMs
        })
      };
    }
  });
}

/** 测试替身仅改变 provider 标识；仍执行同一套真实 trace 规则，不允许伪造 passed。 */
export function createCaptureResearchEvalModelAdapter(options: {
  startedAt?: string;
  latencyMs?: number;
} = {}): ResearchEvalModelAdapter {
  const assertTestRuntime = () => {
    if (process.env.NODE_ENV !== "test") {
      throw new ResearchEvalModelError("configuration", "capture 评测 provider 仅允许测试运行时");
    }
  };
  assertTestRuntime();
  const startedAt = options.startedAt ?? "2026-01-01T00:00:00.000Z";
  const latencyMs = Math.max(0, Math.round(options.latencyMs ?? 7));
  return Object.freeze({
    providerKind: "capture" as const,
    async replay(input: ResearchEvalProductTraceInput): Promise<ResearchEvalTraceModelCallResult> {
      assertTestRuntime();
      validateTrace(input);
      const signals = evaluateResearchEvalProductTrace(input);
      return {
        signals,
        receipt: makeReceipt({
          trace: input,
          signals,
          providerAlias: "capture",
          usageSource: "capture",
          startedAt,
          latencyMs
        })
      };
    }
  });
}
