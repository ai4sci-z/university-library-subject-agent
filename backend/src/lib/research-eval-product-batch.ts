import { RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION } from "./research-eval-product-lineage.js";
import {
  normalizeResearchEvalSeedGoal,
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH,
  RESEARCH_EVAL_SEED_CASE,
  RESEARCH_EVAL_SEED_CASE_VERSION,
  RESEARCH_EVAL_SEED_METRIC_DEFINITIONS,
  researchEvalSeedSha256,
  stableResearchEvalSeedJson
} from "./research-eval-seed-dataset.js";

export const RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND = "product_trace_batch" as const;
export const RESEARCH_EVAL_PRODUCT_BATCH_SCHEMA_VERSION =
  "research-eval-product-trace-batch-manifest.v1" as const;
export const RESEARCH_EVAL_PRODUCT_BATCH_DATASET_VERSION_BASE =
  "research-agent-product-scope-batch.v1" as const;
export const RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION =
  "research-eval-product-trace-batch.zero-external.v1" as const;
export const RESEARCH_EVAL_PRODUCT_BATCH_CASE_CONTRACT_VERSION =
  "research-eval-product-scope-retention-case.v1" as const;
export const RESEARCH_EVAL_PRODUCT_BATCH_CASE_DEFINITION_SCHEMA_VERSION =
  "research-eval-product-trace-batch-case.v1" as const;
export const RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES = 2;
export const RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES = 120;

const SHA256 = /^[0-9a-f]{64}$/;
const DATASET_VERSION = /^research-agent-product-scope-batch\.v1\.([0-9a-f]{16})$/;
const CASE_KEY = /^product-trace-(\d{4})$/;

const persistedEvaluatorDefinitions = Object.freeze(
  RESEARCH_EVAL_SEED_METRIC_DEFINITIONS.map((definition) => Object.freeze({
    ...definition,
    definitionHash: researchEvalSeedSha256(definition)
  }))
);
const evaluatorContractHash = researchEvalSeedSha256(persistedEvaluatorDefinitions);

export interface ResearchEvalProductBatchSource {
  goal: string;
  answer: string;
  bindingHash: string;
  productLineage: {
    contractVersion: typeof RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION;
    manifestHash: string;
    sourceCount: number;
    claimCount: number;
    evidenceCount: number;
    artifactCount: number;
  };
}

export interface ResearchEvalProductBatchCaseDefinitionDocument {
  schemaVersion: typeof RESEARCH_EVAL_PRODUCT_BATCH_CASE_DEFINITION_SCHEMA_VERSION;
  caseKey: string;
  caseVersion: typeof RESEARCH_EVAL_SEED_CASE_VERSION;
  datasetVersion: string;
  taskKind: "single_turn";
  capabilities: readonly ["scope_retention", "topic_continuity"];
  executionContract: {
    agentGoalHash: string;
    replaySource: "completed-product-agent-run";
    traceRequirement: "product_lineage";
    processingPolicyVersion: typeof RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION;
    evaluatorContractHash: string;
    externalProcessing: false;
  };
  replayFixture: {
    fixtureHash: string;
  };
  evaluators: typeof persistedEvaluatorDefinitions;
  tags: readonly ["product-trace", "scope-retention", "s1", "batch"];
}

export interface ResearchEvalProductBatchCase {
  caseKey: string;
  caseVersion: typeof RESEARCH_EVAL_SEED_CASE_VERSION;
  taskKind: "single_turn";
  ordinal: number;
  caseHash: string;
  fixtureHash: string;
  definitionDocument: ResearchEvalProductBatchCaseDefinitionDocument;
}

export interface ResearchEvalProductBatchManifestCase {
  ordinal: number;
  caseKey: string;
  caseVersion: typeof RESEARCH_EVAL_SEED_CASE_VERSION;
  caseHash: string;
  fixtureHash: string;
  taskKind: "single_turn";
  evaluatorContractHash: string;
  traceRequirement: "product_lineage";
}

