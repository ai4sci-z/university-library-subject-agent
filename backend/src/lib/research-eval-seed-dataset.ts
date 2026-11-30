import { createHash } from "node:crypto";

export const RESEARCH_EVAL_SEED_DATASET_KIND = "seed" as const;
export const RESEARCH_EVAL_SEED_DATASET_VERSION = "research-agent-seed-s1.v0.2.0";
export const RESEARCH_EVAL_SEED_SCHEMA_VERSION = "research-eval.v2";
export const RESEARCH_EVAL_SEED_CASE_KEY = "ra-product-scope-retention-s1";
export const RESEARCH_EVAL_SEED_CASE_VERSION = "2.0.0";
export const RESEARCH_EVAL_SEED_EXECUTION_CONTRACT_VERSION = "product-agent-trace-replay.v2" as const;
export const RESEARCH_EVAL_SEED_RECEIPT_SCHEMA_VERSION = "product-agent-trace-receipt.v2" as const;
export const RESEARCH_EVAL_SEED_TRACE_SCHEMA_VERSION = "research-eval-trace-input.v1";
export const RESEARCH_EVAL_SEED_PROCESSING_POLICY_VERSION = "research-eval-seed-replay.v1" as const;
export const RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL =
  "研究生成式人工智能对中国高校治理的影响，限定近五年。";

/**
 * Seed S1 eligibility is exact, not a fuzzy keyword match. NFKC prevents
 * compatibility-character drift while whitespace folding keeps transport
 * formatting irrelevant. Do not strip punctuation: it is part of the frozen
 * replay contract.
 */
export function normalizeResearchEvalSeedGoal(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, nested]) => nested !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, stableValue(nested)]));
  }
  return typeof value === "string" ? value.normalize("NFC") : value;
}

export function stableResearchEvalSeedJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

export function researchEvalSeedSha256(value: unknown): string {
  return createHash("sha256")
    .update(typeof value === "string" ? value : stableResearchEvalSeedJson(value), "utf8")
    .digest("hex");
}

/** Shared S1 metric contract. Executors derive values; datasets only commit to these definitions. */
export const RESEARCH_EVAL_SEED_METRIC_DEFINITIONS = Object.freeze([
  Object.freeze({
    evaluatorType: "rule" as const,
    metricName: "constraint_retention" as const,
    threshold: "1.000000" as const,
    direction: "gte" as const,
    ruleVersion: "constraint-retention.v1" as const
  }),
  Object.freeze({
    evaluatorType: "rule" as const,
    metricName: "topic_continuity" as const,
    threshold: "1.000000" as const,
    direction: "gte" as const,
    ruleVersion: "topic-continuity.v1" as const
  })
]);

export const RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH = researchEvalSeedSha256(
  normalizeResearchEvalSeedGoal(RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL)
);

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === "object") {
    Object.values(value as Record<string, unknown>).forEach((nested) => deepFreeze(nested));
    Object.freeze(value);
  }
  return value;
}

const definition = {
  id: RESEARCH_EVAL_SEED_CASE_KEY,
  caseVersion: RESEARCH_EVAL_SEED_CASE_VERSION,
  datasetVersion: RESEARCH_EVAL_SEED_DATASET_VERSION,
  category: "产品运行回放",
  taskKind: "single_turn",
  capabilities: ["scope_retention", "topic_continuity"],
  executionContract: {
    agentGoalHash: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH,
    replaySource: "completed-product-agent-run",
    externalProcessing: false
  },
  replayFixture: {
    agentGoalHash: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH,
    answerSource: "completed-product-agent-run",
    assertions: ["final_answer_constraint_retention", "final_answer_topic_continuity"],
    exclusions: ["multi_turn_clarification", "conversation_memory", "pre_research_timing"]
  },
  evaluators: [{ type: "rule", metrics: ["constraint_retention", "topic_continuity"] }],
  tags: ["product-trace", "scope-retention", "s1"]
} as const;

export const RESEARCH_EVAL_SEED_CASE = deepFreeze(definition);
export const RESEARCH_EVAL_SEED_FIXTURE_HASH = researchEvalSeedSha256({
  caseKey: RESEARCH_EVAL_SEED_CASE_KEY,
  ...definition.executionContract
});
export const RESEARCH_EVAL_SEED_CASE_HASH = researchEvalSeedSha256({
  ...definition,
  replayFixture: { fixtureHash: RESEARCH_EVAL_SEED_FIXTURE_HASH }
});

const manifest = {
  schemaVersion: RESEARCH_EVAL_SEED_SCHEMA_VERSION,
  datasetVersion: RESEARCH_EVAL_SEED_DATASET_VERSION,
  datasetKind: RESEARCH_EVAL_SEED_DATASET_KIND,
  name: "高校图书馆科研写作智能体评测集 · 产品范围保留回放种子单例",
  purpose: "验证真实产品 Agent 最终答案是否保留冻结目标范围；该 seed 不验证或核销多轮澄清题，也不是专家 gold",
  caseCount: 1,
  goldEligible: false,
  cases: [{
    caseKey: RESEARCH_EVAL_SEED_CASE_KEY,
    caseVersion: RESEARCH_EVAL_SEED_CASE_VERSION,
    caseHash: RESEARCH_EVAL_SEED_CASE_HASH,
    fixtureHash: RESEARCH_EVAL_SEED_FIXTURE_HASH,
    taskKind: definition.taskKind,
    evaluators: definition.evaluators
  }],
  versions: {
    executionContract: RESEARCH_EVAL_SEED_EXECUTION_CONTRACT_VERSION,
    receiptSchema: RESEARCH_EVAL_SEED_RECEIPT_SCHEMA_VERSION,
    traceSchema: RESEARCH_EVAL_SEED_TRACE_SCHEMA_VERSION
  }
} as const;

export const RESEARCH_EVAL_SEED_MANIFEST = deepFreeze(manifest);
export const RESEARCH_EVAL_SEED_DATASET_HASH = researchEvalSeedSha256(RESEARCH_EVAL_SEED_MANIFEST);
export const RESEARCH_EVAL_SEED_FIXTURE_BUNDLE_HASH = researchEvalSeedSha256([{
  caseKey: RESEARCH_EVAL_SEED_CASE_KEY,
  fixtureHash: RESEARCH_EVAL_SEED_FIXTURE_HASH
}]);
