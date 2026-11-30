import { expect, test, type Page, type Route } from "@playwright/test";
import {
  evalDatasetKind,
  hasCompleteEvalProductLineage,
  maturityLabel,
  normalizeEvalCases,
  normalizeEvalDatasetOptions,
  normalizeEvalLedger,
  normalizeEvalRunProgress
} from "../src/components/research/research-eval-view";

const RUN_ID = "77777777-7777-4777-8777-777777777777";
const BATCH_LINEAGE_HASH = "6".repeat(64);
const BATCH_RUN_IDS = Array.from({ length: 120 }, (_, index) =>
  `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`);
type EvalMode = "canary" | "seed" | "judge_canary" | "product_trace_batch";

test("product trace batch 视图合同固定 2–120 边界且不降级为 canary 或独立 S1", () => {
  const options = normalizeEvalDatasetOptions({
    datasetOptions: [{
      kind: "product_trace_batch",
      label: "NEVER_RENDER_BATCH_SERVER_LABEL",
      maturity: "gold",
      datasetVersion: "research-agent-product-scope-batch.v1.0123456789abcdef",
      caseCount: 120,
      caseCountRange: { min: 1, max: 999, internalId: "NEVER_RENDER_RANGE_INTERNAL_ID" },
      externalProcessing: false,
      available: true,
      rawGoal: "NEVER_RENDER_BATCH_GOAL",
      rawAnswer: "NEVER_RENDER_BATCH_ANSWER",
      productRunPublicIds: ["NEVER_RENDER_PRODUCT_RUN_ID"]
    }]
  });

  expect(evalDatasetKind({ datasetKind: "product_trace_batch" })).toBe("product_trace_batch");
  expect(maturityLabel("seed", "product_trace_batch")).toBe("SEED · 真实产品范围保持批量回放 · 非金标");
  expect(options).toEqual([{
    kind: "product_trace_batch",
    maturity: "seed",
    label: "真实产品范围保持批量回放",
    datasetVersion: "research-agent-product-scope-batch.v1.0123456789abcdef",
    caseCount: 120,
    caseCountRange: { min: 2, max: 120 },
    externalProcessing: false,
    enabled: true,
    disclaimer: "真实产品批量回放只执行既有 S1 规则；不代表原 32 题、专家金标或真实 Judge。"
  }]);
  expect(JSON.stringify(options)).not.toContain("NEVER_RENDER");
  expect(normalizeEvalDatasetOptions({
    datasetOptions: [{ kind: "product_trace_batch", caseCount: 2, externalProcessing: true, available: true }]
  })[0]).toMatchObject({ kind: "product_trace_batch", externalProcessing: false, enabled: false });
});

test("product trace batch 复用逐案与账本 mapper，并且完整产品血缘必须覆盖全案", () => {
  const firstLineageHash = "a".repeat(64);
  const secondLineageHash = "b".repeat(64);
  const report = {
    run: { datasetKind: "product_trace_batch" },
    summary: {
      datasetKind: "product_trace_batch",
      usage: { candidateCalls: 2, judgeCalls: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 },
      trace: { verifiedCases: 2, totalCases: 2 },
      rawAnswer: "NEVER_RENDER_SUMMARY_ANSWER"
    },
    cases: [
      {
        publicId: "11111111-1111-4111-8111-111111111111",
        caseKey: "product-trace-0001",
        ordinal: 0,
        status: "passed",
        latencyMs: 8,
        trace: {
          verified: true,
          scope: "product_lineage",
          bindingVersion: 3,
          productLineage: {
            contractVersion: "research-eval-product-lineage.v1",
            manifestHash: firstLineageHash,
            sourceCount: 9137,
            claimCount: 9139,
            evidenceCount: 9143,
            artifactCount: 9151,
            rawClaim: "NEVER_RENDER_FIRST_RAW_CLAIM"
          }
        },
        metrics: [
          { evaluatorType: "rule", name: "constraint_retention", value: "1.000000", threshold: "1.000000", direction: "gte", passed: true },
          { evaluatorType: "rule", name: "topic_continuity", value: "1.000000", threshold: "1.000000", direction: "gte", passed: true }
        ],
        rawAnswer: "NEVER_RENDER_FIRST_RAW_ANSWER"
      },
      {
        publicId: "22222222-2222-4222-8222-222222222222",
        caseKey: "product-trace-0002",
        ordinal: 1,
        status: "running",
        latencyMs: 0,
        trace: {
          verified: true,
          scope: "agent_binding",
          bindingVersion: 4,
          productLineage: {
            contractVersion: "research-eval-product-lineage.v1",
            manifestHash: secondLineageHash,
            sourceCount: 9161,
            claimCount: 9173,
            evidenceCount: 9181,
            artifactCount: 9187,
            sourceUrl: "NEVER_RENDER_SECOND_SOURCE_URL"
          }
        },
        metrics: [],
        providerError: "NEVER_RENDER_PROVIDER_ERROR"
      }
    ]
  };
  const cases = normalizeEvalCases(report);
  const ledger = normalizeEvalLedger({
    budget: { maxCandidateCalls: 2, maxJudgeCalls: 2, maxInputTokens: 2, maxOutputTokens: 2, maxCostMicros: 2, maxWallTimeMs: 120_000 }
  }, report, cases);

  expect(cases).toHaveLength(2);
  expect(cases.map((item) => item.status)).toEqual(["passed", "running"]);
  expect(ledger.candidateCalls).toBe(2);
  expect(ledger.traceVerifiedCases).toBe(2);
  expect(cases.every((item) => item.productLineage === null && item.traceBindingVersion === null)).toBe(true);
  expect(hasCompleteEvalProductLineage(cases, 2)).toBe(false);
  cases[1]!.traceScope = "product_lineage";
  expect(hasCompleteEvalProductLineage(cases, 2)).toBe(true);
  expect(hasCompleteEvalProductLineage(cases, 3)).toBe(false);
  const safeView = JSON.stringify({ cases, ledger });
  expect(safeView).not.toContain("NEVER_RENDER");
  expect(safeView).not.toContain(firstLineageHash);
  expect(safeView).not.toContain(secondLineageHash);
  expect(safeView).not.toContain("9137");
  expect(safeView).not.toContain("9187");
});