export interface ResearchEvalProductBatchManifest {
  schemaVersion: typeof RESEARCH_EVAL_PRODUCT_BATCH_SCHEMA_VERSION;
  datasetVersion: string;
  datasetKind: typeof RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND;
  maturity: "seed";
  name: "高校图书馆科研写作智能体评测集 · 真实产品范围保持批量回放";
  purpose: "对多个已完成真实产品输出执行同一 S1 范围保持规则回放；不代表原 32 题、专家金标或真实 Judge";
  caseCount: number;
  goldEligible: false;
  externalProcessing: false;
  realJudgeCalls: 0;
  original32Coverage: 0;
  processingPolicyVersion: typeof RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION;
  caseContractVersion: typeof RESEARCH_EVAL_PRODUCT_BATCH_CASE_CONTRACT_VERSION;
  fixtureBundleHash: string;
  cases: readonly ResearchEvalProductBatchManifestCase[];
}

export interface ResearchEvalProductBatchBundle {
  datasetVersion: string;
  manifestHash: string;
  fixtureBundleHash: string;
  manifest: Readonly<ResearchEvalProductBatchManifest>;
  cases: readonly Readonly<ResearchEvalProductBatchCase>[];
}

export class ResearchEvalProductBatchError extends Error {
  constructor(
    public readonly category: "bounds" | "goal" | "answer" | "lineage" | "duplicate" | "integrity",
    message: string
  ) {
    super(message);
    this.name = "ResearchEvalProductBatchError";
  }
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value as Record<string, unknown>).forEach((nested) => deepFreeze(nested));
    Object.freeze(value);
  }
  return value;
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

function safePositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function normalizedAnswer(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function assertHash(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw new ResearchEvalProductBatchError("integrity", `${label} 必须是小写 SHA-256`);
  }
}

function assertSource(source: ResearchEvalProductBatchSource): void {
  if (typeof source.goal !== "string"
    || researchEvalSeedSha256(normalizeResearchEvalSeedGoal(source.goal))
      !== RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH) {
    throw new ResearchEvalProductBatchError("goal", "product batch source 必须匹配 S1 canonical goal");
  }
  if (typeof source.answer !== "string" || !normalizedAnswer(source.answer)) {
    throw new ResearchEvalProductBatchError("answer", "product batch source answer 不能为空");
  }
  assertHash(source.bindingHash, "product batch binding hash");
  const lineage = source.productLineage;
  if (!lineage || lineage.contractVersion !== RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION
    || !SHA256.test(lineage.manifestHash)
    || !safePositiveInteger(lineage.sourceCount)
    || !safePositiveInteger(lineage.claimCount)
    || !safePositiveInteger(lineage.evidenceCount)
    || !safePositiveInteger(lineage.artifactCount)) {
    throw new ResearchEvalProductBatchError("lineage", "product batch source 必须具有完整 product lineage");
  }
}

export function researchEvalProductBatchEvaluatorContractHash(): string {
  return evaluatorContractHash;
}

export function createResearchEvalProductBatchFixtureHash(
  source: ResearchEvalProductBatchSource
): string {
  assertSource(source);
  return researchEvalSeedSha256({
    caseContractVersion: RESEARCH_EVAL_PRODUCT_BATCH_CASE_CONTRACT_VERSION,
    agentGoalHash: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH,
    answerHash: researchEvalSeedSha256(normalizedAnswer(source.answer)),
    bindingHash: source.bindingHash,
    productLineageContractVersion: source.productLineage.contractVersion,
    productLineageManifestHash: source.productLineage.manifestHash,
    productLineageCounts: {
      source: source.productLineage.sourceCount,
      claim: source.productLineage.claimCount,
      evidence: source.productLineage.evidenceCount,
      artifact: source.productLineage.artifactCount
    },
    evaluatorContractHash
  });
}

function caseKey(ordinal: number): string {
  return `product-trace-${String(ordinal + 1).padStart(4, "0")}`;
}

