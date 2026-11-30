import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  canonicalResearchEvalHash,
  createResearchEvalCaseEvaluatorContractHash,
  createResearchJudgeOrderHash,
  evaluateResearchEvalGate,
  researchEvalCaseSchema,
  researchEvalRunSchema,
  validateResearchEvalDataset
} from "../src/lib/research-eval-contract.ts";
import { syntheticCorpusFixtures } from "../src/lib/synthetic-research-corpus.ts";

const base = new URL("../samples/eval/research-agent/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", base), "utf8")) as unknown;
const rawCases = readFileSync(new URL("cases.jsonl", base), "utf8")
  .split("\n").map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line) as unknown);
const validated = validateResearchEvalDataset(manifest, rawCases);
const metricPolicies = new Map(validated.manifest.metricPolicies.flatMap((policy) =>
  policy.metrics.map((metric) => [`${policy.evaluatorType}:${metric}`, policy] as const)
));

function judgeEvidence(caseId: string, caseVersion: string) {
  const candidateAHash = canonicalResearchEvalHash({ caseId, candidate: "A" });
  const candidateBHash = canonicalResearchEvalHash({ caseId, candidate: "B" });
  return {
    candidateAHash,
    candidateBHash,
    receipts: (["A_B", "B_A"] as const).map((presentationOrder) => ({
      source: "server" as const,
      serverReceiptId: `receipt-${caseId}-${presentationOrder.toLowerCase()}`,
      presentationOrder,
      orderHash: createResearchJudgeOrderHash({
        caseId,
        caseVersion,
        rubricVersion: validated.manifest.judgePolicy.rubricVersion,
        judgeModelFamily: validated.manifest.judgePolicy.judgeModelFamily,
        systemModelFamily: validated.manifest.judgePolicy.systemModelFamily,
        candidateAHash,
        candidateBHash,
        presentationOrder
      }),
      judgeModelFamily: validated.manifest.judgePolicy.judgeModelFamily,
      systemModelFamily: validated.manifest.judgePolicy.systemModelFamily,
      rubricVersion: validated.manifest.judgePolicy.rubricVersion
    }))
  };
}

function passingRun() {
  return {
    schemaVersion: "research-eval-run.v3",
    runId: "rerun-contract-test",
    datasetVersion: validated.manifest.datasetVersion,
    versionBundle: validated.manifest.versionBundle,
    startedAt: "2026-08-05T00:00:00.000Z",
    completedAt: "2026-08-05T00:01:00.000Z",
    caseResults: validated.cases.map((item) => ({
      caseId: item.id,
      caseVersion: item.caseVersion,
      status: "passed",
      metrics: item.evaluators.flatMap((evaluator) => evaluator.metrics.map((metric) => {
        const policy = metricPolicies.get(`${evaluator.type}:${metric}`)!;
        return {
          evaluatorType: evaluator.type,
          metric,
          value: policy.threshold,
          passed: true
        };
      })),
      failureCodes: [],
      ...(item.evaluators.some((evaluator) => evaluator.type === "judge")
        ? { judgeEvidence: judgeEvidence(item.id, item.caseVersion) }
        : {}),
      trace: {
        agentRunId: `run-${item.id}`,
        claimIds: Array.from({ length: item.expected.evidence?.minimumClaims ?? 0 }, (_, index) => `claim-${item.id}-${index}`),
        evidenceIds: Array.from({ length: item.expected.evidence?.minimumCitations ?? 0 }, (_, index) => `evidence-${item.id}-${index}`),
        sourceSnapshotIds: Array.from({ length: item.expected.evidence?.minimumCitations ?? 0 }, (_, index) => `snapshot-${item.id}-${index}`),
        artifactRevisionIds: item.expected.artifact ? [`artifact-${item.id}`] : [],
        modelCallIds: []
      },
      latencyMs: 1,
      inputTokens: 0,
      outputTokens: 0,
      cost: 0
    })),
    runtime: {}
  };
}