test("seed 仍可选显示服务端允许的产品血缘摘要", () => {
  const manifestHash = "9".repeat(64);
  const [seedCase] = normalizeEvalCases({
    run: { datasetKind: "seed" },
    cases: [{
      publicId: "33333333-3333-4333-8333-333333333333",
      caseKey: "ra-product-scope-retention-s1",
      ordinal: 0,
      status: "passed",
      trace: {
        verified: true,
        scope: "product_lineage",
        bindingVersion: 5,
        productLineage: {
          contractVersion: "research-eval-product-lineage.v1",
          manifestHash,
          sourceCount: 2,
          claimCount: 3,
          evidenceCount: 4,
          artifactCount: 5,
          rawClaim: "NEVER_RENDER_SEED_RAW_CLAIM"
        }
      },
      metrics: []
    }]
  });

  expect(seedCase?.traceBindingVersion).toBe(5);
  expect(seedCase?.productLineage).toEqual({
    contractVersion: "research-eval-product-lineage.v1",
    manifestHash,
    sourceCount: 2,
    claimCount: 3,
    evidenceCount: 4,
    artifactCount: 5
  });
  expect(JSON.stringify(seedCase)).not.toContain("NEVER_RENDER");
});

test("run progress 只接受自洽安全计数并忽略 mixed progress 的额外字段", () => {
  const progress = normalizeEvalRunProgress({
    caseCount: 6,
    progress: {
      total: 6,
      pending: 1,
      running: 1,
      passed: 2,
      failed: 1,
      error: 1,
      cancelled: 0,
      stale: 0,
      terminal: 4,
      percent: 999,
      rawGoal: "NEVER_RENDER_PROGRESS_GOAL",
      answer: "NEVER_RENDER_PROGRESS_ANSWER",
      productRunPublicIds: ["NEVER_RENDER_PROGRESS_PRODUCT_ID"]
    }
  });

  expect(progress).toEqual({
    total: 6,
    pending: 1,
    running: 1,
    passed: 2,
    failed: 1,
    error: 1,
    cancelled: 0,
    stale: 0,
    terminal: 4,
    percent: 67,
    complete: false
  });
  expect(JSON.stringify(progress)).not.toContain("NEVER_RENDER");
  expect(normalizeEvalRunProgress({
    caseCount: 6,
    progress: { total: 6, pending: 1, running: 1, passed: 2, failed: 1, error: 0, cancelled: 0, stale: 0 }
  })).toBeNull();
});

