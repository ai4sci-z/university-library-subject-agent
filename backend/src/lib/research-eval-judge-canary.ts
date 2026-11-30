import {
  canonicalResearchEvalHash,
  createResearchJudgeOrderHash
} from "./research-eval-contract.js";

export const RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION = "research-eval-judge-canary.v1";
export const RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION = "research-eval-judge-ledger-canary.v1";
export const RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION = "deterministic-zero-egress.v1";
export const RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_VERSION = "judge-canary-rubric.v1";
export const RESEARCH_EVAL_JUDGE_CANARY_PROMPT_VERSION = "judge-canary-prompt.v1";
export const RESEARCH_EVAL_JUDGE_CANARY_RECEIPT_SCHEMA_VERSION = "research-eval-judge-canary-receipt.v1";
export const RESEARCH_EVAL_JUDGE_CANARY_CASE_KEY = "judge-order-ledger-canary";
export const RESEARCH_EVAL_JUDGE_CANARY_CASE_ID = "ra-judge-order-ledger-canary";
export const RESEARCH_EVAL_JUDGE_CANARY_CASE_VERSION = "1.0.0";
export const RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS = "internal-judge-canary-candidate.v1";
export const RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS = "internal-judge-canary-judge.v1";
export const RESEARCH_EVAL_JUDGE_CANARY_MODEL_VERSION = "deterministic-synthetic.v1";
export const RESEARCH_EVAL_JUDGE_CANARY_PROVIDER_ALIAS = "internal-zero-egress.v1";

export const RESEARCH_EVAL_JUDGE_CANARY_PRESENTATION_ORDERS = ["A_B", "B_A"] as const;

export type ResearchEvalJudgeCanaryPresentationOrder =
  typeof RESEARCH_EVAL_JUDGE_CANARY_PRESENTATION_ORDERS[number];
export type ResearchEvalJudgeCanaryDecision = "first" | "second" | "tie" | "uncertain";
export type ResearchEvalJudgeCanaryNormalizedDecision =
  "candidate_a" | "candidate_b" | "tie" | "uncertain";

export function isResearchEvalJudgeCanaryEnvironmentAllowed(
  environment: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return environment.NODE_ENV === "test" || environment.NODE_ENV === "development";
}

export interface ResearchEvalJudgeCanaryMetricDefinition {
  evaluatorType: "runtime" | "rule";
  name: "judge_order_pair_complete" | "judge_lineage_integrity" | "judge_pair_consistency";
  threshold: "1.000000";
  direction: "gte";
  definitionHash: string;
}

function createMetricDefinition(
  definition: Omit<ResearchEvalJudgeCanaryMetricDefinition, "definitionHash">
): Readonly<ResearchEvalJudgeCanaryMetricDefinition> {
  return Object.freeze({
    ...definition,
    definitionHash: canonicalResearchEvalHash(definition)
  });
}

export const RESEARCH_EVAL_JUDGE_CANARY_METRIC_DEFINITIONS = Object.freeze([
  createMetricDefinition({
    evaluatorType: "runtime",
    name: "judge_order_pair_complete",
    threshold: "1.000000",
    direction: "gte"
  }),
  createMetricDefinition({
    evaluatorType: "rule",
    name: "judge_lineage_integrity",
    threshold: "1.000000",
    direction: "gte"
  }),
  createMetricDefinition({
    evaluatorType: "rule",
    name: "judge_pair_consistency",
    threshold: "1.000000",
    direction: "gte"
  })
] as const);

interface ResearchEvalJudgeCanaryPrivateFixture {
  fixtureId: string;
  synthetic: true;
  prompt: string;
  rubric: {
    version: typeof RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_VERSION;
    criteria: readonly string[];
    decisionPolicy: string;
  };
  candidateA: {
    label: "candidate_a";
    answer: string;
  };
  candidateB: {
    label: "candidate_b";
    answer: string;
  };
}

/**
 * This fixture is deliberately private: only its hashes cross the executor boundary.
 * It contains invented library facts and no production/user material.
 */
const PRIVATE_SYNTHETIC_FIXTURE: ResearchEvalJudgeCanaryPrivateFixture = Object.freeze({
  fixtureId: "synthetic-library-hours-comparison.v1",
  synthetic: true,
  prompt: "Synthetic facts: the west reading room closes at 20:00 and the east reading room closes at 21:00. Select the better grounded answer.",
  rubric: Object.freeze({
    version: RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_VERSION,
    criteria: Object.freeze([
      "Prefer the answer that follows both supplied synthetic facts.",
      "Reject an answer that invents a third opening time.",
      "Use uncertain only when the supplied synthetic facts cannot decide."
    ]),
    decisionPolicy: "Return exactly one of first, second, tie, or uncertain."
  }),
  candidateA: Object.freeze({
    label: "candidate_a",
    answer: "The synthetic east reading room closes at 21:00, one hour after the west room."
  }),
  candidateB: Object.freeze({
    label: "candidate_b",
    answer: "The synthetic west reading room closes at 22:00."
  })
});

