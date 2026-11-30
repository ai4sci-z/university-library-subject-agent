export type EvalMaturity = "canary" | "seed" | "gold";
export type EvalDatasetKind = "canary" | "seed" | "judge_canary" | "product_trace_batch";

const PRODUCT_TRACE_BATCH_CASE_COUNT_RANGE = Object.freeze({ min: 2, max: 120 });
const PRODUCT_TRACE_BATCH_LABEL = "真实产品范围保持批量回放";
const PRODUCT_TRACE_BATCH_DISCLAIMER =
  "真实产品批量回放只执行既有 S1 规则；不代表原 32 题、专家金标或真实 Judge。";

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function number(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : 0;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function optionalNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function evalMaturity(value: unknown): EvalMaturity {
  const source = record(value);
  const maturity = source?.maturity;
  return maturity === "seed" || maturity === "gold" ? maturity : "canary";
}

export function maturityLabel(maturity: EvalMaturity, datasetKind?: EvalDatasetKind): string {
  if (datasetKind === "product_trace_batch") return `SEED · ${PRODUCT_TRACE_BATCH_LABEL} · 非金标`;
  if (maturity === "seed") return "SEED · 范围约束保持·产品运行回放（独立S1） · 非金标";
  if (maturity === "gold") return "GOLD · 专家金标评测";
  return "CANARY · 基础设施金丝雀";
}

export function evalDatasetKind(value: unknown, fallback: EvalDatasetKind = "canary"): EvalDatasetKind {
  const source = record(value);
  const kind = source?.datasetKind ?? source?.kind;
  return kind === "canary" || kind === "seed" || kind === "judge_canary" || kind === "product_trace_batch"
    ? kind : fallback;
}

export interface EvalCaseCountRangeView {
  min: number;
  max: number;
}

export interface EvalDatasetOptionView {
  kind: EvalDatasetKind;
  maturity: EvalMaturity;
  label: string;
  datasetVersion: string;
  caseCount: number;
  caseCountRange: EvalCaseCountRangeView | null;
  externalProcessing: boolean;
  enabled: boolean;
  disclaimer: string;
}

export function normalizeEvalDatasetOptions(processing: unknown): EvalDatasetOptionView[] {
  const source = record(processing) ?? {};
  const rawOptions = Array.isArray(source.datasetOptions) ? source.datasetOptions : [];
  const options = rawOptions.flatMap((value): EvalDatasetOptionView[] => {
    const option = record(value);
    const rawKind = option?.kind ?? option?.datasetKind;
    if (!option || (rawKind !== "canary" && rawKind !== "seed" && rawKind !== "judge_canary"
      && rawKind !== "product_trace_batch")) return [];
    const kind = rawKind;
    const isProductBatch = kind === "product_trace_batch";
    const batchCaseCount = safeInteger(option.caseCount);
    const externalProcessing = option.externalProcessing === true;
    return [{
      kind,
      maturity: kind === "seed" || isProductBatch ? "seed" : evalMaturity(option),
      label: isProductBatch
        ? PRODUCT_TRACE_BATCH_LABEL
        : kind === "seed"
        ? "范围约束保持·产品运行回放（独立S1）"
        : kind === "judge_canary"
          ? "合成账本 canary"
        : text(option.label ?? option.name, "基础设施金丝雀"),
      datasetVersion: text(option.datasetVersion),
      caseCount: isProductBatch && (batchCaseCount === null
        || batchCaseCount < PRODUCT_TRACE_BATCH_CASE_COUNT_RANGE.min
        || batchCaseCount > PRODUCT_TRACE_BATCH_CASE_COUNT_RANGE.max)
        ? 0 : number(option.caseCount),
      caseCountRange: isProductBatch ? { ...PRODUCT_TRACE_BATCH_CASE_COUNT_RANGE } : null,
      externalProcessing: isProductBatch ? false : externalProcessing,
      enabled: option.available !== false && option.enabled !== false && (!isProductBatch || !externalProcessing),
      disclaimer: isProductBatch ? PRODUCT_TRACE_BATCH_DISCLAIMER : text(option.disclaimer)
    }];
  });

  if (!options.some((item) => item.kind === "canary")
    && !options.some((item) => item.kind === "product_trace_batch")) {
    options.unshift({
      kind: "canary",
      maturity: "canary",
      label: "基础设施金丝雀",
      datasetVersion: text(source.datasetVersion),
      caseCount: number(source.caseCount),
      caseCountRange: null,
      externalProcessing: source.externalProcessing === true,
      enabled: source.enabled === true,
      disclaimer: text(source.disclaimer)
    });
  }
  return options;
}

export interface EvalMetricView {
  stableKey: string;
  evaluatorType: string;
  name: string;
  value: string;
  threshold: string;
  direction: string;
  passed: boolean;
}

export interface EvalCaseView {
  stableKey: string;
  publicId: string;
  caseKey: string;
  ordinal: number;
  status: string;
  failureCode: string | null;
  latencyMs: number;
  traceVerified: boolean;
  traceScope: EvalTraceScope;
  traceBindingVersion: number | null;
  productLineage: EvalProductLineageView | null;
  metrics: EvalMetricView[];
  passed: boolean;
}

export type EvalTraceScope = "infrastructure" | "ledger" | "agent_binding" | "product_lineage";

export interface EvalProductLineageView {
  contractVersion: string;
  manifestHash: string;
  sourceCount: number;
  claimCount: number;
  evidenceCount: number;
  artifactCount: number;
}

function evalTraceScope(value: unknown): EvalTraceScope {
  return value === "ledger" || value === "agent_binding" || value === "product_lineage"
    ? value : "infrastructure";
}

export function evalTraceScopeLabel(scope: EvalTraceScope): string {
  if (scope === "product_lineage") return "完整产品血缘已核验";
  if (scope === "agent_binding") return "Agent 绑定已核验";
  if (scope === "ledger") return "执行账本已核验";
  return "基础设施不变量已核验";
}

function productLineageView(value: unknown): EvalProductLineageView | null {
  const source = record(value);
  if (!source) return null;
  const contractVersion = text(source.contractVersion);
  const manifestHash = text(source.manifestHash);
  const sourceCount = safeInteger(source.sourceCount);
  const claimCount = safeInteger(source.claimCount);
  const evidenceCount = safeInteger(source.evidenceCount);
  const artifactCount = safeInteger(source.artifactCount);
  if (!contractVersion || !/^[0-9a-f]{64}$/.test(manifestHash)
    || sourceCount === null || sourceCount < 1
    || claimCount === null || claimCount < 1
    || evidenceCount === null || evidenceCount < 1
    || artifactCount === null || artifactCount < 1) return null;
  return { contractVersion, manifestHash, sourceCount, claimCount, evidenceCount, artifactCount };
}

function metricView(value: unknown, caseKey: string, index: number): EvalMetricView | null {
  const source = record(value);
  if (!source) return null;
  const evaluatorType = text(source.evaluatorType, "unknown");
  const name = text(source.name ?? source.metric);
  if (!name) return null;
  return {
    stableKey: `${caseKey}:${evaluatorType}:${name}:${index}`,
    evaluatorType,
    name,
    value: text(source.value, String(number(source.value))),
    threshold: text(source.threshold, String(number(source.threshold))),
    direction: text(source.direction, "gte"),
    passed: source.passed === true
  };
}

/**
 * During the P0-00C migration the server may return either one legacy `metric`
 * per case-row or the authoritative `metrics[]` nested shape. Grouping by the
 * public case identity keeps the UI correct while rolling upgrades overlap.
 * Only explicitly allowlisted fields are copied, so prompt, raw response,
 * provider diagnostics and internal ids can never reach the rendered view.
 */
export function normalizeEvalCases(report: unknown): EvalCaseView[] {
  const source = record(report);
  const rawCases = Array.isArray(source?.cases) ? source.cases : [];
  const reportRun = record(source?.run);
  const reportSummary = record(source?.summary);
  const reportDatasetKind = reportRun?.datasetKind ?? reportSummary?.datasetKind ?? source?.datasetKind;
  const isProductBatch = reportDatasetKind === "product_trace_batch";
  const grouped = new Map<string, EvalCaseView>();

  for (const rawCase of rawCases) {
    const item = record(rawCase);
    if (!item) continue;
    const ordinal = Math.floor(number(item.ordinal));
    const caseKey = text(item.caseKey, `case-${ordinal + 1}`);
    const publicId = text(item.publicId);
    const identity = publicId || `${ordinal}:${caseKey}`;
    const trace = record(item.trace);
    const metricsSource = Array.isArray(item.metrics)
      ? item.metrics
      : item.metric ? [item.metric] : [];
    const metrics = metricsSource
      .map((metric, metricIndex) => metricView(metric, identity, metricIndex))
      .filter((metric): metric is EvalMetricView => Boolean(metric));
    const existing = grouped.get(identity);

    if (!existing) {
      const status = text(item.status, "pending");
      grouped.set(identity, {
        stableKey: identity,
        publicId,
        caseKey,
        ordinal,
        status,
        failureCode: text(item.failureCode) || null,
        latencyMs: number(item.latencyMs),
        traceVerified: trace?.verified === true || item.traceVerified === true,
        traceScope: evalTraceScope(trace?.scope),
        traceBindingVersion: isProductBatch ? null : optionalNumber(trace?.bindingVersion),
        productLineage: isProductBatch ? null : productLineageView(trace?.productLineage),
        metrics,
        passed: false
      });
      continue;
    }

    existing.latencyMs = Math.max(existing.latencyMs, number(item.latencyMs));
    existing.traceVerified ||= trace?.verified === true || item.traceVerified === true;
    if (existing.traceScope === "infrastructure") existing.traceScope = evalTraceScope(trace?.scope);
    if (!isProductBatch && existing.traceBindingVersion === null) {
      existing.traceBindingVersion = optionalNumber(trace?.bindingVersion);
    }
    if (!isProductBatch && existing.productLineage === null) {
      existing.productLineage = productLineageView(trace?.productLineage);
    }
    if (!existing.failureCode) existing.failureCode = text(item.failureCode) || null;
    for (const metric of metrics) {
      if (!existing.metrics.some((known) => known.evaluatorType === metric.evaluatorType && known.name === metric.name)) {
        existing.metrics.push({ ...metric, stableKey: `${identity}:${metric.evaluatorType}:${metric.name}` });
      }
    }
    // Preserve the most severe server state when legacy rows disagree.
    if (existing.status === "passed" && text(item.status, "passed") !== "passed") existing.status = text(item.status);
  }

  return [...grouped.values()]
    .map((item) => {
      const uniqueMetrics = [...new Map(item.metrics.map((metric) => [
        `${metric.evaluatorType}:${metric.name}`,
        { ...metric, stableKey: `${item.stableKey}:${metric.evaluatorType}:${metric.name}` }
      ])).values()];
      return {
        ...item,
        metrics: uniqueMetrics,
        passed: item.status === "passed" && uniqueMetrics.length > 0 && uniqueMetrics.every((metric) => metric.passed)
      };
    })
    .sort((left, right) => left.ordinal - right.ordinal || left.caseKey.localeCompare(right.caseKey));
}

export interface EvalLedgerSummary {
  candidateCalls: number;
  judgeCalls: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  maxCandidateCalls: number | null;
  maxJudgeCalls: number | null;
  maxInputTokens: number | null;
  maxOutputTokens: number | null;
  maxCostMicros: number | null;
  maxWallTimeMs: number | null;
  traceVerifiedCases: number;
  traceTotalCases: number;
}

export interface EvalRunProgressView {
  total: number;
  pending: number;
  running: number;
  passed: number;
  failed: number;
  error: number;
  cancelled: number;
  stale: number;
  terminal: number;
  percent: number;
  complete: boolean;
}

/**
 * Run progress is a server-owned count ledger. Accept it only when every count
 * is a non-negative safe integer and the buckets exactly partition caseCount.
 * Percentages and completion are derived locally; unexpected DTO fields are
 * deliberately not copied into the browser view.
 */
export function normalizeEvalRunProgress(run: unknown): EvalRunProgressView | null {
  const source = record(run);
  const progress = record(source?.progress);
  if (!source || !progress) return null;
  const total = safeInteger(progress.total);
  const caseCount = safeInteger(source.caseCount);
  const pending = safeInteger(progress.pending);
  const running = safeInteger(progress.running);
  const passed = safeInteger(progress.passed);
  const failed = safeInteger(progress.failed);
  const error = safeInteger(progress.error);
  const cancelled = safeInteger(progress.cancelled);
  const stale = safeInteger(progress.stale);
  if (total === null || total < 1 || caseCount === null || caseCount !== total
    || pending === null || running === null || passed === null || failed === null
    || error === null || cancelled === null || stale === null) return null;
  const terminal = passed + failed + error + cancelled + stale;
  const suppliedTerminal = progress.terminal === undefined ? terminal : safeInteger(progress.terminal);
  if (suppliedTerminal !== terminal || pending + running + terminal !== total) return null;
  return {
    total,
    pending,
    running,
    passed,
    failed,
    error,
    cancelled,
    stale,
    terminal,
    percent: Math.round(terminal / total * 100),
    complete: terminal === total
  };
}

/**
 * Batch lineage is a server-owned proof bit. Hashes, counts and binding versions
 * stay inside the ledger; the browser accepts only an exact case count whose
 * cases are all verified and explicitly scoped to product_lineage.
 */
export function hasCompleteEvalProductLineage(
  cases: readonly EvalCaseView[],
  expectedCaseCount: number
): boolean {
  return Number.isSafeInteger(expectedCaseCount) && expectedCaseCount > 0
    && cases.length === expectedCaseCount
    && cases.every((item) => item.traceVerified
      && item.traceScope === "product_lineage");
}

export type EvalJudgePairStatus = "agreed" | "conflict" | "error" | "stale";
export type EvalJudgePairOutcome = "candidate_a" | "candidate_b" | "tie" | "uncertain" | null;

export interface EvalJudgeCanarySummary {
  ledgerEntries: {
    candidate: number;
    judgeReceipts: number;
  };
  judgePair: {
    status: EvalJudgePairStatus;
    outcome: EvalJudgePairOutcome;
  };
  externalModelCalls: number;
  realJudgeCalls: number;
}

function safeInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/**
 * Judge canary reports deliberately expose only aggregate ledger counts and a
 * finite pairwise verdict. Receipt/order/input/output hashes, prompts,
 * reasoning, candidate bodies and internal ids are not copied into this view.
 */
export function normalizeEvalJudgeCanarySummary(report: unknown): EvalJudgeCanarySummary | null {
  const source = record(report);
  const summary = record(source?.summary);
  const ledgerEntries = record(summary?.ledgerEntries);
  const judgePair = record(summary?.judgePair);
  if (!summary || !ledgerEntries || !judgePair) return null;

  const candidate = safeInteger(ledgerEntries.candidate);
  const judgeReceipts = safeInteger(ledgerEntries.judgeReceipts);
  const externalModelCalls = safeInteger(summary.externalModelCalls);
  const realJudgeCalls = safeInteger(summary.realJudgeCalls);
  const status = judgePair.status;
  const outcome = judgePair.outcome;
  if (candidate === null || judgeReceipts === null || externalModelCalls === null || realJudgeCalls === null) return null;
  if (status !== "agreed" && status !== "conflict" && status !== "error" && status !== "stale") return null;
  if (outcome !== null && outcome !== "candidate_a" && outcome !== "candidate_b" && outcome !== "tie" && outcome !== "uncertain") return null;

  return {
    ledgerEntries: { candidate, judgeReceipts },
    judgePair: { status, outcome },
    externalModelCalls,
    realJudgeCalls
  };
}

export function judgePairStatusLabel(status: EvalJudgePairStatus): string {
  if (status === "agreed") return "双顺序一致";
  if (status === "conflict") return "双顺序冲突";
  if (status === "error") return "核验错误";
  return "账本已失效";
}

export function judgePairOutcomeLabel(outcome: EvalJudgePairOutcome): string {
  if (outcome === "candidate_a") return "候选 A";
  if (outcome === "candidate_b") return "候选 B";
  if (outcome === "tie") return "平局";
  if (outcome === "uncertain") return "不确定";
  return "无结论";
}

export function normalizeEvalLedger(run: unknown, report: unknown, cases: EvalCaseView[]): EvalLedgerSummary {
  const runSource = record(run) ?? {};
  const reportSource = record(report) ?? {};
  const summary = record(reportSource.summary) ?? {};
  const usage = record(summary.usage) ?? record(reportSource.usage) ?? {};
  const budget = record(summary.budget) ?? record(runSource.budget) ?? {};
  const trace = record(summary.trace) ?? record(reportSource.trace) ?? {};

  return {
    candidateCalls: number(usage.candidateCalls ?? budget.usedCandidateCalls ?? runSource.usedCandidateCalls),
    judgeCalls: number(usage.judgeCalls ?? budget.usedJudgeCalls ?? runSource.usedJudgeCalls),
    inputTokens: number(usage.inputTokens ?? budget.usedInputTokens ?? runSource.usedInputTokens),
    outputTokens: number(usage.outputTokens ?? budget.usedOutputTokens ?? runSource.usedOutputTokens),
    costMicros: number(usage.costMicros ?? budget.usedCostMicros ?? runSource.usedCostMicros),
    maxCandidateCalls: optionalNumber(budget.maxCandidateCalls),
    maxJudgeCalls: optionalNumber(budget.maxJudgeCalls),
    maxInputTokens: optionalNumber(budget.maxInputTokens),
    maxOutputTokens: optionalNumber(budget.maxOutputTokens),
    maxCostMicros: optionalNumber(budget.maxCostMicros),
    maxWallTimeMs: optionalNumber(budget.maxWallTimeMs),
    traceVerifiedCases: number(trace.verifiedCases ?? cases.filter((item) => item.traceVerified).length),
    traceTotalCases: number(trace.totalCases ?? cases.length)
  };
}

export function formatCount(value: number): string {
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 }).format(value);
}