function procedureInput(route: Route, index: number): Record<string, unknown> {
  try {
    const request = route.request();
    const raw = request.method() === "GET" ? new URL(request.url()).searchParams.get("input") : request.postData();
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    let value: unknown = parsed[String(index)] ?? parsed;
    for (let depth = 0; depth < 3; depth += 1) {
      if (!value || typeof value !== "object" || !("json" in value)) break;
      value = (value as { json?: unknown }).json;
    }
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

function run(status: "queued" | "completed" | "failed", version: number, mode: EvalMode = "canary") {
  const judgeCanary = mode === "judge_canary";
  const productBatch = mode === "product_trace_batch";
  const batchProgress = status === "queued"
    ? { total: 120, pending: 115, running: 1, passed: 2, failed: 1, error: 1, cancelled: 0, stale: 0, terminal: 4,
        rawGoal: "NEVER_RENDER_PROGRESS_GOAL", lineageHash: BATCH_LINEAGE_HASH }
    : { total: 120, pending: 0, running: 0, passed: 118, failed: 1, error: 1, cancelled: 0, stale: 0, terminal: 120,
        rawGoal: "NEVER_RENDER_PROGRESS_GOAL", lineageHash: BATCH_LINEAGE_HASH };
  return {
    publicId: RUN_ID, projectId: 10, status, phase: status === "queued" ? "prepare" : "report", version,
    datasetKind: mode,
    datasetVersion: mode === "canary"
      ? "research-eval-infrastructure-canary.v1"
      : judgeCanary
        ? "research-eval-judge-ledger-canary.v1"
        : productBatch ? "research-agent-product-scope-batch.v1.fixture" : "research-agent-seed-s1.v0.2.0",
    maturity: mode === "seed" || productBatch ? "seed" : "canary", externalProcessing: false,
    caseCount: productBatch ? 120 : mode === "canary" ? 4 : 1,
    progress: productBatch ? batchProgress : undefined,
    usedCandidateCalls: productBatch ? 120 : mode === "seed" || judgeCanary ? 1 : 0,
    usedJudgeCalls: judgeCanary ? 2 : 0,
    usedInputTokens: 0, usedOutputTokens: 0,
    usedCostMicros: 0, activeWallTimeMs: status === "completed" ? 18 : 0,
    budget: mode === "seed" || judgeCanary || productBatch ? {
      maxCandidateCalls: productBatch ? 120 : 1, maxJudgeCalls: judgeCanary ? 2 : 0, maxInputTokens: productBatch ? 0 : 8_192, maxOutputTokens: productBatch ? 0 : 2_048,
      maxCostMicros: 1_000_000, maxWallTimeMs: 120_000
    } : undefined,
    failureCategory: status === "failed" ? "fixture_invalid" : null,
    startedAt: status === "queued" ? null : "2026-08-12T00:00:00.000Z",
    completedAt: status === "queued" ? null : "2026-08-12T00:00:00.018Z",
    createdAt: "2026-08-12T00:00:00.000Z", updatedAt: "2026-08-12T00:00:00.018Z"
  };
}

async function installApi(
  page: Page,
  role: "owner" | "viewer",
  mode: EvalMode = "canary",
  hasEligibleSeedRun = true,
  seedPasses = true,
  fullProductLineage = false
) {
  let current: ReturnType<typeof run> | null = null;
  let listReads = 0;
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900301", name: "评测测试用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "eval-ui-token");
  });
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const procedures = decodeURIComponent(url.pathname.split("/trpc/")[1] ?? "").split(",");
    const results: Array<{ result: { data: unknown } }> = [];
    for (let index = 0; index < procedures.length; index += 1) {
      const procedure = procedures[index]!;
      const input = procedureInput(route, index);
      let data: unknown = null;
      if (procedure === "auth.oauthMe") data = { user: null };
      else if (procedure === "localAuth.currentUser") data = { id: 900301, name: "评测测试用户", role: "user" };
      else if (procedure === "researchProjects.byId") data = { id: 10, title: "评测账本项目", description: "确定性基础设施验收", status: "active", role, version: 1 };
      else if (procedure === "researchSources.list" || procedure === "researchCorpora.list" || procedure === "researchManuscripts.list"
        || procedure === "researchCodeArtifacts.list" || procedure === "researchImages.list") data = { items: [] };
      else if (procedure === "researchEvals.processing") data = {
        enabled: true,
        datasetVersion: "research-eval-infrastructure-canary.v1",
        maturity: "canary", externalProcessing: false, caseCount: 4,
        manifestHash: "a".repeat(64), fixtureBundleHash: "b".repeat(64), canonicalDocumentHash: "c".repeat(64),
        disclaimer: "仅验证评测运行账本、权限、幂等、租约与服务端聚合，不评价模型或科研答案质量。",
        sourceCommit: "d".repeat(40), migrationHead: "0031_flowery_tag", runtimeImageDigest: `sha256:${"e".repeat(64)}`,
        datasetOptions: mode === "seed" ? [
          { kind: "canary", label: "基础设施金丝雀", datasetVersion: "research-eval-infrastructure-canary.v1", maturity: "canary", caseCount: 4, externalProcessing: false, enabled: true },
          {
            kind: "seed", label: "范围约束保持·产品运行回放（独立 S1）",
            datasetVersion: "research-agent-seed-s1.v0.2.0", maturity: "seed", caseCount: 1,
            externalProcessing: false, requiresAgentRun: true, available: true,
            disclaimer: "仅评估已完成真实科研 Agent 运行对范围约束的保持；不新增模型外发、不代表专家金标，也不核销原多轮澄清题。",
            rawGoal: "NEVER_RENDER_PROCESSING_GOAL"
          }
        ] : mode === "product_trace_batch" ? [
          { kind: "canary", label: "基础设施金丝雀", datasetVersion: "research-eval-infrastructure-canary.v1", maturity: "canary", caseCount: 4, externalProcessing: false, enabled: true },
          {
            kind: "product_trace_batch", label: "NEVER_RENDER_BATCH_SERVER_LABEL", datasetVersion: null,
            maturity: "gold", caseCount: null, caseCountRange: { min: 1, max: 999 }, externalProcessing: false,
            requiresAgentRuns: true, available: true,
            disclaimer: "NEVER_RENDER_BATCH_SERVER_DISCLAIMER", rawGoal: "NEVER_RENDER_BATCH_OPTION_GOAL"
          }
        ] : mode === "judge_canary" ? [
          { kind: "canary", label: "基础设施金丝雀", datasetVersion: "research-eval-infrastructure-canary.v1", maturity: "canary", caseCount: 4, externalProcessing: false, enabled: true },
          {
            kind: "judge_canary", label: "服务端不可信覆盖文案", datasetVersion: "research-eval-judge-ledger-canary.v1",
            maturity: "canary", caseCount: 1, externalProcessing: false, enabled: true,
            disclaimer: "NEVER_RENDER_SERVER_DISCLAIMER", internalId: "NEVER_RENDER_DATASET_INTERNAL_ID"
          }
        ] : [{ kind: "canary", label: "基础设施金丝雀", datasetVersion: "research-eval-infrastructure-canary.v1", maturity: "canary", caseCount: 4, externalProcessing: false, enabled: true }]
      };
      else if (procedure === "researchEvals.eligibleSeedRuns") data = {
        items: hasEligibleSeedRun ? [{
          publicId: "99999999-9999-4999-8999-999999999999", status: "completed",
          createdAt: "2026-08-12T00:00:00.000Z",
          rawGoal: "NEVER_RENDER_ELIGIBLE_GOAL", rawAnswer: "NEVER_RENDER_ELIGIBLE_ANSWER"
        }] : []
      };
      else if (procedure === "researchEvals.eligibleProductBatchRuns") data = {
        items: BATCH_RUN_IDS.map((publicId, index) => ({
          publicId,
          status: index % 2 === 0 ? "completed" : "partial",
          createdAt: `2026-08-12T00:${String(index % 60).padStart(2, "0")}:00.000Z`,
          productLineageReady: true,
          rawGoal: "NEVER_RENDER_ELIGIBLE_BATCH_GOAL",
          rawAnswer: "NEVER_RENDER_ELIGIBLE_BATCH_ANSWER",
          lineageHash: BATCH_LINEAGE_HASH
        }))
      };
      else if (procedure === "researchEvals.list") {
        if (current?.status === "queued" && listReads++ > 0) current = run(mode === "seed" && !seedPasses ? "failed" : "completed", 3, mode);
        data = { items: current ? [current] : [] };
      } else if (procedure === "researchEvals.create") {
        expect(input.projectId).toBe(10);
        expect(input.requestKey).toMatch(/^eval-create-/);
        if (mode === "seed") {
          expect(input.datasetKind).toBe("seed");
          expect(input.agentRunPublicId).toBe("99999999-9999-4999-8999-999999999999");
        } else if (mode === "judge_canary") {
          expect(input.datasetKind).toBe("judge_canary");
          expect(input).not.toHaveProperty("agentRunPublicId");
        } else if (mode === "product_trace_batch") {
          expect(input.datasetKind).toBe("product_trace_batch");
          expect(input.agentRunPublicIds).toEqual(BATCH_RUN_IDS);
          expect(input).not.toHaveProperty("agentRunPublicId");
        }
        expect(input).not.toHaveProperty("status");
        expect(input).not.toHaveProperty("passed");
        expect(input).not.toHaveProperty("metric");
        expect(input).not.toHaveProperty("model");
        current = run("queued", 1, mode);
        data = { run: current, replayed: false };
      } else if (procedure === "researchEvals.report") {
        data = mode === "canary" ? {
          run: current,
          reportHash: "f".repeat(64),
          cases: ["dataset-manifest-integrity", "case-fixture-integrity", "project-authority-current", "run-ledger-integrity"].map((caseKey, ordinal) => ({
            publicId: `${ordinal + 1}1111111-1111-4111-8111-111111111111`, caseKey, ordinal, status: "passed",
            failureCode: null, latencyMs: 4, trace: { verified: true, scope: "infrastructure", bindingVersion: null },
            metric: { evaluatorType: "rule", name: `${caseKey}-metric`, value: "1.000000", threshold: "1.000000", direction: "gte", passed: true }
          }))
        } : mode === "judge_canary" ? {
          run: current,
          reportHash: "f".repeat(64),
          summary: {
            ledgerEntries: {
              candidate: 1,
              judgeReceipts: 2,
              receiptIds: ["NEVER_RENDER_RECEIPT_ID"],
              orderHashes: ["NEVER_RENDER_ORDER_HASH"]
            },
            judgePair: {
              status: "agreed",
              outcome: "candidate_a",
              internalId: "NEVER_RENDER_PAIR_INTERNAL_ID",
              inputHash: "NEVER_RENDER_INPUT_HASH",
              outputHash: "NEVER_RENDER_OUTPUT_HASH",
              orders: ["NEVER_RENDER_AB_ORDER", "NEVER_RENDER_BA_ORDER"]
            },
            externalModelCalls: 0,
            realJudgeCalls: 0,
            prompt: "NEVER_RENDER_JUDGE_PROMPT",
            reasoning: "NEVER_RENDER_JUDGE_REASONING",
            candidateBody: "NEVER_RENDER_CANDIDATE_BODY"
          },
          cases: [{
            publicId: "22222222-2222-4222-8222-222222222222",
            caseKey: "synthetic-judge-ledger-pair", ordinal: 0, status: "passed", failureCode: null, latencyMs: 7,
            trace: { verified: true, scope: "ledger", bindingVersion: null },
            metrics: [{ evaluatorType: "rule", name: "judge_pair_consistency", value: "1.000000", threshold: "1.000000", direction: "gte", passed: true }],
            rawPrompt: "NEVER_RENDER_CASE_PROMPT", reasoning: "NEVER_RENDER_CASE_REASONING", internalId: "NEVER_RENDER_CASE_INTERNAL_ID"
          }]
        } : mode === "product_trace_batch" ? {
          run: current,
          reportHash: "f".repeat(64),
          summary: {
            datasetKind: "product_trace_batch",
            caseCount: 120,
            terminalCases: 120,
            passedCases: 118,
            failedCases: 2,
            traceVerifiedCases: 120,
            usage: { candidateCalls: 120, judgeCalls: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 },
            externalProcessing: false,
            externalModelCalls: 0,
            realJudgeCalls: 0,
            goldEligible: false,
            original32Coverage: 0,
            rawGoal: "NEVER_RENDER_BATCH_SUMMARY_GOAL",
            lineageHash: BATCH_LINEAGE_HASH,
            lineageCount: 99991
          },
          cases: BATCH_RUN_IDS.map((publicId, ordinal) => ({
            publicId,
            caseKey: `product-trace-${String(ordinal + 1).padStart(4, "0")}`,
            ordinal,
            status: ordinal === 118 ? "failed" : ordinal === 119 ? "error" : "passed",
            failureCode: ordinal >= 118 ? "seed_rule_metric_failed" : null,
            latencyMs: ordinal + 1,
            trace: {
              verified: true,
              scope: "product_lineage",
              bindingVersion: ordinal + 1,
              productLineage: {
                contractVersion: "research-eval-product-lineage.v1",
                manifestHash: BATCH_LINEAGE_HASH,
                sourceCount: 90001,
                claimCount: 90002,
                evidenceCount: 90003,
                artifactCount: 90004
              },
              lineageHash: BATCH_LINEAGE_HASH
            },
            metrics: [
              { evaluatorType: "rule", name: "constraint_retention", value: ordinal >= 118 ? "0.000000" : "1.000000", threshold: "1.000000", direction: "gte", passed: ordinal < 118 },
              { evaluatorType: "rule", name: "topic_continuity", value: "1.000000", threshold: "1.000000", direction: "gte", passed: true }
            ],
            rawGoal: "NEVER_RENDER_BATCH_CASE_GOAL",
            rawAnswer: "NEVER_RENDER_BATCH_CASE_ANSWER"
          }))
        } : {
          run: current,
          reportHash: "f".repeat(64),
          summary: {
            usage: { candidateCalls: 1, judgeCalls: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 },
            budget: { maxCandidateCalls: 1, maxJudgeCalls: 0, maxInputTokens: 8_192, maxOutputTokens: 2_048, maxCostMicros: 1_000_000, maxWallTimeMs: 120_000 },
            trace: { verifiedCases: 1, totalCases: 1 }
          },
          cases: [
            {
              publicId: "11111111-1111-4111-8111-111111111111", caseKey: "ra-product-scope-retention-s1", ordinal: 0,
              status: seedPasses ? "passed" : "failed", failureCode: seedPasses ? null : "seed_rule_metric_failed", latencyMs: 12,
              metrics: [
                { evaluatorType: "rule", name: "constraint_retention", value: seedPasses ? "1.000000" : "0.000000", threshold: "1.000000", direction: "gte", passed: seedPasses },
                { evaluatorType: "rule", name: "constraint_retention", value: seedPasses ? "1.000000" : "0.000000", threshold: "1.000000", direction: "gte", passed: seedPasses },
                { evaluatorType: "rule", name: "topic_continuity", value: "1.000000", threshold: "1.000000", direction: "gte", passed: true }
              ],
              trace: {
                verified: true,
                scope: fullProductLineage ? "product_lineage" : "agent_binding",
                bindingVersion: 3,
                ...(fullProductLineage ? {
                  productLineage: {
                    contractVersion: "research-eval-product-lineage.v1",
                    manifestHash: "9".repeat(64),
                    sourceCount: 2,
                    claimCount: 3,
                    evidenceCount: 4,
                    artifactCount: 5,
                    rawClaim: "NEVER_RENDER_LINEAGE_CLAIM",
                    sourceUrl: "NEVER_RENDER_LINEAGE_URL",
                    internalIds: ["NEVER_RENDER_LINEAGE_INTERNAL_ID"]
                  }
                } : {})
              },
              rawPrompt: "NEVER_RENDER_RAW_PROMPT", rawResponse: "NEVER_RENDER_RAW_RESPONSE",
              providerError: "NEVER_RENDER_PROVIDER_ERROR", providerAlias: "NEVER_RENDER_PROVIDER_ALIAS",
              promptVersion: "NEVER_RENDER_PROMPT_VERSION"
            }
          ]
        };
      }
      results.push({ result: { data } });
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(results) });
  });
}

