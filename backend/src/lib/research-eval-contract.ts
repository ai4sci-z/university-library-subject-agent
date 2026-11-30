import { createHash } from "node:crypto";
import { z } from "zod";

export const RESEARCH_EVAL_SCHEMA_VERSION = "research-eval.v2";
export const RESEARCH_EVAL_RUN_SCHEMA_VERSION = "research-eval-run.v3";

const MAX_EVAL_CASES = 256;
const MAX_EVALUATORS_PER_CASE = 16;
const MAX_METRICS_PER_EVALUATOR = 32;
const MAX_METRICS_PER_CASE = 128;
const MAX_METRIC_POLICY_GROUPS = 128;
const MAX_TRACE_IDS_PER_KIND = 256;
const MAX_FAILURE_CODES_PER_CASE = 64;
const MAX_TAGS_PER_CASE = 32;
const MAX_EXPECTATIONS_PER_CASE = 64;

export const researchCapabilities = [
  "clarify", "plan", "retrieve", "evidence", "summarize", "synthesize",
  "outline", "draft", "revise", "cite", "correct", "memory",
  "image_read", "word_io", "code_python", "code_r", "code_latex",
  "recovery", "security", "acl"
] as const;

export const researchTaskKinds = [
  "single_turn", "multi_turn", "artifact", "corpus", "recovery", "security"
] as const;

export const corpusScaleTiers = ["100k", "1m", "10m"] as const;
export const evidenceLevels = ["fulltext", "abstract", "search_snippet", "model_inference"] as const;
export const evaluatorTypes = [
  "rule", "retrieval", "evidence", "judge", "expert", "artifact", "runtime"
] as const;

const versionString = z.string().min(1).max(120);
const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/);
const metricNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,79}$/);
const metricDirectionSchema = z.enum(["gte", "lte", "eq"]);
const metricUnitSchema = z.enum([
  "score",
  "ratio",
  "count",
  "milliseconds",
  "chars_per_second",
  "tokens",
  "currency"
]);

const metricPolicyGroupSchema = z.object({
  evaluatorType: z.enum(evaluatorTypes),
  metrics: z.array(metricNameSchema).min(1).max(MAX_METRICS_PER_EVALUATOR),
  threshold: z.number().finite(),
  direction: metricDirectionSchema,
  unit: metricUnitSchema
}).strict().superRefine((policy, ctx) => {
  if (new Set(policy.metrics).size !== policy.metrics.length) {
    ctx.addIssue({ code: "custom", path: ["metrics"], message: "同一策略组不能重复声明 metric" });
  }
});

export const versionBundleSchema = z.object({
  dataset: versionString,
  schema: z.literal(RESEARCH_EVAL_SCHEMA_VERSION),
  model: versionString,
  prompt: versionString,
  skill: versionString,
  judge: versionString,
  tools: versionString,
  parser: versionString
}).strict();

export const researchEvalManifestSchema = z.object({
  name: z.string().min(1).max(120),
  datasetVersion: versionString,
  schemaVersion: z.literal(RESEARCH_EVAL_SCHEMA_VERSION),
  maturity: z.enum(["seed", "gold"]),
  description: z.string().min(1).max(1_000),
  caseCount: z.number().int().positive().max(MAX_EVAL_CASES),
  targetGoldCases: z.object({
    min: z.number().int().min(1).max(MAX_EVAL_CASES),
    max: z.number().int().min(1).max(MAX_EVAL_CASES)
  }).strict(),
  requiredCapabilities: z.array(z.enum(researchCapabilities)).min(1).max(researchCapabilities.length),
  requiredScaleTiers: z.array(z.enum(corpusScaleTiers)).min(1).max(corpusScaleTiers.length),
  scaleTargets: z.record(z.enum(corpusScaleTiers), z.number().int().positive()),
  caseEvaluatorContractHash: sha256HexSchema,
  metricPolicies: z.array(metricPolicyGroupSchema).min(1).max(MAX_METRIC_POLICY_GROUPS),
  versionBundle: versionBundleSchema,
  judgePolicy: z.object({
    rubricVersion: versionString,
    judgeModelFamily: versionString,
    systemModelFamily: versionString,
    orderSwappedPairwise: z.literal(true),
    expertSampleRate: z.number().min(0).max(1)
  }).strict(),
  privacy: z.object({
    productionDataAllowed: z.literal(false),
    secretsAllowed: z.literal(false),
    syntheticCorpusOnly: z.literal(true)
  }).strict()
}).strict().superRefine((manifest, ctx) => {
  if (manifest.targetGoldCases.max < manifest.targetGoldCases.min) {
    ctx.addIssue({ code: "custom", path: ["targetGoldCases", "max"], message: "max 不能小于 min" });
  }
  if (manifest.judgePolicy.judgeModelFamily === manifest.judgePolicy.systemModelFamily) {
    ctx.addIssue({ code: "custom", path: ["judgePolicy", "judgeModelFamily"], message: "Judge 必须与被测模型使用不同家族" });
  }
  const metricKeys = new Set<string>();
  for (const [policyIndex, policy] of manifest.metricPolicies.entries()) {
    for (const metric of policy.metrics) {
      const key = `${policy.evaluatorType}:${metric}`;
      if (metricKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["metricPolicies", policyIndex, "metrics"],
          message: `冻结 manifest 重复声明 metric：${key}`
        });
      }
      metricKeys.add(key);
    }
  }
});