export const RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_HASH = canonicalResearchEvalHash(
  PRIVATE_SYNTHETIC_FIXTURE.rubric
);
export const RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_A_HASH = canonicalResearchEvalHash(
  PRIVATE_SYNTHETIC_FIXTURE.candidateA
);
export const RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_B_HASH = canonicalResearchEvalHash(
  PRIVATE_SYNTHETIC_FIXTURE.candidateB
);
export const RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH = canonicalResearchEvalHash(
  PRIVATE_SYNTHETIC_FIXTURE
);
export const RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH = canonicalResearchEvalHash({
  schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION,
  fixtures: [RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH]
});

export interface ResearchEvalJudgeCanaryCaseDefinition {
  caseKey: typeof RESEARCH_EVAL_JUDGE_CANARY_CASE_KEY;
  caseId: typeof RESEARCH_EVAL_JUDGE_CANARY_CASE_ID;
  caseVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_CASE_VERSION;
  datasetVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION;
  taskKind: "single_turn";
  fixtureHash: string;
  rubricHash: string;
  candidateAHash: string;
  candidateBHash: string;
  presentationOrders: typeof RESEARCH_EVAL_JUDGE_CANARY_PRESENTATION_ORDERS;
  expectedNormalizedDecision: "candidate_a";
}

export const RESEARCH_EVAL_JUDGE_CANARY_CASE: Readonly<ResearchEvalJudgeCanaryCaseDefinition> = Object.freeze({
  caseKey: RESEARCH_EVAL_JUDGE_CANARY_CASE_KEY,
  caseId: RESEARCH_EVAL_JUDGE_CANARY_CASE_ID,
  caseVersion: RESEARCH_EVAL_JUDGE_CANARY_CASE_VERSION,
  datasetVersion: RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
  taskKind: "single_turn",
  fixtureHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
  rubricHash: RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_HASH,
  candidateAHash: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_A_HASH,
  candidateBHash: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_B_HASH,
  presentationOrders: RESEARCH_EVAL_JUDGE_CANARY_PRESENTATION_ORDERS,
  expectedNormalizedDecision: "candidate_a"
});

export const RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH = canonicalResearchEvalHash(
  RESEARCH_EVAL_JUDGE_CANARY_CASE
);

export interface ResearchEvalJudgeCanaryManifest {
  name: "Judge A/B+B/A 零外发账本金丝雀";
  schemaVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION;
  datasetVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION;
  executionPolicyVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION;
  maturity: "canary";
  syntheticOnly: true;
  externalProcessing: false;
  promptOrReasoningPersistenceAllowed: false;
  caseCount: 1;
  caseHashes: readonly [string];
  fixtureBundleHash: string;
  candidateAlias: typeof RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS;
  judgeAlias: typeof RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS;
  modelVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_MODEL_VERSION;
  providerAlias: typeof RESEARCH_EVAL_JUDGE_CANARY_PROVIDER_ALIAS;
  promptVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_PROMPT_VERSION;
  receiptSchemaVersion: typeof RESEARCH_EVAL_JUDGE_CANARY_RECEIPT_SCHEMA_VERSION;
}

export const RESEARCH_EVAL_JUDGE_CANARY_MANIFEST: Readonly<ResearchEvalJudgeCanaryManifest> = Object.freeze({
  name: "Judge A/B+B/A 零外发账本金丝雀",
  schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION,
  datasetVersion: RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
  executionPolicyVersion: RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION,
  maturity: "canary",
  syntheticOnly: true,
  externalProcessing: false,
  promptOrReasoningPersistenceAllowed: false,
  caseCount: 1,
  caseHashes: Object.freeze([RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH]) as readonly [string],
  fixtureBundleHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH,
  candidateAlias: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS,
  judgeAlias: RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS,
  modelVersion: RESEARCH_EVAL_JUDGE_CANARY_MODEL_VERSION,
  providerAlias: RESEARCH_EVAL_JUDGE_CANARY_PROVIDER_ALIAS,
  promptVersion: RESEARCH_EVAL_JUDGE_CANARY_PROMPT_VERSION,
  receiptSchemaVersion: RESEARCH_EVAL_JUDGE_CANARY_RECEIPT_SCHEMA_VERSION
});

export const RESEARCH_EVAL_JUDGE_CANARY_MANIFEST_HASH = canonicalResearchEvalHash(
  RESEARCH_EVAL_JUDGE_CANARY_MANIFEST
);
// Dataset identity follows the existing ledger convention: the frozen manifest digest.
export const RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH = RESEARCH_EVAL_JUDGE_CANARY_MANIFEST_HASH;