test("基础设施 canary 明示边界、零外发并展示服务端四项报告", async ({ page }) => {
  await installApi(page, "owner");
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "科研评测运行与报告" });
  await expect(panel).toContainText("不评价模型或科研答案质量");
  await expect(panel).toContainText("不得用本报告核销模型质量");
  await expect(panel).toContainText("4 / 零外发");
  await panel.getByRole("button", { name: "运行基础设施评测" }).click();
  await expect(panel.getByRole("status")).toContainText("新的不可变基础设施评测运行");
  await expect(panel.getByText("已通过", { exact: true }).first()).toBeVisible({ timeout: 8_000 });
  const report = panel.getByRole("region", { name: "科研评测服务端报告" });
  await expect(report.getByText("服务端验证通过")).toHaveCount(4);
  await expect(report).toContainText("run-ledger-integrity");
  await expect(panel).toContainText("模型调用");
  await expect(panel).toContainText("Token / 费用");
});

test("reviewer/viewer 可读报告但不能创建运行", async ({ page }) => {
  await installApi(page, "viewer");
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "科研评测运行与报告" });
  await expect(panel.getByRole("button", { name: "只读角色" })).toBeDisabled();
  await expect(panel).toContainText("不评价模型或科研答案质量");
});

test("合成账本 canary 只展示零外发双顺序 Judge 安全摘要", async ({ page }) => {
  await installApi(page, "owner", "judge_canary");
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "科研评测运行与报告" });
  await panel.getByLabel("评测数据集").selectOption("judge_canary");

  await expect(panel).toContainText("CANARY · 合成账本 canary");
  await expect(panel.getByRole("note")).toContainText("外部模型 0");
  await expect(panel.getByRole("note")).toContainText("真实 Judge 0");
  await expect(panel.getByRole("note")).toContainText("Token / 费用 0");
  await expect(panel.getByRole("note")).toContainText("不核销金标或质量");
  await panel.getByRole("button", { name: "运行合成账本 canary" }).click();
  await expect(panel.getByRole("status")).toContainText("不可变合成账本 canary 运行");
  await expect(panel.getByText("已通过", { exact: true }).first()).toBeVisible({ timeout: 8_000 });

  const report = panel.getByRole("region", { name: "科研评测服务端报告" });
  const summary = report.getByLabel("评测安全账本摘要");
  await expect(report).toContainText("合成账本 canary 事实");
  await expect(summary).toContainText("candidate 1 · judgeReceipts 2");
  await expect(summary).toContainText("外部模型 0 · 真实 Judge 0");
  await expect(summary).toContainText("Token / 费用");
  await expect(summary).toContainText("0 / 0 μ");
  await expect(summary).toContainText("双顺序一致 · 候选 A");
  await expect(report).toContainText("不核销金标或质量");
  await expect(report.getByText("服务端验证通过", { exact: true })).toHaveCount(1);
  await expect(report).not.toContainText("sha256:");

  for (const sensitive of [
    "NEVER_RENDER_SERVER_DISCLAIMER", "NEVER_RENDER_DATASET_INTERNAL_ID", "NEVER_RENDER_RECEIPT_ID",
    "NEVER_RENDER_ORDER_HASH", "NEVER_RENDER_PAIR_INTERNAL_ID", "NEVER_RENDER_INPUT_HASH",
    "NEVER_RENDER_OUTPUT_HASH", "NEVER_RENDER_AB_ORDER", "NEVER_RENDER_BA_ORDER",
    "NEVER_RENDER_JUDGE_PROMPT", "NEVER_RENDER_JUDGE_REASONING", "NEVER_RENDER_CANDIDATE_BODY",
    "NEVER_RENDER_CASE_PROMPT", "NEVER_RENDER_CASE_REASONING", "NEVER_RENDER_CASE_INTERNAL_ID"
  ]) {
    await expect(panel).not.toContainText(sensitive);
  }
});