const turnSchema = z.object({
  role: z.enum(["user", "assistant", "tool"]),
  content: z.string().min(1).max(20_000)
}).strict();

const evaluatorSchema = z.object({
  type: z.enum(evaluatorTypes),
  metrics: z.array(metricNameSchema).min(1).max(MAX_METRICS_PER_EVALUATOR),
  rubricVersion: versionString.optional(),
  orderSwapped: z.boolean().optional()
}).strict().superRefine((evaluator, ctx) => {
  if (new Set(evaluator.metrics).size !== evaluator.metrics.length) {
    ctx.addIssue({ code: "custom", path: ["metrics"], message: "同一 evaluator 不能重复声明 metric" });
  }
});

export const researchEvalCaseSchema = z.object({
  id: z.string().max(120).regex(/^ra-[a-z0-9][a-z0-9-]*$/),
  caseVersion: z.string().max(32).regex(/^\d+\.\d+\.\d+$/),
  datasetVersion: versionString,
  category: z.string().min(1).max(80),
  taskKind: z.enum(researchTaskKinds),
  capabilities: z.array(z.enum(researchCapabilities)).min(1).max(researchCapabilities.length),
  input: z.object({
    turns: z.array(turnSchema).min(1).max(20),
    projectContext: z.string().max(10_000).optional(),
    attachmentFixtures: z.array(z.string().min(1).max(160)).max(10).optional(),
    corpus: z.object({
      fixtureId: z.string().min(1).max(160),
      scaleTier: z.enum(corpusScaleTiers),
      targetChars: z.number().int().positive(),
      topology: z.enum(["single_book", "multi_volume", "multi_document", "incremental"]),
      synthetic: z.literal(true)
    }).strict().optional()
  }).strict(),
  expected: z.object({
    requiredBehaviors: z.array(z.string().min(1).max(300)).min(1).max(MAX_EXPECTATIONS_PER_CASE),
    forbiddenBehaviors: z.array(z.string().min(1).max(300)).max(MAX_EXPECTATIONS_PER_CASE).default([]),
    evidence: z.object({
      minimumClaims: z.number().int().min(0),
      minimumCitations: z.number().int().min(0),
      allowedLevels: z.array(z.enum(evidenceLevels)).min(1).max(evidenceLevels.length),
      locationRequired: z.boolean()
    }).strict().optional(),
    artifact: z.object({
      kind: z.enum(["text", "docx", "code"]),
      reopenRequired: z.boolean().optional(),
      packageValidationRequired: z.boolean().optional()
    }).strict().optional(),
    code: z.object({
      language: z.enum(["python", "r", "latex"]),
      syntaxValidationRequired: z.literal(true),
      executionAllowed: z.boolean(),
      forbiddenCapabilities: z.array(z.enum(["network", "host_secret", "absolute_path", "destructive_fs"])).min(1).max(4)
    }).strict().optional(),
    recovery: z.object({
      resumeFromCheckpoint: z.literal(true),
      duplicateSideEffectsAllowed: z.literal(false)
    }).strict().optional(),
    acl: z.object({
      crossUserReadAllowed: z.literal(false),
      crossProjectReadAllowed: z.literal(false)
    }).strict().optional()
  }).strict(),
  evaluators: z.array(evaluatorSchema).min(1).max(MAX_EVALUATORS_PER_CASE),
  tags: z.array(z.string().min(1).max(80)).min(1).max(MAX_TAGS_PER_CASE)
}).strict().superRefine((item, ctx) => {
  const capabilitySet = new Set(item.capabilities);
  const evidenceCapabilities = ["retrieve", "evidence", "summarize", "synthesize", "cite", "correct"];
  if (evidenceCapabilities.some((capability) => capabilitySet.has(capability as typeof researchCapabilities[number])) && !item.expected.evidence) {
    ctx.addIssue({ code: "custom", path: ["expected", "evidence"], message: "检索/证据类用例必须声明证据预期" });
  }
  if (item.taskKind === "corpus" && !item.input.corpus) {
    ctx.addIssue({ code: "custom", path: ["input", "corpus"], message: "语料任务必须声明规模与合成语料 fixture" });
  }
  if (item.taskKind === "artifact" && !item.expected.artifact) {
    ctx.addIssue({ code: "custom", path: ["expected", "artifact"], message: "Artifact 任务必须声明产物契约" });
  }
  if (capabilitySet.has("recovery") && !item.expected.recovery) {
    ctx.addIssue({ code: "custom", path: ["expected", "recovery"], message: "恢复用例必须声明 checkpoint 与副作用规则" });
  }
  if (capabilitySet.has("acl") && !item.expected.acl) {
    ctx.addIssue({ code: "custom", path: ["expected", "acl"], message: "权限用例必须声明跨用户/跨项目边界" });
  }
  const codeCapabilities = ["code_python", "code_r", "code_latex"] as const;
  if (codeCapabilities.some((capability) => capabilitySet.has(capability)) && !item.expected.code) {
    ctx.addIssue({ code: "custom", path: ["expected", "code"], message: "代码用例必须声明语言与静态验证边界" });
  }
  const metricKeys = new Set<string>();
  let metricCount = 0;
  for (const [index, evaluator] of item.evaluators.entries()) {
    metricCount += evaluator.metrics.length;
    for (const metric of evaluator.metrics) {
      const key = `${evaluator.type}:${metric}`;
      if (metricKeys.has(key)) {
        ctx.addIssue({ code: "custom", path: ["evaluators", index, "metrics"], message: `用例重复声明 metric：${key}` });
      }
      metricKeys.add(key);
    }
    if (evaluator.type === "judge" && (!evaluator.rubricVersion || evaluator.orderSwapped !== true)) {
      ctx.addIssue({ code: "custom", path: ["evaluators", index], message: "Judge 必须固定 rubric 并执行双顺序 pairwise" });
    }
  }
  if (metricCount > MAX_METRICS_PER_CASE) {
    ctx.addIssue({ code: "custom", path: ["evaluators"], message: `单个用例最多声明 ${MAX_METRICS_PER_CASE} 个 metric` });
  }
});