function createDefinition(input: {
  ordinal: number;
  datasetVersion: string;
  fixtureHash: string;
}): ResearchEvalProductBatchCaseDefinitionDocument {
  return {
    schemaVersion: RESEARCH_EVAL_PRODUCT_BATCH_CASE_DEFINITION_SCHEMA_VERSION,
    caseKey: caseKey(input.ordinal),
    caseVersion: RESEARCH_EVAL_SEED_CASE_VERSION,
    datasetVersion: input.datasetVersion,
    taskKind: "single_turn",
    capabilities: RESEARCH_EVAL_SEED_CASE.capabilities,
    executionContract: {
      agentGoalHash: RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH,
      replaySource: "completed-product-agent-run",
      traceRequirement: "product_lineage",
      processingPolicyVersion: RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
      evaluatorContractHash,
      externalProcessing: false
    },
    replayFixture: { fixtureHash: input.fixtureHash },
    evaluators: persistedEvaluatorDefinitions,
    tags: ["product-trace", "scope-retention", "s1", "batch"]
  };
}

export function buildResearchEvalProductBatchDataset(
  sources: readonly ResearchEvalProductBatchSource[]
): Readonly<ResearchEvalProductBatchBundle> {
  if (!Array.isArray(sources) || sources.length < RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES
    || sources.length > RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES) {
    throw new ResearchEvalProductBatchError(
      "bounds",
      `product batch 必须包含 ${RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES}–${RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES} 案`
    );
  }
  const preparedSources = sources.map((source) => ({
    bindingHash: source.bindingHash,
    fixtureHash: createResearchEvalProductBatchFixtureHash(source)
  }));
  if (new Set(preparedSources.map((item) => item.bindingHash)).size !== preparedSources.length) {
    throw new ResearchEvalProductBatchError("duplicate", "product batch 不能重复使用同一 binding");
  }
  const fixtureHashes = preparedSources.map((item) => item.fixtureHash).sort();
  if (new Set(fixtureHashes).size !== fixtureHashes.length) {
    throw new ResearchEvalProductBatchError("duplicate", "product batch 不能包含重复 fixture");
  }
  const fixtureBundleHash = researchEvalSeedSha256(
    fixtureHashes.map((fixtureHash, ordinal) => ({ ordinal, fixtureHash }))
  );
  const datasetVersion = `${RESEARCH_EVAL_PRODUCT_BATCH_DATASET_VERSION_BASE}.${fixtureBundleHash.slice(0, 16)}`;
  const cases = fixtureHashes.map((fixtureHash, ordinal): ResearchEvalProductBatchCase => {
    const definitionDocument = createDefinition({ ordinal, datasetVersion, fixtureHash });
    return {
      caseKey: definitionDocument.caseKey,
      caseVersion: definitionDocument.caseVersion,
      taskKind: definitionDocument.taskKind,
      ordinal,
      caseHash: researchEvalSeedSha256(definitionDocument),
      fixtureHash,
      definitionDocument
    };
  });
  const manifest: ResearchEvalProductBatchManifest = {
    schemaVersion: RESEARCH_EVAL_PRODUCT_BATCH_SCHEMA_VERSION,
    datasetVersion,
    datasetKind: RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND,
    maturity: "seed",
    name: "高校图书馆科研写作智能体评测集 · 真实产品范围保持批量回放",
    purpose: "对多个已完成真实产品输出执行同一 S1 范围保持规则回放；不代表原 32 题、专家金标或真实 Judge",
    caseCount: cases.length,
    goldEligible: false,
    externalProcessing: false,
    realJudgeCalls: 0,
    original32Coverage: 0,
    processingPolicyVersion: RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
    caseContractVersion: RESEARCH_EVAL_PRODUCT_BATCH_CASE_CONTRACT_VERSION,
    fixtureBundleHash,
    cases: cases.map((item) => ({
      ordinal: item.ordinal,
      caseKey: item.caseKey,
      caseVersion: item.caseVersion,
      caseHash: item.caseHash,
      fixtureHash: item.fixtureHash,
      taskKind: item.taskKind,
      evaluatorContractHash,
      traceRequirement: "product_lineage"
    }))
  };
  return deepFreeze({
    datasetVersion,
    manifestHash: researchEvalSeedSha256(manifest),
    fixtureBundleHash,
    manifest,
    cases
  });
}