test("seed 报告按一案嵌套多指标并只展示安全账本摘要", async ({ page }) => {
  await installApi(page, "owner", "seed");
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "科研评测运行与报告" });
  await panel.getByLabel("评测数据集").selectOption("seed");
  await expect(panel).toContainText("SEED · 范围约束保持·产品运行回放（独立S1） · 非金标");
  await expect(panel).toContainText("不核销原 32 题多轮澄清评测");
  await expect(panel).not.toContainText("研究生成式人工智能对中国高校治理的影响，限定近五年。");
  await expect(panel).not.toContainText("NEVER_RENDER_ELIGIBLE_GOAL");
  await expect(panel).not.toContainText("NEVER_RENDER_ELIGIBLE_ANSWER");
  await expect(panel).toContainText("不代表专家金标");
  await expect(panel).toContainText("1 / 零外发");
  await expect(panel.getByRole("button", { name: "运行范围约束保持·产品运行回放（独立S1）" })).toBeDisabled();
  await panel.getByLabel("可评测科研 Agent 运行").selectOption("99999999-9999-4999-8999-999999999999");
  await panel.getByRole("button", { name: "运行范围约束保持·产品运行回放（独立S1）" }).click();
  await expect(panel.getByText("已通过", { exact: true }).first()).toBeVisible({ timeout: 8_000 });

  const report = panel.getByRole("region", { name: "科研评测服务端报告" });
  await expect(report).toContainText("范围约束保持·产品运行回放（独立S1）事实");
  await expect(report.getByRole("listitem")).toHaveCount(1);
  await expect(report.getByText("constraint_retention", { exact: true })).toHaveCount(1);
  await expect(report.getByText("topic_continuity", { exact: true })).toBeVisible();
  await expect(report).toContainText("回放 1 · Judge 0");
  await expect(report).toContainText("1 / 1 案按声明范围核验");
  await expect(report).toContainText("Agent 绑定已核验 · binding v3");
  await expect(report).toContainText("尚不代表 claim / evidence / source / artifact 完整产品血缘");
  await expect(report).toContainText("未发生模型外呼，因此新增 Token 与费用均为 0");
  await expect(report).toContainText("0 μ / 上限 1,000,000 μ");

  for (const secret of ["NEVER_RENDER_RAW_PROMPT", "NEVER_RENDER_RAW_RESPONSE", "NEVER_RENDER_PROVIDER_ERROR", "NEVER_RENDER_PROVIDER_ALIAS", "NEVER_RENDER_PROMPT_VERSION", "NEVER_RENDER_PROCESSING_GOAL", "NEVER_RENDER_ELIGIBLE_GOAL", "NEVER_RENDER_ELIGIBLE_ANSWER"]) {
    await expect(panel).not.toContainText(secret);
  }
});

