import { canonicalResearchEvalHash } from "./research-eval-contract.js";
import {
  isResearchEvalJudgeCanaryEnvironmentAllowed,
  prepareResearchEvalJudgeCanaryLedger,
  RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_A_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS,
  RESEARCH_EVAL_JUDGE_CANARY_MODEL_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_PROMPT_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_PROVIDER_ALIAS,
  RESEARCH_EVAL_JUDGE_CANARY_RECEIPT_SCHEMA_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION,
  type ResearchEvalJudgeCanaryDecision,
  type ResearchEvalJudgeCanaryNormalizedDecision,
  type ResearchEvalJudgeCanaryPresentationOrder,
  type ResearchEvalJudgeCanaryPreparedOrder
} from "./research-eval-judge-canary.js";

const FIXED_EXECUTION_TIME = "2026-08-21T00:00:00.000Z";
const SHA256 = /^[a-f0-9]{64}$/;
const DECISIONS = new Set<ResearchEvalJudgeCanaryDecision>([
  "first", "second", "tie", "uncertain"
]);

export interface ResearchEvalJudgeCanaryZeroUsage {
  inputTokens: 0;
  outputTokens: 0;
  reasoningTokens: 0;
  cacheReadTokens: 0;
  cacheWriteTokens: 0;
  costMicros: 0;
}

export interface ResearchEvalJudgeCanaryReceipt {
  callKind: "judge_ab" | "judge_ba";
  callNo: 1 | 2;
  status: "succeeded";
  modelAlias: typeof RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS;
  modelVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_MODEL_VERSION;
  providerAlias: typeof RESEARCH_EVAL_JUDGE_CANARY_PROVIDER_ALIAS;
  promptVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_PROMPT_VERSION;
  executionContractVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION;
  receiptSchemaVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_RECEIPT_SCHEMA_VERSION;
  presentationOrder: ResearchEvalJudgeCanaryPresentationOrder;
  orderHash: string;
  rubricHash: string;
  inputHash: string;
  outputHash: string;
  receiptHash: string;
  decision: ResearchEvalJudgeCanaryDecision;
  normalizedDecision: ResearchEvalJudgeCanaryNormalizedDecision;
  usage: ResearchEvalJudgeCanaryZeroUsage;
  latencyMs: 0;
  startedAt: string;
  completedAt: string;
}

export interface ResearchEvalJudgeCanaryAggregate {
  status: "agreed";
  outcome: ResearchEvalJudgeCanaryNormalizedDecision;
  resultHash: string;
}

export interface ResearchEvalJudgeCanaryExecutionInput {
  datasetHash: string;
  caseHash: string;
}

/** Safe execution envelope: hashes, bounded decisions, timestamps, and zero usage only. */
export interface ResearchEvalJudgeCanaryExecutionResult {
  schemaVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION;
  datasetHash: string;
  manifestHash: string;
  caseHash: string;
  fixtureHash: string;
  rubricHash: string;
  candidateAnchorOutputHash: string;
  candidateAlias: typeof RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS;
  receipts: readonly [ResearchEvalJudgeCanaryReceipt, ResearchEvalJudgeCanaryReceipt];
  aggregate: ResearchEvalJudgeCanaryAggregate;
  usage: ResearchEvalJudgeCanaryZeroUsage;
}

export class ResearchEvalJudgeCanaryError extends Error {
  constructor(
    public readonly category:
      | "environment_forbidden"
      | "dataset_stale"
      | "case_stale"
      | "decision_invalid"
      | "position_bias"
      | "result_invalid",
    message: string
  ) {
    super(message);
    this.name = "ResearchEvalJudgeCanaryError";
  }
}

function zeroUsage(): Readonly<ResearchEvalJudgeCanaryZeroUsage> {
  return Object.freeze({
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costMicros: 0
  });
}

function assertExecutionEnvironment(): void {
  if (!isResearchEvalJudgeCanaryEnvironmentAllowed()) {
    throw new ResearchEvalJudgeCanaryError(
      "environment_forbidden",
      "Judge ledger canary 仅允许 NODE_ENV=test/development，production 永久拒绝"
    );
  }
}

export function assertResearchEvalJudgeCanaryCurrent(
  input: ResearchEvalJudgeCanaryExecutionInput
): void {
  if (input.datasetHash !== RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH) {
    throw new ResearchEvalJudgeCanaryError("dataset_stale", "Judge canary dataset hash 已漂移");
  }
  if (input.caseHash !== RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH) {
    throw new ResearchEvalJudgeCanaryError("case_stale", "Judge canary case hash 已漂移");
  }
}

export function normalizeResearchEvalJudgeCanaryDecision(
  presentationOrder: ResearchEvalJudgeCanaryPresentationOrder,
  decision: ResearchEvalJudgeCanaryDecision
): ResearchEvalJudgeCanaryNormalizedDecision {
  if (!DECISIONS.has(decision)) {
    throw new ResearchEvalJudgeCanaryError("decision_invalid", "Judge canary decision 不在冻结枚举中");
  }
  if (decision === "tie" || decision === "uncertain") return decision;
  if (presentationOrder === "A_B") return decision === "first" ? "candidate_a" : "candidate_b";
  if (presentationOrder === "B_A") return decision === "first" ? "candidate_b" : "candidate_a";
  throw new ResearchEvalJudgeCanaryError("decision_invalid", "Judge canary presentation order 不合法");
}