function assertManifestCase(value: unknown, ordinal: number): asserts value is ResearchEvalProductBatchManifestCase {
  const item = record(value);
  if (!item || !hasExactKeys(item, [
    "ordinal", "caseKey", "caseVersion", "caseHash", "fixtureHash", "taskKind",
    "evaluatorContractHash", "traceRequirement"
  ])) throw new ResearchEvalProductBatchError("integrity", "product batch manifest case 不符合严格合同");
  const keyMatch = typeof item.caseKey === "string" ? CASE_KEY.exec(item.caseKey) : null;
  if (item.ordinal !== ordinal || !keyMatch || Number(keyMatch[1]) !== ordinal + 1
    || item.caseVersion !== RESEARCH_EVAL_SEED_CASE_VERSION || item.taskKind !== "single_turn"
    || item.evaluatorContractHash !== evaluatorContractHash || item.traceRequirement !== "product_lineage") {
    throw new ResearchEvalProductBatchError("integrity", "product batch manifest case identity 已漂移");
  }
  assertHash(item.caseHash, "product batch case hash");
  assertHash(item.fixtureHash, "product batch fixture hash");
}

export function assertResearchEvalProductBatchManifest(
  value: unknown
): asserts value is ResearchEvalProductBatchManifest {
  const manifest = record(value);
  if (!manifest || !hasExactKeys(manifest, [
    "schemaVersion", "datasetVersion", "datasetKind", "maturity", "name", "purpose", "caseCount",
    "goldEligible", "externalProcessing", "realJudgeCalls", "original32Coverage",
    "processingPolicyVersion", "caseContractVersion", "fixtureBundleHash", "cases"
  ])) throw new ResearchEvalProductBatchError("integrity", "product batch manifest 不符合严格合同");
  if (manifest.schemaVersion !== RESEARCH_EVAL_PRODUCT_BATCH_SCHEMA_VERSION
    || manifest.datasetKind !== RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
    || manifest.maturity !== "seed"
    || manifest.name !== "高校图书馆科研写作智能体评测集 · 真实产品范围保持批量回放"
    || manifest.purpose !== "对多个已完成真实产品输出执行同一 S1 范围保持规则回放；不代表原 32 题、专家金标或真实 Judge"
    || manifest.goldEligible !== false || manifest.externalProcessing !== false
    || manifest.realJudgeCalls !== 0 || manifest.original32Coverage !== 0) {
    throw new ResearchEvalProductBatchError("integrity", "product batch manifest 真实性边界已漂移");
  }
  if (manifest.processingPolicyVersion !== RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION
    || manifest.caseContractVersion !== RESEARCH_EVAL_PRODUCT_BATCH_CASE_CONTRACT_VERSION) {
    throw new ResearchEvalProductBatchError("integrity", "product batch manifest 执行合同已漂移");
  }
  if (!Array.isArray(manifest.cases)
    || manifest.cases.length < RESEARCH_EVAL_PRODUCT_BATCH_MIN_CASES
    || manifest.cases.length > RESEARCH_EVAL_PRODUCT_BATCH_MAX_CASES
    || manifest.caseCount !== manifest.cases.length) {
    throw new ResearchEvalProductBatchError("integrity", "product batch manifest caseCount 必须为 2–120");
  }
  manifest.cases.forEach(assertManifestCase);
  const fixtureBundleHash = researchEvalSeedSha256(
    manifest.cases.map((item, ordinal) => ({ ordinal, fixtureHash: (item as ResearchEvalProductBatchManifestCase).fixtureHash }))
  );
  assertHash(manifest.fixtureBundleHash, "product batch fixture bundle hash");
  const version = typeof manifest.datasetVersion === "string" ? DATASET_VERSION.exec(manifest.datasetVersion) : null;
  if (fixtureBundleHash !== manifest.fixtureBundleHash || !version
    || version[1] !== fixtureBundleHash.slice(0, 16)) {
    throw new ResearchEvalProductBatchError("integrity", "product batch 内容寻址身份已漂移");
  }
  const fixtureHashes = manifest.cases.map((item) => (item as ResearchEvalProductBatchManifestCase).fixtureHash);
  if (new Set(fixtureHashes).size !== fixtureHashes.length
    || fixtureHashes.some((hash, index) => index > 0 && fixtureHashes[index - 1]! > hash)) {
    throw new ResearchEvalProductBatchError("integrity", "product batch fixture 顺序或唯一性已漂移");
  }
}