test("seed 规则失败仍展示服务端逐案指标而非吞掉报告", async ({ page }) => {
  await installApi(page, "owner", "seed", true, false);
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "科研评测运行与报告" });
  await panel.getByLabel("评测数据集").selectOption("seed");
  await panel.getByLabel("可评测科研 Agent 运行").selectOption("99999999-9999-4999-8999-999999999999");
  await panel.getByRole("button", { name: "运行范围约束保持·产品运行回放（独立S1）" }).click();

  const report = panel.getByRole("region", { name: "科研评测服务端报告" });
  await expect(report.getByRole("alert")).toContainText("本次规则核验未通过", { timeout: 8_000 });
  await expect(report.getByRole("listitem")).toHaveCount(1);
  await expect(report.getByText("constraint_retention", { exact: true })).toHaveCount(1);
  await expect(report).toContainText("0.000000 gte 1.000000");
  await expect(report.getByText("服务端验证通过", { exact: true })).toHaveCount(0);
});

test("seed 完整产品血缘只展示冻结 hash 与计数并保持原文不可见", async ({ page }) => {
  await installApi(page, "owner", "seed", true, true, true);
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "科研评测运行与报告" });
  await panel.getByLabel("评测数据集").selectOption("seed");
  await panel.getByLabel("可评测科研 Agent 运行").selectOption("99999999-9999-4999-8999-999999999999");
  await panel.getByRole("button", { name: "运行范围约束保持·产品运行回放（独立S1）" }).click();

  const report = panel.getByRole("region", { name: "科研评测服务端报告" });
  await expect(report.getByText("完整产品血缘已核验 · binding v3")).toBeVisible({ timeout: 8_000 });
  const lineage = report.getByLabel("完整产品血缘安全摘要");
  await expect(lineage).toContainText("来源 2 · 主张 3 · 证据 4 · 产物 5");
  await expect(lineage).toContainText("sha256:9999999999999999…");
  await expect(lineage).toContainText("research-eval-product-lineage.v1");
  await expect(report).toContainText("创建事务冻结完整产品血缘");
  for (const sensitive of [
    "NEVER_RENDER_LINEAGE_CLAIM", "NEVER_RENDER_LINEAGE_URL", "NEVER_RENDER_LINEAGE_INTERNAL_ID"
  ]) await expect(panel).not.toContainText(sensitive);
});