test("科研智能体种子评测集通过版本、覆盖与规模契约", () => {
  const result = validateResearchEvalDataset(manifest, rawCases);
  assert.equal(result.manifest.maturity, "seed");
  assert.equal(result.cases.length, 32);
  assert.deepEqual(result.coveredScaleTiers, ["100k", "1m", "10m"]);
  assert.equal(new Set(result.cases.map((item) => item.id)).size, result.cases.length);
  assert.equal(createResearchEvalCaseEvaluatorContractHash(result.cases), result.manifest.caseEvaluatorContractHash);
});

test("检索类用例缺少证据预期时拒绝", () => {
  const source = structuredClone(rawCases[0]) as Record<string, unknown>;
  source.capabilities = ["retrieve"];
  source.expected = { requiredBehaviors: ["返回来源"], forbiddenBehaviors: [] };
  assert.equal(researchEvalCaseSchema.safeParse(source).success, false);
});

test("Judge 未执行双顺序 pairwise 时拒绝", () => {
  const source = structuredClone(rawCases.find((item) => (item as { evaluators?: Array<{ type?: string }> }).evaluators?.some((entry) => entry.type === "judge"))) as Record<string, unknown>;
  const evaluators = source.evaluators as Array<Record<string, unknown>>;
  const judge = evaluators.find((entry) => entry.type === "judge")!;
  judge.orderSwapped = false;
  assert.equal(researchEvalCaseSchema.safeParse(source).success, false);
});

test("v1 case 自带阈值与旧 schema 版本都 fail closed", () => {
  const legacyCase = structuredClone(rawCases[0]) as Record<string, unknown>;
  const evaluators = legacyCase.evaluators as Array<Record<string, unknown>>;
  evaluators[0].thresholds = { constraint_retention: 1 };
  assert.equal(researchEvalCaseSchema.safeParse(legacyCase).success, false);

  const legacyManifest = structuredClone(manifest) as Record<string, unknown>;
  legacyManifest.schemaVersion = "research-eval.v1";
  (legacyManifest.versionBundle as Record<string, unknown>).schema = "research-eval.v1";
  assert.throws(() => validateResearchEvalDataset(legacyManifest, rawCases), /research-eval\.v2|Invalid input/i);

  const legacyRun = passingRun();
  legacyRun.schemaVersion = "research-eval-run.v2";
  assert.equal(researchEvalRunSchema.safeParse(legacyRun).success, false);
});

test("语料档位字符数与 manifest 不一致时拒绝", () => {
  const changed = structuredClone(rawCases) as Array<Record<string, unknown>>;
  const corpusCase = changed.find((item) => (item.input as { corpus?: unknown }).corpus)!;
  ((corpusCase.input as { corpus: { targetChars: number } }).corpus).targetChars += 1;
  assert.throws(() => validateResearchEvalDataset(manifest, changed), /targetChars/);
});

test("单个 case 偷删 metric 即使全局仍覆盖也会触发冻结指纹", () => {
  const changed = structuredClone(rawCases) as Array<Record<string, unknown>>;
  const evaluators = changed[0].evaluators as Array<{ metrics: string[] }>;
  assert.equal(evaluators[0].metrics.length, 2);
  evaluators[0].metrics.pop();
  assert.throws(() => validateResearchEvalDataset(manifest, changed), /冻结 manifest 指纹/);
});

test("评测数据疑似包含密钥时拒绝", () => {
  const changed = structuredClone(rawCases) as Array<Record<string, unknown>>;
  ((changed[0].input as { turns: Array<{ content: string }> }).turns[0]).content = `使用 ${["sk", "example_secret_value_1234567890"].join("-")}`;
  assert.throws(() => validateResearchEvalDataset(manifest, changed), /疑似包含密钥/);
});

test("语料用例引用的 fixture 都有确定性生成器", () => {
  const declared = new Set(syntheticCorpusFixtures.map((item) => item.id));
  const referenced = rawCases.flatMap((item) => {
    const corpus = (item as { input?: { corpus?: { fixtureId?: string } } }).input?.corpus;
    return corpus?.fixtureId ? [corpus.fixtureId] : [];
  });
  assert.ok(referenced.length >= 4);
  for (const fixtureId of referenced) assert.ok(declared.has(fixtureId), `缺少 fixture 生成器：${fixtureId}`);
});