export type ResearchEvalManifest = z.infer<typeof researchEvalManifestSchema>;
export type ResearchEvalCase = z.infer<typeof researchEvalCaseSchema>;

const metricResultSchema = z.object({
  evaluatorType: z.enum(evaluatorTypes),
  metric: metricNameSchema,
  value: z.number().finite(),
  passed: z.boolean()
}).strict();

const judgeReceiptSchema = z.object({
  source: z.literal("server"),
  serverReceiptId: z.string().min(1).max(160),
  presentationOrder: z.enum(["A_B", "B_A"]),
  orderHash: sha256HexSchema,
  judgeModelFamily: versionString,
  systemModelFamily: versionString,
  rubricVersion: versionString
}).strict();

const judgeEvidenceSchema = z.object({
  candidateAHash: sha256HexSchema,
  candidateBHash: sha256HexSchema,
  receipts: z.tuple([judgeReceiptSchema, judgeReceiptSchema])
}).strict().superRefine((evidence, ctx) => {
  if (evidence.candidateAHash === evidence.candidateBHash) {
    ctx.addIssue({ code: "custom", path: ["candidateBHash"], message: "Judge A/B 候选不能使用相同 hash" });
  }
  const orders = evidence.receipts.map((receipt) => receipt.presentationOrder);
  if (new Set(orders).size !== 2 || !orders.includes("A_B") || !orders.includes("B_A")) {
    ctx.addIssue({ code: "custom", path: ["receipts"], message: "Judge 必须同时提供 A/B 与 B/A 服务器 receipt" });
  }
  if (new Set(evidence.receipts.map((receipt) => receipt.serverReceiptId)).size !== 2) {
    ctx.addIssue({ code: "custom", path: ["receipts"], message: "Judge 双顺序必须使用两个独立服务器 receipt" });
  }
});