export function aggregateResearchEvalJudgeCanaryDecisions(
  abDecision: ResearchEvalJudgeCanaryDecision,
  baDecision: ResearchEvalJudgeCanaryDecision
): ResearchEvalJudgeCanaryAggregate {
  const abNormalized = normalizeResearchEvalJudgeCanaryDecision("A_B", abDecision);
  const baNormalized = normalizeResearchEvalJudgeCanaryDecision("B_A", baDecision);
  if (abNormalized !== baNormalized) {
    throw new ResearchEvalJudgeCanaryError(
      "position_bias",
      "Judge canary A/B 与 B/A 归一结果冲突"
    );
  }
  return Object.freeze({
    status: "agreed",
    outcome: abNormalized,
    resultHash: canonicalResearchEvalHash({
      schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION,
      caseHash: RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
      rubricHash: RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_HASH,
      abDecision,
      baDecision,
      outcome: abNormalized
    })
  });
}

function createReceipt(
  prepared: Readonly<ResearchEvalJudgeCanaryPreparedOrder>,
  decision: ResearchEvalJudgeCanaryDecision,
  callNo: 1 | 2
): ResearchEvalJudgeCanaryReceipt {
  const normalizedDecision = normalizeResearchEvalJudgeCanaryDecision(
    prepared.presentationOrder,
    decision
  );
  const usage = zeroUsage();
  const outputHash = canonicalResearchEvalHash({
    receiptSchemaVersion: RESEARCH_EVAL_JUDGE_CANARY_RECEIPT_SCHEMA_VERSION,
    caseHash: prepared.caseHash,
    orderHash: prepared.orderHash,
    decision,
    normalizedDecision,
    candidateAnchorOutputHash: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_A_HASH
  });
  const receiptCore: Omit<ResearchEvalJudgeCanaryReceipt, "receiptHash"> = {
    callKind: prepared.presentationOrder === "A_B" ? "judge_ab" as const : "judge_ba" as const,
    callNo,
    status: "succeeded" as const,
    modelAlias: RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS,
    modelVersion: RESEARCH_EVAL_JUDGE_CANARY_MODEL_VERSION,
    providerAlias: RESEARCH_EVAL_JUDGE_CANARY_PROVIDER_ALIAS,
    promptVersion: RESEARCH_EVAL_JUDGE_CANARY_PROMPT_VERSION,
    executionContractVersion: RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION,
    receiptSchemaVersion: RESEARCH_EVAL_JUDGE_CANARY_RECEIPT_SCHEMA_VERSION,
    presentationOrder: prepared.presentationOrder,
    orderHash: prepared.orderHash,
    rubricHash: prepared.rubricHash,
    inputHash: prepared.inputHash,
    outputHash,
    decision,
    normalizedDecision,
    usage,
    latencyMs: 0 as const,
    startedAt: FIXED_EXECUTION_TIME,
    completedAt: FIXED_EXECUTION_TIME
  };
  return Object.freeze({
    ...receiptCore,
    receiptHash: canonicalResearchEvalHash(receiptCore)
  });
}

function buildExpectedResult(): ResearchEvalJudgeCanaryExecutionResult {
  const ledger = prepareResearchEvalJudgeCanaryLedger();
  const [ab, ba] = ledger.orders;
  const abReceipt = createReceipt(ab, "first", 1);
  const baReceipt = createReceipt(ba, "second", 2);
  return Object.freeze({
    schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION,
    datasetHash: ledger.datasetHash,
    manifestHash: ledger.manifestHash,
    caseHash: ledger.caseHash,
    fixtureHash: ledger.fixtureHash,
    rubricHash: ledger.rubricHash,
    candidateAnchorOutputHash: ledger.candidateOutputHash,
    candidateAlias: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS,
    receipts: Object.freeze([abReceipt, baReceipt]) as readonly [
      ResearchEvalJudgeCanaryReceipt,
      ResearchEvalJudgeCanaryReceipt
    ],
    aggregate: aggregateResearchEvalJudgeCanaryDecisions("first", "second"),
    usage: zeroUsage()
  });
}

export function assertResearchEvalJudgeCanaryExecutionResult(
  result: ResearchEvalJudgeCanaryExecutionResult
): void {
  const expected = buildExpectedResult();
  if (canonicalResearchEvalHash(result) !== canonicalResearchEvalHash(expected)
    || !SHA256.test(result.datasetHash)
    || !SHA256.test(result.caseHash)
    || !SHA256.test(result.candidateAnchorOutputHash)) {
    throw new ResearchEvalJudgeCanaryError(
      "result_invalid",
      "Judge canary execution result 不符合冻结的 hash-only 契约"
    );
  }
}

export function executeResearchEvalJudgeCanary(
  input: ResearchEvalJudgeCanaryExecutionInput
): ResearchEvalJudgeCanaryExecutionResult {
  assertExecutionEnvironment();
  assertResearchEvalJudgeCanaryCurrent(input);
  const result = buildExpectedResult();
  assertResearchEvalJudgeCanaryExecutionResult(result);
  return result;
}
