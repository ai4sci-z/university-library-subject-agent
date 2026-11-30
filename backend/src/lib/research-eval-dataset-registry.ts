import {
  RESEARCH_EVAL_CANARY_CASES,
  RESEARCH_EVAL_CANARY_DATASET_VERSION,
  RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH,
  RESEARCH_EVAL_CANARY_MANIFEST,
  RESEARCH_EVAL_CANARY_MANIFEST_HASH,
  RESEARCH_EVAL_CANARY_PROCESSING_POLICY,
  RESEARCH_EVAL_CANARY_SCHEMA_VERSION,
  researchEvalSha256
} from "./research-eval-canary.js";
import {
  RESEARCH_EVAL_JUDGE_CANARY_CASE,
  RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION,
  RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
  RESEARCH_EVAL_JUDGE_CANARY_MANIFEST,
  RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION
} from "./research-eval-judge-canary.js";
import {
  assertResearchEvalProductBatchCases,
  assertResearchEvalProductBatchManifest,
  RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND,
  RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
  RESEARCH_EVAL_PRODUCT_BATCH_SCHEMA_VERSION,
  ResearchEvalProductBatchError,
  type ResearchEvalProductBatchManifest
} from "./research-eval-product-batch.js";
import {
  RESEARCH_EVAL_SEED_CASE,
  RESEARCH_EVAL_SEED_CASE_HASH,
  RESEARCH_EVAL_SEED_DATASET_HASH,
  RESEARCH_EVAL_SEED_DATASET_VERSION,
  RESEARCH_EVAL_SEED_FIXTURE_BUNDLE_HASH,
  RESEARCH_EVAL_SEED_FIXTURE_HASH,
  RESEARCH_EVAL_SEED_MANIFEST,
  RESEARCH_EVAL_SEED_PROCESSING_POLICY_VERSION,
  RESEARCH_EVAL_SEED_SCHEMA_VERSION,
  researchEvalSeedSha256
} from "./research-eval-seed-dataset.js";

export type ResearchEvalRegisteredDatasetKind =
  | "canary"
  | "seed"
  | "judge_canary"
  | typeof RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND;

export type ResearchEvalDatasetExecutionKind =
  | "infrastructure_canary"
  | "seed_product_trace"
  | "judge_ledger_canary"
  | "product_trace_batch";

export interface ResearchEvalDatasetRegistryRow {
  status: "draft" | "published" | "retired";
  datasetVersion: string;
  schemaVersion: string;
  maturity: "canary" | "seed" | "gold";
  manifestHash: string;
  manifestDocument: unknown;
  fixtureBundleHash: string;
  caseCount: number;
}

export interface ResearchEvalDatasetRegistryCaseRow {
  caseKey: string;
  caseVersion: string;
  taskKind: string;
  ordinal: number;
  caseHash: string;
  fixtureHash: string;
  definitionDocument: unknown;
}

export interface ResearchEvalDatasetCaseIdentity {
  ordinal: number;
  caseHash: string;
  fixtureHash: string;
}

declare const datasetDescriptorBrand: unique symbol;

export type ResearchEvalDatasetDescriptor = Readonly<{
  datasetKind: ResearchEvalRegisteredDatasetKind;
  executionKind: ResearchEvalDatasetExecutionKind;
  datasetVersion: string;
  datasetHash: string;
  fixtureBundleHash: string;
  maturity: "canary" | "seed";
  caseCount: number;
  processingPolicyVersion: string;
  externalProcessing: false;
  goldEligible: false;
  realJudgeCalls: 0;
  original32Coverage: 0;
  cases: readonly Readonly<ResearchEvalDatasetCaseIdentity>[];
  [datasetDescriptorBrand]: true;
}>;

export class ResearchEvalDatasetRegistryError extends Error {
  constructor(
    public readonly category: "unknown" | "unpublished" | "drift",
    message: string
  ) {
    super(message);
    this.name = "ResearchEvalDatasetRegistryError";
  }
}

/**
 * Phase A structural provenance only. Membership proves that the object passed
 * the strict resolver in this process; it does not prove the supplied rows came
 * from MySQL, that an ACL/store lock was held, or that execution may start.
 */
const structurallyResolvedDescriptors = new WeakSet<object>();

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

function issueDescriptor(input: Omit<ResearchEvalDatasetDescriptor, typeof datasetDescriptorBrand>): ResearchEvalDatasetDescriptor {
  const cases = Object.freeze(input.cases.map((item) => Object.freeze({ ...item })));
  const descriptor = Object.freeze({ ...input, cases }) as ResearchEvalDatasetDescriptor;
  structurallyResolvedDescriptors.add(descriptor);
  return descriptor;
}