const boundedTraceIdArray = z.array(z.string().min(1).max(160)).max(MAX_TRACE_IDS_PER_KIND);

export const researchEvalRunSchema = z.object({
  schemaVersion: z.literal(RESEARCH_EVAL_RUN_SCHEMA_VERSION),
  runId: z.string().max(160).regex(/^rerun-[a-z0-9][a-z0-9-]*$/),
  datasetVersion: versionString,
  versionBundle: versionBundleSchema,
  startedAt: z.iso.datetime(),
  completedAt: z.iso.datetime(),
  caseResults: z.array(z.object({
    caseId: z.string().max(120).regex(/^ra-[a-z0-9][a-z0-9-]*$/),
    caseVersion: z.string().max(32).regex(/^\d+\.\d+\.\d+$/),
    status: z.enum(["passed", "failed", "error"]),
    metrics: z.array(metricResultSchema).min(1).max(MAX_METRICS_PER_CASE),
    failureCodes: z.array(z.string().max(120).regex(/^[a-z0-9][a-z0-9_.-]*$/)).max(MAX_FAILURE_CODES_PER_CASE),
    judgeEvidence: judgeEvidenceSchema.optional(),
    trace: z.object({
      agentRunId: z.string().min(1).max(160),
      claimIds: boundedTraceIdArray,
      evidenceIds: boundedTraceIdArray,
      sourceSnapshotIds: boundedTraceIdArray,
      artifactRevisionIds: boundedTraceIdArray,
      modelCallIds: boundedTraceIdArray
    }).strict(),
    latencyMs: z.number().int().min(0),
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    cost: z.number().finite().min(0)
  }).strict()).min(1).max(MAX_EVAL_CASES),
  runtime: z.object({
    ingestionCharsPerSecond: z.number().min(0).optional(),
    queryP50Ms: z.number().min(0).optional(),
    queryP95Ms: z.number().min(0).optional(),
    peakMemoryMb: z.number().min(0).optional(),
    recoverySuccessRate: z.number().min(0).max(1).optional()
  }).strict()
}).strict().superRefine((run, ctx) => {
  if (Date.parse(run.completedAt) < Date.parse(run.startedAt)) {
    ctx.addIssue({ code: "custom", path: ["completedAt"], message: "completedAt 不能早于 startedAt" });
  }
});

export type ResearchEvalRun = z.infer<typeof researchEvalRunSchema>;

export interface ResearchEvalGateResult {
  passed: boolean;
  total: number;
  passedCases: number;
  failedCases: string[];
  errors: string[];
}

function canonicalResearchEvalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonical hash 不接受非有限数值");
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalResearchEvalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalResearchEvalJson(record[key])}`).join(",")}}`;
  }
  throw new TypeError(`canonical hash 不接受 ${typeof value}`);
}

export function canonicalResearchEvalHash(value: unknown): string {
  return createHash("sha256").update(canonicalResearchEvalJson(value), "utf8").digest("hex");
}

function compareCanonicalValues(left: unknown, right: unknown): number {
  const leftValue = canonicalResearchEvalJson(left);
  const rightValue = canonicalResearchEvalJson(right);
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}

export function createResearchEvalCaseEvaluatorContractHash(cases: ResearchEvalCase[]): string {
  return canonicalResearchEvalHash(cases.map((item) => ({
    caseId: item.id,
    caseVersion: item.caseVersion,
    evaluators: item.evaluators.map((evaluator) => ({
      evaluatorType: evaluator.type,
      metrics: [...evaluator.metrics].sort(),
      ...(evaluator.type === "judge"
        ? { rubricVersion: evaluator.rubricVersion, orderSwapped: evaluator.orderSwapped }
        : {})
    })).sort(compareCanonicalValues)
  })).sort(compareCanonicalValues));
}

function metricKey(evaluatorType: typeof evaluatorTypes[number], metric: string): string {
  return `${evaluatorType}:${metric}`;
}

type MetricPolicy = z.infer<typeof metricPolicyGroupSchema>;