test("完整通过的 run snapshot 才能通过科研评测门禁", () => {
  const run = passingRun();
  assert.equal(new Set(validated.manifest.metricPolicies.flatMap((policy) =>
    policy.metrics.map((metric) => `${policy.evaluatorType}:${metric}`)
  )).size, 81);
  assert.equal(run.caseResults.reduce((count, item) => count + item.metrics.length, 0), 123);
  const gate = evaluateResearchEvalGate(validated.manifest, validated.cases, run);
  assert.equal(gate.passed, true);
  assert.equal(gate.passedCases, 32);
  assert.deepEqual(gate.errors, []);
});

test("123 项声明只报告每题首项的 32 项旧式 run 必须失败", () => {
  const run = passingRun();
  for (const result of run.caseResults) result.metrics = result.metrics.slice(0, 1);
  assert.equal(run.caseResults.reduce((count, item) => count + item.metrics.length, 0), 32);
  const gate = evaluateResearchEvalGate(validated.manifest, validated.cases, run);
  assert.equal(gate.passed, false);
  assert.ok(gate.errors.some((error) => error.startsWith("missing_metric:")));
  assert.ok(gate.passedCases < 32);
});

test("缺题、重复题、版本漂移和指标失败都会阻断门禁", () => {
  const run = passingRun();
  run.versionBundle = { ...run.versionBundle, prompt: "changed-without-dataset-bump" };
  run.caseResults.pop();
  run.caseResults.push(structuredClone(run.caseResults[0]));
  run.caseResults[0].status = "failed";
  run.caseResults[0].metrics[0].passed = false;
  run.caseResults[0].failureCodes = ["evidence.unsupported_claim"];
  const gate = evaluateResearchEvalGate(validated.manifest, validated.cases, run);
  assert.equal(gate.passed, false);
  assert.ok(gate.errors.includes("version_bundle_mismatch"));
  assert.ok(gate.errors.some((error) => error.startsWith("duplicate_case:")));
  assert.ok(gate.errors.some((error) => error.startsWith("missing_case:")));
  assert.ok(gate.failedCases.includes(validated.cases[0].id));
});

test("伪造 passed、未声明指标和空证据追踪不能绕过门禁", () => {
  const run = passingRun();
  const evidenceIndex = validated.cases.findIndex((item) =>
    (item.expected.evidence?.minimumClaims ?? 0) > 0 || (item.expected.evidence?.minimumCitations ?? 0) > 0
  );
  assert.ok(evidenceIndex >= 0);
  run.caseResults[evidenceIndex].metrics[0] = {
    evaluatorType: "rule",
    metric: "fabricated",
    value: 0,
    passed: true
  };
  run.caseResults[evidenceIndex].trace.claimIds = [];
  run.caseResults[evidenceIndex].trace.evidenceIds = [];
  run.caseResults[evidenceIndex].trace.sourceSnapshotIds = [];
  const gate = evaluateResearchEvalGate(validated.manifest, validated.cases, run);
  assert.equal(gate.passed, false);
  assert.ok(gate.errors.some((error) => error.startsWith("undeclared_metric:")));
  assert.ok(gate.errors.some((error) => error.startsWith("insufficient_")));
  assert.ok(gate.failedCases.includes(validated.cases[evidenceIndex].id));
});

test("run 不能自报阈值、方向或单位", () => {
  const run = passingRun();
  Object.assign(run.caseResults[0].metrics[0], { threshold: 0, direction: "gte", unit: "score" });
  assert.throws(
    () => evaluateResearchEvalGate(validated.manifest, validated.cases, run),
    /Unrecognized keys|无法识别的键/i
  );
});