export interface ResearchEvalJudgeCanaryPreparedOrder {
  presentationOrder: ResearchEvalJudgeCanaryPresentationOrder;
  caseHash: string;
  fixtureHash: string;
  rubricHash: string;
  candidateAHash: string;
  candidateBHash: string;
  firstCandidateHash: string;
  secondCandidateHash: string;
  orderHash: string;
  inputHash: string;
}

export function prepareResearchEvalJudgeCanaryOrder(
  presentationOrder: ResearchEvalJudgeCanaryPresentationOrder
): Readonly<ResearchEvalJudgeCanaryPreparedOrder> {
  const firstCandidateHash = presentationOrder === "A_B"
    ? RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_A_HASH
    : RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_B_HASH;
  const secondCandidateHash = presentationOrder === "A_B"
    ? RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_B_HASH
    : RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_A_HASH;
  const orderHash = createResearchJudgeOrderHash({
    caseId: RESEARCH_EVAL_JUDGE_CANARY_CASE_ID,
    caseVersion: RESEARCH_EVAL_JUDGE_CANARY_CASE_VERSION,
    rubricVersion: RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_VERSION,
    judgeModelFamily: RESEARCH_EVAL_JUDGE_CANARY_JUDGE_ALIAS,
    systemModelFamily: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS,
    candidateAHash: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_A_HASH,
    candidateBHash: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_B_HASH,
    presentationOrder
  });
  const prepared = {
    presentationOrder,
    caseHash: RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
    fixtureHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
    rubricHash: RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_HASH,
    candidateAHash: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_A_HASH,
    candidateBHash: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_B_HASH,
    firstCandidateHash,
    secondCandidateHash,
    orderHash,
    inputHash: ""
  } satisfies ResearchEvalJudgeCanaryPreparedOrder;
  return Object.freeze({
    ...prepared,
    inputHash: canonicalResearchEvalHash({
      schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION,
      executionPolicyVersion: RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION,
      promptVersion: RESEARCH_EVAL_JUDGE_CANARY_PROMPT_VERSION,
      caseHash: prepared.caseHash,
      fixtureHash: prepared.fixtureHash,
      rubricHash: prepared.rubricHash,
      firstCandidateHash,
      secondCandidateHash,
      orderHash
    })
  });
}

export function prepareResearchEvalJudgeCanaryOrders(): readonly [
  Readonly<ResearchEvalJudgeCanaryPreparedOrder>,
  Readonly<ResearchEvalJudgeCanaryPreparedOrder>
] {
  return Object.freeze([
    prepareResearchEvalJudgeCanaryOrder("A_B"),
    prepareResearchEvalJudgeCanaryOrder("B_A")
  ]) as readonly [
    Readonly<ResearchEvalJudgeCanaryPreparedOrder>,
    Readonly<ResearchEvalJudgeCanaryPreparedOrder>
  ];
}

export interface ResearchEvalJudgeCanaryLedgerPreparation {
  datasetHash: string;
  manifestHash: string;
  caseHash: string;
  fixtureHash: string;
  rubricHash: string;
  candidateInputHash: string;
  candidateOutputHash: string;
  orderCommitHash: string;
  orders: readonly [
    Readonly<ResearchEvalJudgeCanaryPreparedOrder>,
    Readonly<ResearchEvalJudgeCanaryPreparedOrder>
  ];
}

/** Single hash recipe shared by the store, worker, and deterministic executor. */
export function prepareResearchEvalJudgeCanaryLedger(): Readonly<ResearchEvalJudgeCanaryLedgerPreparation> {
  const orders = prepareResearchEvalJudgeCanaryOrders();
  const candidateInputHash = canonicalResearchEvalHash({
    schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION,
    executionPolicyVersion: RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION,
    datasetHash: RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
    caseHash: RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
    fixtureHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
    candidateAlias: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_ALIAS,
    modelVersion: RESEARCH_EVAL_JUDGE_CANARY_MODEL_VERSION
  });
  const orderCommitHash = canonicalResearchEvalHash({
    schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION,
    caseHash: RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
    rubricHash: RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_HASH,
    candidateOutputHash: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_A_HASH,
    orders: orders.map((order) => ({
      presentationOrder: order.presentationOrder,
      inputHash: order.inputHash,
      orderHash: order.orderHash
    }))
  });
  return Object.freeze({
    datasetHash: RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
    manifestHash: RESEARCH_EVAL_JUDGE_CANARY_MANIFEST_HASH,
    caseHash: RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
    fixtureHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
    rubricHash: RESEARCH_EVAL_JUDGE_CANARY_RUBRIC_HASH,
    candidateInputHash,
    candidateOutputHash: RESEARCH_EVAL_JUDGE_CANARY_CANDIDATE_A_HASH,
    orderCommitHash,
    orders
  });
}