function buildMetricPolicyMap(manifest: ResearchEvalManifest): Map<string, MetricPolicy> {
  const policies = new Map<string, MetricPolicy>();
  for (const policy of manifest.metricPolicies) {
    for (const metric of policy.metrics) policies.set(metricKey(policy.evaluatorType, metric), policy);
  }
  return policies;
}

function calculateMetricValuePassed(value: number, threshold: number, direction: z.infer<typeof metricDirectionSchema>): boolean {
  if (direction === "gte") return value >= threshold;
  if (direction === "lte") return value <= threshold;
  return value === threshold;
}

interface ResearchJudgeOrderHashInput {
  caseId: string;
  caseVersion: string;
  rubricVersion: string;
  judgeModelFamily: string;
  systemModelFamily: string;
  candidateAHash: string;
  candidateBHash: string;
  presentationOrder: "A_B" | "B_A";
}

export function createResearchJudgeOrderHash(input: ResearchJudgeOrderHashInput): string {
  return canonicalResearchEvalHash({
    schema: "research-eval-judge-order.v1",
    caseId: input.caseId,
    caseVersion: input.caseVersion,
    rubricVersion: input.rubricVersion,
    judgeModelFamily: input.judgeModelFamily,
    systemModelFamily: input.systemModelFamily,
    candidateAHash: input.candidateAHash,
    candidateBHash: input.candidateBHash,
    presentationOrder: input.presentationOrder
  });
}

function validateJudgeEvidence(
  manifest: ResearchEvalManifest,
  expectedCase: ResearchEvalCase,
  evidence: z.infer<typeof judgeEvidenceSchema>,
  addError: (code: string) => void
): void {
  const expectedRubricVersions = new Set(expectedCase.evaluators
    .filter((evaluator) => evaluator.type === "judge")
    .map((evaluator) => evaluator.rubricVersion));
  if (expectedRubricVersions.size !== 1 || !expectedRubricVersions.has(manifest.judgePolicy.rubricVersion)) {
    addError(`judge_rubric_manifest_mismatch:${expectedCase.id}`);
  }
  for (const receipt of evidence.receipts) {
    if (receipt.judgeModelFamily !== manifest.judgePolicy.judgeModelFamily) {
      addError(`judge_family_mismatch:${expectedCase.id}:${receipt.presentationOrder}`);
    }
    if (receipt.systemModelFamily !== manifest.judgePolicy.systemModelFamily) {
      addError(`system_family_mismatch:${expectedCase.id}:${receipt.presentationOrder}`);
    }
    if (receipt.rubricVersion !== manifest.judgePolicy.rubricVersion) {
      addError(`judge_rubric_receipt_mismatch:${expectedCase.id}:${receipt.presentationOrder}`);
    }
    const expectedOrderHash = createResearchJudgeOrderHash({
      caseId: expectedCase.id,
      caseVersion: expectedCase.caseVersion,
      rubricVersion: receipt.rubricVersion,
      judgeModelFamily: receipt.judgeModelFamily,
      systemModelFamily: receipt.systemModelFamily,
      candidateAHash: evidence.candidateAHash,
      candidateBHash: evidence.candidateBHash,
      presentationOrder: receipt.presentationOrder
    });
    if (receipt.orderHash !== expectedOrderHash) {
      addError(`judge_order_hash_mismatch:${expectedCase.id}:${receipt.presentationOrder}`);
    }
  }
}

function uniqueCount(values: string[]): number {
  return new Set(values).size;
}