function assertDefinition(
  value: unknown,
  expected: ResearchEvalProductBatchManifestCase,
  datasetVersion: string
): asserts value is ResearchEvalProductBatchCaseDefinitionDocument {
  const definition = record(value);
  if (!definition || !hasExactKeys(definition, [
    "schemaVersion", "caseKey", "caseVersion", "datasetVersion", "taskKind", "capabilities",
    "executionContract", "replayFixture", "evaluators", "tags"
  ])) throw new ResearchEvalProductBatchError("integrity", "product batch definition 不符合严格合同");
  const execution = record(definition.executionContract);
  const replayFixture = record(definition.replayFixture);
  if (definition.schemaVersion !== RESEARCH_EVAL_PRODUCT_BATCH_CASE_DEFINITION_SCHEMA_VERSION
    || definition.caseKey !== expected.caseKey || definition.caseVersion !== expected.caseVersion
    || definition.datasetVersion !== datasetVersion || definition.taskKind !== "single_turn"
    || stableResearchEvalSeedJson(definition.capabilities) !== stableResearchEvalSeedJson(RESEARCH_EVAL_SEED_CASE.capabilities)
    || stableResearchEvalSeedJson(definition.tags) !== stableResearchEvalSeedJson(["product-trace", "scope-retention", "s1", "batch"])
    || stableResearchEvalSeedJson(definition.evaluators) !== stableResearchEvalSeedJson(persistedEvaluatorDefinitions)) {
    throw new ResearchEvalProductBatchError("integrity", "product batch definition 固定语义已漂移");
  }
  if (!execution || !hasExactKeys(execution, [
    "agentGoalHash", "replaySource", "traceRequirement", "processingPolicyVersion",
    "evaluatorContractHash", "externalProcessing"
  ]) || execution.agentGoalHash !== RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH
    || execution.replaySource !== "completed-product-agent-run"
    || execution.traceRequirement !== "product_lineage"
    || execution.processingPolicyVersion !== RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION
    || execution.evaluatorContractHash !== evaluatorContractHash
    || execution.externalProcessing !== false) {
    throw new ResearchEvalProductBatchError("integrity", "product batch definition 执行合同已漂移");
  }
  if (!replayFixture || !hasExactKeys(replayFixture, ["fixtureHash"])
    || replayFixture.fixtureHash !== expected.fixtureHash) {
    throw new ResearchEvalProductBatchError("integrity", "product batch definition fixture 已漂移");
  }
}

export function assertResearchEvalProductBatchCases(input: {
  manifest: ResearchEvalProductBatchManifest;
  cases: readonly unknown[];
}): void {
  if (!Array.isArray(input.cases) || input.cases.length !== input.manifest.caseCount) {
    throw new ResearchEvalProductBatchError("integrity", "product batch case ledger 数量已漂移");
  }
  for (let ordinal = 0; ordinal < input.cases.length; ordinal += 1) {
    const value = record(input.cases[ordinal]);
    const expected = input.manifest.cases[ordinal]!;
    if (!value || !hasExactKeys(value, [
      "caseKey", "caseVersion", "taskKind", "ordinal", "caseHash", "fixtureHash", "definitionDocument"
    ]) || value.caseKey !== expected.caseKey || value.caseVersion !== expected.caseVersion
      || value.taskKind !== expected.taskKind || value.ordinal !== expected.ordinal
      || value.caseHash !== expected.caseHash || value.fixtureHash !== expected.fixtureHash) {
      throw new ResearchEvalProductBatchError("integrity", "product batch case ledger identity 已漂移");
    }
    assertDefinition(value.definitionDocument, expected, input.manifest.datasetVersion);
    if (researchEvalSeedSha256(value.definitionDocument) !== expected.caseHash) {
      throw new ResearchEvalProductBatchError("integrity", "product batch definition hash 已漂移");
    }
  }
}