test("重复 metric 与伪造 passed 都会阻断门禁", () => {
  const duplicateRun = passingRun();
  duplicateRun.caseResults[0].metrics.push(structuredClone(duplicateRun.caseResults[0].metrics[0]));
  const duplicateGate = evaluateResearchEvalGate(validated.manifest, validated.cases, duplicateRun);
  assert.equal(duplicateGate.passed, false);
  assert.ok(duplicateGate.errors.some((error) => error.startsWith("duplicate_metric:")));

  const forgedRun = passingRun();
  forgedRun.caseResults[0].metrics[0].value = 0;
  forgedRun.caseResults[0].metrics[0].passed = true;
  const forgedGate = evaluateResearchEvalGate(validated.manifest, validated.cases, forgedRun);
  assert.equal(forgedGate.passed, false);
  assert.ok(forgedGate.errors.some((error) => error.startsWith("metric_pass_mismatch:")));
});

test("Judge case 缺少双顺序服务器 receipt、hash 或注册表家族时失败", () => {
  const judgeIndex = validated.cases.findIndex((item) => item.evaluators.some((evaluator) => evaluator.type === "judge"));
  assert.ok(judgeIndex >= 0);

  const missingRun = passingRun();
  delete (missingRun.caseResults[judgeIndex] as { judgeEvidence?: unknown }).judgeEvidence;
  const missingGate = evaluateResearchEvalGate(validated.manifest, validated.cases, missingRun);
  assert.ok(missingGate.errors.includes(`missing_judge_evidence:${validated.cases[judgeIndex].id}`));

  const forgedRun = passingRun();
  const evidence = forgedRun.caseResults[judgeIndex].judgeEvidence!;
  evidence.receipts[0].orderHash = "0".repeat(64);
  evidence.receipts[1].judgeModelFamily = "unregistered-judge-family";
  const forgedGate = evaluateResearchEvalGate(validated.manifest, validated.cases, forgedRun);
  assert.ok(forgedGate.errors.some((error) => error.startsWith("judge_order_hash_mismatch:")));
  assert.ok(forgedGate.errors.some((error) => error.startsWith("judge_family_mismatch:")));
});

test("canonical hash 不受对象键顺序影响", () => {
  const reordered = Object.fromEntries(Object.entries(validated.manifest.versionBundle).reverse());
  assert.equal(canonicalResearchEvalHash(reordered), canonicalResearchEvalHash(validated.manifest.versionBundle));
  const run = passingRun();
  run.versionBundle = reordered as typeof run.versionBundle;
  assert.equal(evaluateResearchEvalGate(validated.manifest, validated.cases, run).passed, true);
});

test("case、run、metric、trace 与 failureCodes 都有硬上限", () => {
  const tooManyCases = structuredClone(manifest) as Record<string, unknown>;
  tooManyCases.caseCount = 257;
  assert.throws(() => validateResearchEvalDataset(tooManyCases, rawCases), /256|caseCount|Too big/i);

  const tooManyRunCases = passingRun();
  tooManyRunCases.caseResults = Array.from({ length: 257 }, () => structuredClone(tooManyRunCases.caseResults[0]));
  assert.equal(researchEvalRunSchema.safeParse(tooManyRunCases).success, false);

  const tooManyMetrics = passingRun();
  tooManyMetrics.caseResults[0].metrics = Array.from({ length: 129 }, () => structuredClone(tooManyMetrics.caseResults[0].metrics[0]));
  assert.equal(researchEvalRunSchema.safeParse(tooManyMetrics).success, false);

  const tooManyTraceIds = passingRun();
  tooManyTraceIds.caseResults[0].trace.claimIds = Array.from({ length: 257 }, (_, index) => `claim-${index}`);
  assert.equal(researchEvalRunSchema.safeParse(tooManyTraceIds).success, false);

  const tooManyFailureCodes = passingRun();
  tooManyFailureCodes.caseResults[0].failureCodes = Array.from({ length: 65 }, (_, index) => `failure.${index}`);
  assert.equal(researchEvalRunSchema.safeParse(tooManyFailureCodes).success, false);
});

test("运行结束时间早于开始时间时拒绝", () => {
  const run = passingRun();
  run.completedAt = "2026-08-04T23:59:59.000Z";
  assert.throws(
    () => evaluateResearchEvalGate(validated.manifest, validated.cases, run),
    /completedAt 不能早于 startedAt/
  );
});