test("seed 无合格真实运行时给出服务端匹配路径且保持禁用", async ({ page }) => {
  await installApi(page, "owner", "seed", false);
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "科研评测运行与报告" });
  await panel.getByLabel("评测数据集").selectOption("seed");

  await expect(panel.getByRole("button", { name: "运行范围约束保持·产品运行回放（独立S1）" })).toBeDisabled();
  await expect(panel).toContainText("尚无符合范围约束保持 S1 的真实产品运行");
  await expect(panel).not.toContainText("研究生成式人工智能对中国高校治理的影响，限定近五年。");
  await expect(panel.getByRole("link", { name: "科研 Agent 任务" })).toHaveAttribute("href", "/agent");
});

test("真实产品批量回放支持 2–120 多选、服务端混合进度和逐案安全报告", async ({ page }) => {
  await installApi(page, "owner", "product_trace_batch");
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "科研评测运行与报告" });
  await panel.getByLabel("评测数据集").selectOption("product_trace_batch");

  await expect(panel).toContainText("SEED · 真实产品范围保持批量回放 · 非金标");
  await expect(panel).toContainText("2–120 / 零外发");
  await expect(panel).toContainText("既有 S1 规则");
  await expect(panel).toContainText("不代表原 32 题、专家金标或真实 Judge");
  const start = panel.getByRole("button", { name: "运行真实产品批量回放" });
  await expect(start).toBeDisabled();

  const batchGroup = panel.getByRole("group", { name: "可评测真实产品运行" });
  const choices = batchGroup.getByRole("checkbox");
  await expect(choices).toHaveCount(120);
  await choices.nth(0).check();
  await expect(start).toBeDisabled();
  await choices.nth(1).check();
  await expect(start).toBeEnabled();
  await panel.getByRole("button", { name: "全选 120 条可用运行" }).click();
  await expect(panel).toContainText("已选 120 / 120 条");
  await start.click();

  await expect(panel.getByRole("status")).toContainText("不可变真实产品批量回放运行");
  const progress = panel.getByRole("progressbar", { name: "真实产品批量回放服务端进度" });
  await expect(progress).toHaveAttribute("aria-valuemin", "0");
  await expect(progress).toHaveAttribute("aria-valuemax", "120");
  await expect(progress).toHaveAttribute("aria-valuenow", "4");
  await expect(panel).toContainText("已终态 4 / 120");
  await expect(panel).toContainText("通过 2 · 失败 1 · 错误 1 · 运行中 1 · 待处理 115");

  const report = panel.getByRole("region", { name: "科研评测服务端报告" });
  await expect(report).toContainText("真实产品范围保持批量回放事实", { timeout: 8_000 });
  await expect(report).toContainText("120 / 120 案完整产品血缘已核验");
  await expect(report).toContainText("回放 120 · Judge 0");
  await expect(report.getByRole("listitem")).toHaveCount(120);
  await expect(report.getByText("constraint_retention", { exact: true })).toHaveCount(120);
  for (const sensitive of [
    "NEVER_RENDER_BATCH_SERVER_LABEL", "NEVER_RENDER_BATCH_SERVER_DISCLAIMER", "NEVER_RENDER_BATCH_OPTION_GOAL",
    "NEVER_RENDER_ELIGIBLE_BATCH_GOAL", "NEVER_RENDER_ELIGIBLE_BATCH_ANSWER", "NEVER_RENDER_PROGRESS_GOAL",
    "NEVER_RENDER_BATCH_SUMMARY_GOAL", "NEVER_RENDER_BATCH_CASE_GOAL", "NEVER_RENDER_BATCH_CASE_ANSWER",
    BATCH_LINEAGE_HASH, "99991", "90001", "90004"
  ]) await expect(panel).not.toContainText(sensitive);
});

test("真实产品批量回放在 390px 无横向溢出且多选触控目标不小于 44px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installApi(page, "owner", "product_trace_batch");
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "科研评测运行与报告" });
  await panel.getByLabel("评测数据集").selectOption("product_trace_batch");
  const batchGroup = panel.getByRole("group", { name: "可评测真实产品运行" });
  await expect(batchGroup.getByRole("checkbox")).toHaveCount(120);

  const noHorizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(noHorizontalOverflow).toBe(true);
  for (const control of [batchGroup.getByRole("checkbox").first(), panel.getByRole("button", { name: "全选 120 条可用运行" })]) {
    const box = await control.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
});