function assertReadableStatus(row: ResearchEvalDatasetRegistryRow, allowRetired: boolean): void {
  if (row.status !== "published" && !(allowRetired && row.status === "retired")) {
    throw new ResearchEvalDatasetRegistryError("unpublished", "research eval dataset 必须保持 published");
  }
}

function assertFixedDataset(input: {
  row: ResearchEvalDatasetRegistryRow;
  datasetVersion: string;
  schemaVersion: string;
  maturity: "canary" | "seed";
  manifestHash: string;
  manifestDocument: unknown;
  fixtureBundleHash: string;
  caseCount: number;
}): void {
  const row = input.row;
  if (row.datasetVersion !== input.datasetVersion || row.schemaVersion !== input.schemaVersion
    || row.maturity !== input.maturity || row.manifestHash !== input.manifestHash
    || row.fixtureBundleHash !== input.fixtureBundleHash || row.caseCount !== input.caseCount
    || researchEvalSha256(row.manifestDocument) !== input.manifestHash
    || researchEvalSha256(input.manifestDocument) !== input.manifestHash) {
    throw new ResearchEvalDatasetRegistryError("drift", "research eval 固定 dataset 身份已漂移");
  }
}

function canaryCases(): readonly ResearchEvalDatasetRegistryCaseRow[] {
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

function seedCases(): readonly ResearchEvalDatasetRegistryCaseRow[] {
  return [{
    caseKey: RESEARCH_EVAL_SEED_MANIFEST.cases[0].caseKey,
    caseVersion: RESEARCH_EVAL_SEED_MANIFEST.cases[0].caseVersion,
    taskKind: RESEARCH_EVAL_SEED_MANIFEST.cases[0].taskKind,
    ordinal: 0,
    caseHash: RESEARCH_EVAL_SEED_CASE_HASH,
    fixtureHash: RESEARCH_EVAL_SEED_FIXTURE_HASH,
    definitionDocument: RESEARCH_EVAL_SEED_CASE
  }];
}

function judgeCanaryCases(): readonly ResearchEvalDatasetRegistryCaseRow[] {
  return [{
    caseKey: RESEARCH_EVAL_JUDGE_CANARY_CASE.caseKey,
    caseVersion: RESEARCH_EVAL_JUDGE_CANARY_CASE.caseVersion,
    taskKind: RESEARCH_EVAL_JUDGE_CANARY_CASE.taskKind,
    ordinal: 0,
    caseHash: RESEARCH_EVAL_JUDGE_CANARY_CASE_HASH,
    fixtureHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_HASH,
    definitionDocument: RESEARCH_EVAL_JUDGE_CANARY_CASE
  }];
}

function assertLegacyCaseLedger(
  actualRows: readonly ResearchEvalDatasetRegistryCaseRow[],
  expectedRows: readonly ResearchEvalDatasetRegistryCaseRow[]
): void {
  if (!Array.isArray(actualRows) || actualRows.length !== expectedRows.length) {
    throw new ResearchEvalDatasetRegistryError("drift", "research eval legacy case ledger 数量已漂移");
  }
  const actual = [...actualRows].sort((left, right) => left.ordinal - right.ordinal);
  const expected = [...expectedRows].sort((left, right) => left.ordinal - right.ordinal);
  for (let index = 0; index < expected.length; index += 1) {
    const row = record(actual[index]);
    const frozen = expected[index]!;
    if (!row || !hasExactKeys(row, [
      "caseKey", "caseVersion", "taskKind", "ordinal", "caseHash", "fixtureHash", "definitionDocument"
    ])) {
      throw new ResearchEvalDatasetRegistryError("drift",
        `research eval legacy case ledger ${index} 结构已漂移`);
    }
    let definitionMatches = false;
    try {
      definitionMatches = researchEvalSha256(row.definitionDocument) === researchEvalSha256(frozen.definitionDocument);
    } catch {
      definitionMatches = false;
    }
    if (row.caseKey !== frozen.caseKey || row.caseVersion !== frozen.caseVersion
      || row.taskKind !== frozen.taskKind || row.ordinal !== frozen.ordinal) {
      throw new ResearchEvalDatasetRegistryError("drift",
        `research eval legacy case ledger ${index} 身份已漂移`);
    }
    if (row.caseHash !== frozen.caseHash || row.fixtureHash !== frozen.fixtureHash) {
      throw new ResearchEvalDatasetRegistryError("drift",
        `research eval legacy case ledger ${index} hash 已漂移`);
    }
    if (!definitionMatches) {
      throw new ResearchEvalDatasetRegistryError("drift",
        `research eval legacy case ledger ${index} definition 已漂移`);
    }
  }
}

function resolveLegacy(
  row: ResearchEvalDatasetRegistryRow,
  cases: readonly ResearchEvalDatasetRegistryCaseRow[]
): ResearchEvalDatasetDescriptor | null {
  if (row.manifestHash === RESEARCH_EVAL_CANARY_MANIFEST_HASH) {
    assertFixedDataset({
      row,
      datasetVersion: RESEARCH_EVAL_CANARY_DATASET_VERSION,
      schemaVersion: RESEARCH_EVAL_CANARY_SCHEMA_VERSION,
      maturity: "canary",
      manifestHash: RESEARCH_EVAL_CANARY_MANIFEST_HASH,
      manifestDocument: RESEARCH_EVAL_CANARY_MANIFEST,
      fixtureBundleHash: RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH,
      caseCount: RESEARCH_EVAL_CANARY_CASES.length
    });
    const frozenCases = canaryCases();
    assertLegacyCaseLedger(cases, frozenCases);
    return issueDescriptor({
      datasetKind: "canary",
      executionKind: "infrastructure_canary",
      datasetVersion: RESEARCH_EVAL_CANARY_DATASET_VERSION,
      datasetHash: RESEARCH_EVAL_CANARY_MANIFEST_HASH,
      fixtureBundleHash: RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH,
      maturity: "canary",
      caseCount: RESEARCH_EVAL_CANARY_CASES.length,
      processingPolicyVersion: RESEARCH_EVAL_CANARY_PROCESSING_POLICY,
      externalProcessing: false,
      goldEligible: false,
      realJudgeCalls: 0,
      original32Coverage: 0,
      cases: frozenCases.map(({ ordinal, caseHash, fixtureHash }) => ({ ordinal, caseHash, fixtureHash }))
    });
  }
  if (row.manifestHash === RESEARCH_EVAL_SEED_DATASET_HASH) {
    assertFixedDataset({
      row,
      datasetVersion: RESEARCH_EVAL_SEED_DATASET_VERSION,
      schemaVersion: RESEARCH_EVAL_SEED_SCHEMA_VERSION,
      maturity: "seed",
      manifestHash: RESEARCH_EVAL_SEED_DATASET_HASH,
      manifestDocument: RESEARCH_EVAL_SEED_MANIFEST,
      fixtureBundleHash: RESEARCH_EVAL_SEED_FIXTURE_BUNDLE_HASH,
      caseCount: 1
    });
    const frozenCases = seedCases();
    assertLegacyCaseLedger(cases, frozenCases);
    return issueDescriptor({
      datasetKind: "seed",
      executionKind: "seed_product_trace",
      datasetVersion: RESEARCH_EVAL_SEED_DATASET_VERSION,
      datasetHash: RESEARCH_EVAL_SEED_DATASET_HASH,
      fixtureBundleHash: RESEARCH_EVAL_SEED_FIXTURE_BUNDLE_HASH,
      maturity: "seed",
      caseCount: 1,
      processingPolicyVersion: RESEARCH_EVAL_SEED_PROCESSING_POLICY_VERSION,
      externalProcessing: false,
      goldEligible: false,
      realJudgeCalls: 0,
      original32Coverage: 0,
      cases: frozenCases.map(({ ordinal, caseHash, fixtureHash }) => ({ ordinal, caseHash, fixtureHash }))
    });
  }
  if (row.manifestHash === RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH) {
    assertFixedDataset({
      row,
      datasetVersion: RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
      schemaVersion: RESEARCH_EVAL_JUDGE_CANARY_SCHEMA_VERSION,
      maturity: "canary",
      manifestHash: RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
      manifestDocument: RESEARCH_EVAL_JUDGE_CANARY_MANIFEST,
      fixtureBundleHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH,
      caseCount: 1
    });
    const frozenCases = judgeCanaryCases();
    assertLegacyCaseLedger(cases, frozenCases);
    return issueDescriptor({
      datasetKind: "judge_canary",
      executionKind: "judge_ledger_canary",
      datasetVersion: RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
      datasetHash: RESEARCH_EVAL_JUDGE_CANARY_DATASET_HASH,
      fixtureBundleHash: RESEARCH_EVAL_JUDGE_CANARY_FIXTURE_BUNDLE_HASH,
      maturity: "canary",
      caseCount: 1,
      processingPolicyVersion: RESEARCH_EVAL_JUDGE_CANARY_EXECUTION_POLICY_VERSION,
      externalProcessing: false,
      goldEligible: false,
      realJudgeCalls: 0,
      original32Coverage: 0,
      cases: frozenCases.map(({ ordinal, caseHash, fixtureHash }) => ({ ordinal, caseHash, fixtureHash }))
    });
  }
  return null;
}

function resolveProductBatch(input: {
  dataset: ResearchEvalDatasetRegistryRow;
  cases: readonly ResearchEvalDatasetRegistryCaseRow[];
}): ResearchEvalDatasetDescriptor {
  try {
    assertResearchEvalProductBatchManifest(input.dataset.manifestDocument);
    const manifest = input.dataset.manifestDocument as ResearchEvalProductBatchManifest;
    if (input.dataset.datasetVersion !== manifest.datasetVersion
      || input.dataset.schemaVersion !== RESEARCH_EVAL_PRODUCT_BATCH_SCHEMA_VERSION
      || input.dataset.maturity !== "seed"
      || input.dataset.caseCount !== manifest.caseCount
      || input.dataset.fixtureBundleHash !== manifest.fixtureBundleHash
      || input.dataset.manifestHash !== researchEvalSeedSha256(manifest)) {
      throw new ResearchEvalProductBatchError("integrity", "product batch dataset row 已漂移");
    }
    assertResearchEvalProductBatchCases({ manifest, cases: input.cases });
    return issueDescriptor({
      datasetKind: RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND,
      executionKind: "product_trace_batch",
      datasetVersion: manifest.datasetVersion,
      datasetHash: input.dataset.manifestHash,
      fixtureBundleHash: manifest.fixtureBundleHash,
      maturity: "seed",
      caseCount: manifest.caseCount,
      processingPolicyVersion: RESEARCH_EVAL_PRODUCT_BATCH_PROCESSING_POLICY_VERSION,
      // These are registry-owned invariants. They are not copied from the JSON document.
      externalProcessing: false,
      goldEligible: false,
      realJudgeCalls: 0,
      original32Coverage: 0,
      cases: manifest.cases.map((item) => ({
        ordinal: item.ordinal,
        caseHash: item.caseHash,
        fixtureHash: item.fixtureHash
      }))
    });
  } catch (error) {
    if (error instanceof ResearchEvalProductBatchError) {
      throw new ResearchEvalDatasetRegistryError("drift", error.message);
    }
    throw error;
  }
}

function resolveDatasetDescriptor(input: {
  dataset: ResearchEvalDatasetRegistryRow;
  cases: readonly ResearchEvalDatasetRegistryCaseRow[];
}, allowRetired: boolean): ResearchEvalDatasetDescriptor {
  assertReadableStatus(input.dataset, allowRetired);
  const legacy = resolveLegacy(input.dataset, input.cases);
  if (legacy) return legacy;
  const manifest = record(input.dataset.manifestDocument);
  if (manifest?.datasetKind === RESEARCH_EVAL_PRODUCT_BATCH_DATASET_KIND
    || manifest?.schemaVersion === RESEARCH_EVAL_PRODUCT_BATCH_SCHEMA_VERSION) {
    return resolveProductBatch(input);
  }
  throw new ResearchEvalDatasetRegistryError("unknown", "research eval dataset 不在服务端注册表中");
}

/** Execution-time resolution: only a currently published dataset is eligible. */
export function resolveResearchEvalDatasetDescriptor(input: {
  dataset: ResearchEvalDatasetRegistryRow;
  cases: readonly ResearchEvalDatasetRegistryCaseRow[];
}): ResearchEvalDatasetDescriptor {
  return resolveDatasetDescriptor(input, false);
}

/**
 * Historical read resolution preserves immutable terminal run evidence after a
 * dataset is retired. Draft datasets remain unreadable, and every manifest,
 * case and hash invariant is still checked exactly as at execution time.
 */
export function resolveResearchEvalHistoricalDatasetDescriptor(input: {
  dataset: ResearchEvalDatasetRegistryRow;
  cases: readonly ResearchEvalDatasetRegistryCaseRow[];
}): ResearchEvalDatasetDescriptor {
  return resolveDatasetDescriptor(input, true);
}

export function assertResearchEvalDatasetDescriptor(
  descriptor: ResearchEvalDatasetDescriptor
): void {
  if (!descriptor || !structurallyResolvedDescriptors.has(descriptor)) {
    throw new ResearchEvalDatasetRegistryError("unknown", "research eval descriptor 未经进程内严格结构 resolver 解析");
  }
}