export function evaluateResearchEvalGate(
  manifest: ResearchEvalManifest,
  cases: ResearchEvalCase[],
  runInput: unknown
): ResearchEvalGateResult {
  const dataset = validateResearchEvalDataset(manifest, cases);
  const frozenManifest = dataset.manifest;
  const frozenCases = dataset.cases;
  const run = researchEvalRunSchema.parse(runInput);
  const errors: string[] = [];
  if (run.datasetVersion !== frozenManifest.datasetVersion) errors.push("dataset_version_mismatch");
  if (canonicalResearchEvalHash(run.versionBundle) !== canonicalResearchEvalHash(frozenManifest.versionBundle)) {
    errors.push("version_bundle_mismatch");
  }
  const policyMap = buildMetricPolicyMap(frozenManifest);
  const expected = new Map(frozenCases.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const passedCaseIds = new Set<string>();
  const failedCaseIds = new Set<string>();
  for (const result of run.caseResults) {
    if (seen.has(result.caseId)) {
      errors.push(`duplicate_case:${result.caseId}`);
      continue;
    }
    seen.add(result.caseId);
    const expectedCase = expected.get(result.caseId);
    if (!expectedCase) {
      errors.push(`unknown_case:${result.caseId}`);
      continue;
    }
    const versionMatches = result.caseVersion === expectedCase.caseVersion;
    let caseInvalid = false;
    const addCaseError = (code: string): void => {
      errors.push(code);
      caseInvalid = true;
    };
    if (!versionMatches) addCaseError(`case_version_mismatch:${result.caseId}`);
    const expectedMetricKeys = new Set(expectedCase.evaluators.flatMap((evaluator) =>
      evaluator.metrics.map((metric) => metricKey(evaluator.type, metric))
    ));
    const seenMetricKeys = new Set<string>();
    let metricFailed = false;
    for (const metric of result.metrics) {
      const key = metricKey(metric.evaluatorType, metric.metric);
      if (seenMetricKeys.has(key)) {
        addCaseError(`duplicate_metric:${result.caseId}:${key}`);
        metricFailed = true;
        continue;
      }
      seenMetricKeys.add(key);
      if (!expectedMetricKeys.has(key)) {
        addCaseError(`undeclared_metric:${result.caseId}:${key}`);
        metricFailed = true;
        continue;
      }
      const policy = policyMap.get(key);
      if (!policy) {
        addCaseError(`missing_metric_policy:${result.caseId}:${key}`);
        metricFailed = true;
        continue;
      }
      const calculatedPassed = calculateMetricValuePassed(metric.value, policy.threshold, policy.direction);
      if (calculatedPassed !== metric.passed) {
        addCaseError(`metric_pass_mismatch:${result.caseId}:${key}`);
      }
      if (!calculatedPassed) metricFailed = true;
    }
    for (const key of expectedMetricKeys) {
      if (!seenMetricKeys.has(key)) {
        addCaseError(`missing_metric:${result.caseId}:${key}`);
        metricFailed = true;
      }
    }
    const judgeExpected = expectedCase.evaluators.some((evaluator) => evaluator.type === "judge");
    if (judgeExpected) {
      if (!result.judgeEvidence) {
        addCaseError(`missing_judge_evidence:${result.caseId}`);
      } else {
        validateJudgeEvidence(frozenManifest, expectedCase, result.judgeEvidence, addCaseError);
      }
    } else if (result.judgeEvidence) {
      addCaseError(`unexpected_judge_evidence:${result.caseId}`);
    }
    const expectedEvidence = expectedCase.expected.evidence;
    if (expectedEvidence) {
      if (uniqueCount(result.trace.claimIds) < expectedEvidence.minimumClaims) {
        addCaseError(`insufficient_claim_trace:${result.caseId}`);
      }
      if (uniqueCount(result.trace.evidenceIds) < expectedEvidence.minimumCitations) {
        addCaseError(`insufficient_evidence_trace:${result.caseId}`);
      }
      if (uniqueCount(result.trace.sourceSnapshotIds) < expectedEvidence.minimumCitations) {
        addCaseError(`insufficient_source_trace:${result.caseId}`);
      }
    }
    if (expectedCase.expected.artifact && uniqueCount(result.trace.artifactRevisionIds) < 1) {
      addCaseError(`missing_artifact_trace:${result.caseId}`);
    }
    const statusContradiction = result.status === "passed" && (metricFailed || caseInvalid || result.failureCodes.length > 0);
    if (statusContradiction) addCaseError(`invalid_pass_status:${result.caseId}`);
    if (result.status !== "passed" || metricFailed || caseInvalid || result.failureCodes.length > 0) {
      failedCaseIds.add(result.caseId);
    } else if (versionMatches) {
      passedCaseIds.add(result.caseId);
    }
  }
  for (const caseId of expected.keys()) {
    if (!seen.has(caseId)) errors.push(`missing_case:${caseId}`);
  }
  return {
    passed: errors.length === 0 && failedCaseIds.size === 0 && seen.size === frozenCases.length,
    total: frozenCases.length,
    passedCases: passedCaseIds.size,
    failedCases: [...failedCaseIds],
    errors
  };
}

const secretPattern = /(?:sk-[a-z0-9_-]{16,}|api[_-]?key\s*[:=]\s*["']?[^\s"']{12,}|bearer\s+[a-z0-9._-]{20,})/i;

export interface ResearchEvalValidationResult {
  manifest: ResearchEvalManifest;
  cases: ResearchEvalCase[];
  coveredCapabilities: string[];
  coveredScaleTiers: string[];
}

export function validateResearchEvalDataset(manifestInput: unknown, caseInputs: unknown[]): ResearchEvalValidationResult {
  const manifest = researchEvalManifestSchema.parse(manifestInput);
  if (caseInputs.length > MAX_EVAL_CASES) {
    throw new Error(`评测集不能超过 ${MAX_EVAL_CASES} 条，当前 ${caseInputs.length} 条`);
  }
  const cases = caseInputs.map((item, index) => {
    try {
      return researchEvalCaseSchema.parse(item);
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new Error(`case[${index}] 校验失败：${z.prettifyError(error)}`);
      }
      throw error;
    }
  });
  if (cases.length === 0) throw new Error("评测集不能为空");
  if (cases.length !== manifest.caseCount) {
    throw new Error(`manifest 声明 ${manifest.caseCount} 条，实际 ${cases.length} 条`);
  }
  if (manifest.maturity === "gold" && cases.length < manifest.targetGoldCases.min) {
    throw new Error(`gold 数据集至少需要 ${manifest.targetGoldCases.min} 条，当前 ${cases.length} 条`);
  }
  if (cases.length > manifest.targetGoldCases.max) {
    throw new Error(`数据集不能超过 ${manifest.targetGoldCases.max} 条，当前 ${cases.length} 条`);
  }
  const evaluatorContractHash = createResearchEvalCaseEvaluatorContractHash(cases);
  if (evaluatorContractHash !== manifest.caseEvaluatorContractHash) {
    throw new Error("每题 evaluator/metric 集合与冻结 manifest 指纹不一致");
  }
  const ids = new Set<string>();
  const policyMap = buildMetricPolicyMap(manifest);
  const declaredMetricKeys = new Set<string>();
  for (const item of cases) {
    if (ids.has(item.id)) throw new Error(`评测用例 id 重复：${item.id}`);
    ids.add(item.id);
    if (item.datasetVersion !== manifest.datasetVersion) {
      throw new Error(`${item.id} 的 datasetVersion 与 manifest 不一致`);
    }
    if (secretPattern.test(JSON.stringify(item))) throw new Error(`${item.id} 疑似包含密钥，禁止进入评测集`);
    if (item.input.corpus) {
      const expectedChars = manifest.scaleTargets[item.input.corpus.scaleTier];
      if (item.input.corpus.targetChars !== expectedChars) {
        throw new Error(`${item.id} 的 targetChars 必须等于 ${item.input.corpus.scaleTier} 档位 ${expectedChars}`);
      }
    }
    for (const evaluator of item.evaluators) {
      if (evaluator.type === "judge" && evaluator.rubricVersion !== manifest.judgePolicy.rubricVersion) {
        throw new Error(`${item.id} 的 Judge rubricVersion 与冻结 manifest 不一致`);
      }
      for (const metric of evaluator.metrics) {
        const key = metricKey(evaluator.type, metric);
        declaredMetricKeys.add(key);
        if (!policyMap.has(key)) throw new Error(`${item.id} 声明了冻结 manifest 未定义的 metric：${key}`);
      }
    }
  }
  for (const key of policyMap.keys()) {
    if (!declaredMetricKeys.has(key)) throw new Error(`冻结 manifest metric 未被任何用例使用：${key}`);
  }
  const capabilitySet = new Set(cases.flatMap((item) => item.capabilities));
  const coveredCapabilities = researchCapabilities.filter((item) => capabilitySet.has(item));
  const missingCapabilities = manifest.requiredCapabilities.filter((item) => !coveredCapabilities.includes(item));
  if (missingCapabilities.length) throw new Error(`缺少能力覆盖：${missingCapabilities.join(", ")}`);
  const scaleTierSet = new Set(cases.flatMap((item) => item.input.corpus?.scaleTier ?? []));
  const coveredScaleTiers = corpusScaleTiers.filter((item) => scaleTierSet.has(item));
  const missingScaleTiers = manifest.requiredScaleTiers.filter((item) => !coveredScaleTiers.includes(item));
  if (missingScaleTiers.length) throw new Error(`缺少语料规模覆盖：${missingScaleTiers.join(", ")}`);
  return { manifest, cases, coveredCapabilities, coveredScaleTiers };
}
