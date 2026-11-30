import { createHash } from "node:crypto";

export const RESEARCH_EVAL_CANARY_DATASET_VERSION = "research-eval-infrastructure-canary.v1";
export const RESEARCH_EVAL_CANARY_SCHEMA_VERSION = "research-eval-canary-schema.v1";
export const RESEARCH_EVAL_CANARY_PROCESSING_POLICY = "deterministic-no-egress.v1";
export const RESEARCH_EVAL_CANARY_CANDIDATE_ALIAS = "internal-ledger-probe.v1";
export const RESEARCH_EVAL_CANARY_JUDGE_ALIAS = "internal-lineage-verifier.v1";

export type ResearchEvalCanaryCode =
  | "dataset_manifest_integrity"
  | "case_fixture_integrity"
  | "project_authority_current"
  | "run_ledger_integrity";

export interface ResearchEvalCanaryCaseDefinition {
  caseKey: string;
  ordinal: number;
  taskKind: "security" | "recovery";
  code: ResearchEvalCanaryCode;
  label: string;
  metric: {
    evaluatorType: "rule" | "runtime";
    name: string;
    threshold: "1.000000";
    direction: "gte";
    unit: "boolean";
  };
  tracePolicy: "server_verified_no_product_trace";
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

export function stableResearchEvalJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

export function researchEvalSha256(value: unknown): string {
  return createHash("sha256").update(typeof value === "string" ? value : stableResearchEvalJson(value), "utf8").digest("hex");
}

export const RESEARCH_EVAL_CANARY_CASES: readonly ResearchEvalCanaryCaseDefinition[] = [
  {
    caseKey: "dataset-manifest-integrity",
    ordinal: 0,
    taskKind: "security",
    code: "dataset_manifest_integrity",
    label: "数据集清单与冻结哈希一致",
    metric: { evaluatorType: "rule", name: "manifest_integrity", threshold: "1.000000", direction: "gte", unit: "boolean" },
    tracePolicy: "server_verified_no_product_trace"
  },
  {
    caseKey: "case-fixture-integrity",
    ordinal: 1,
    taskKind: "security",
    code: "case_fixture_integrity",
    label: "全部用例定义与夹具哈希一致",
    metric: { evaluatorType: "rule", name: "fixture_integrity", threshold: "1.000000", direction: "gte", unit: "boolean" },
    tracePolicy: "server_verified_no_product_trace"
  },
  {
    caseKey: "project-authority-current",
    ordinal: 2,
    taskKind: "security",
    code: "project_authority_current",
    label: "运行创建者仍为活动项目写成员",
    metric: { evaluatorType: "runtime", name: "authority_current", threshold: "1.000000", direction: "gte", unit: "boolean" },
    tracePolicy: "server_verified_no_product_trace"
  },
  {
    caseKey: "run-ledger-integrity",
    ordinal: 3,
    taskKind: "recovery",
    code: "run_ledger_integrity",
    label: "运行用例与冻结数据集一一对应",
    metric: { evaluatorType: "runtime", name: "ledger_integrity", threshold: "1.000000", direction: "gte", unit: "boolean" },
    tracePolicy: "server_verified_no_product_trace"
  }
] as const;

export const RESEARCH_EVAL_CANARY_MANIFEST = {
  schemaVersion: RESEARCH_EVAL_CANARY_SCHEMA_VERSION,
  datasetVersion: RESEARCH_EVAL_CANARY_DATASET_VERSION,
  maturity: "canary",
  purpose: "验证正式评测运行账本、幂等、租约、ACL 与服务端指标聚合；不评价模型或科研答案质量",
  externalProcessing: false,
  cases: RESEARCH_EVAL_CANARY_CASES.map((item) => ({
    caseKey: item.caseKey,
    ordinal: item.ordinal,
    taskKind: item.taskKind,
    code: item.code,
    metric: item.metric,
    tracePolicy: item.tracePolicy
  }))
} as const;

export const RESEARCH_EVAL_CANARY_MANIFEST_HASH = researchEvalSha256(RESEARCH_EVAL_CANARY_MANIFEST);
export const RESEARCH_EVAL_CANARY_FIXTURE_BUNDLE_HASH = researchEvalSha256(
  RESEARCH_EVAL_CANARY_CASES.map((item) => ({ caseKey: item.caseKey, code: item.code, tracePolicy: item.tracePolicy }))
);

export interface ResearchEvalRuntimeIdentity {
  sourceCommit: string;
  migrationHead: string;
  runtimeImageDigest: string;
}

export function loadResearchEvalRuntimeIdentity(environment: NodeJS.ProcessEnv = process.env): ResearchEvalRuntimeIdentity {
  const sourceCommit = environment.RESEARCH_EVAL_SOURCE_COMMIT?.trim() ?? "";
  const migrationHead = environment.RESEARCH_EVAL_MIGRATION_HEAD?.trim() ?? "";
  const runtimeImageDigest = environment.RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST?.trim() ?? "";
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) throw new Error("RESEARCH_EVAL_SOURCE_COMMIT_INVALID");
  if (!/^[A-Za-z0-9._-]{3,120}$/.test(migrationHead)) throw new Error("RESEARCH_EVAL_MIGRATION_HEAD_INVALID");
  if (!/^sha256:[0-9a-f]{64}$/.test(runtimeImageDigest)) throw new Error("RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST_INVALID");
  return { sourceCommit, migrationHead, runtimeImageDigest };
}

export function researchEvalCanaryVersionBundleHash(identity: ResearchEvalRuntimeIdentity): string {
  return researchEvalSha256({
    datasetVersion: RESEARCH_EVAL_CANARY_DATASET_VERSION,
    schemaVersion: RESEARCH_EVAL_CANARY_SCHEMA_VERSION,
    processingPolicyVersion: RESEARCH_EVAL_CANARY_PROCESSING_POLICY,
    sourceCommit: identity.sourceCommit,
    migrationHead: identity.migrationHead,
    runtimeImageDigest: identity.runtimeImageDigest
  });
}
