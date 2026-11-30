export type RequestSample = {
  durationMs: number;
  status: number;
  ok: boolean;
  endpoint: string;
  error?: string;
};

export type LatencySummary = {
  min: number;
  average: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
};

export type EndpointPerformanceSummary = {
  requests: number;
  successfulRequests: number;
  failedRequests: number;
  errorRate: number;
  requestsPerSecond: number;
  latencyMs: LatencySummary;
  statusCodes: Record<string, number>;
  errors: Record<string, number>;
};

export type PerformanceSummary = {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  errorRate: number;
  durationSeconds: number;
  requestsPerSecond: number;
  latencyMs: LatencySummary;
  statusCodes: Record<string, number>;
  endpoints: Record<string, EndpointPerformanceSummary>;
  errors: Record<string, number>;
};

export type PerformanceThresholds = {
  maxErrorRate: number;
  maxP95Ms?: number;
};

export type PerformanceThresholdCheck = {
  scope: "overall" | `endpoint:${string}`;
  metric: "errorRate" | "p95Ms";
  actual: number;
  limit: number;
  passed: boolean;
};

const round = (value: number, digits = 2) => Number(value.toFixed(digits));

/** Nearest-rank percentile. The input is copied so callers retain sample order. */
export function percentile(values: number[], quantile: number): number {
  if (values.length === 0) return 0;
  if (!Number.isFinite(quantile) || quantile < 0 || quantile > 1) {
    throw new RangeError("quantile must be between 0 and 1");
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(0, Math.ceil(quantile * sorted.length) - 1);
  return sorted[rank] ?? 0;
}

function summarizeLatency(durations: number[]): LatencySummary {
  const totalLatency = durations.reduce((sum, duration) => sum + duration, 0);
  return {
    min: durations.length === 0 ? 0 : round(Math.min(...durations)),
    average: durations.length === 0 ? 0 : round(totalLatency / durations.length),
    p50: round(percentile(durations, 0.5)),
    p95: round(percentile(durations, 0.95)),
    p99: round(percentile(durations, 0.99)),
    max: durations.length === 0 ? 0 : round(Math.max(...durations))
  };
}

export function summarizePerformance(samples: RequestSample[], durationMs: number): PerformanceSummary {
  const durations = samples.map((sample) => sample.durationMs);
  const successfulRequests = samples.filter((sample) => sample.ok).length;
  const statusCodes: Record<string, number> = {};
  const endpointSamples = new Map<string, RequestSample[]>();
  const errors: Record<string, number> = {};

  for (const sample of samples) {
    const statusKey = sample.status > 0 ? String(sample.status) : "network_error";
    statusCodes[statusKey] = (statusCodes[statusKey] ?? 0) + 1;
    const endpoint = endpointSamples.get(sample.endpoint) ?? [];
    endpoint.push(sample);
    endpointSamples.set(sample.endpoint, endpoint);
    if (sample.error) errors[sample.error] = (errors[sample.error] ?? 0) + 1;
  }

  const totalRequests = samples.length;
  const safeDurationMs = Math.max(durationMs, 1);
  const endpoints: PerformanceSummary["endpoints"] = {};
  for (const [endpoint, endpointRows] of endpointSamples) {
    const endpointSuccesses = endpointRows.filter((sample) => sample.ok).length;
    const endpointStatusCodes: Record<string, number> = {};
    const endpointErrors: Record<string, number> = {};
    for (const sample of endpointRows) {
      const statusKey = sample.status > 0 ? String(sample.status) : "network_error";
      endpointStatusCodes[statusKey] = (endpointStatusCodes[statusKey] ?? 0) + 1;
      if (sample.error) endpointErrors[sample.error] = (endpointErrors[sample.error] ?? 0) + 1;
    }
    endpoints[endpoint] = {
      requests: endpointRows.length,
      successfulRequests: endpointSuccesses,
      failedRequests: endpointRows.length - endpointSuccesses,
      errorRate: round((endpointRows.length - endpointSuccesses) / endpointRows.length, 4),
      requestsPerSecond: round((endpointRows.length * 1_000) / safeDurationMs),
      latencyMs: summarizeLatency(endpointRows.map((sample) => sample.durationMs)),
      statusCodes: endpointStatusCodes,
      errors: endpointErrors
    };
  }

  return {
    totalRequests,
    successfulRequests,
    failedRequests: totalRequests - successfulRequests,
    errorRate: totalRequests === 0 ? 0 : round((totalRequests - successfulRequests) / totalRequests, 4),
    durationSeconds: round(safeDurationMs / 1_000),
    requestsPerSecond: round((totalRequests * 1_000) / safeDurationMs),
    latencyMs: summarizeLatency(durations),
    statusCodes,
    endpoints,
    errors
  };
}

/**
 * Evaluate both the aggregate and every endpoint. Aggregate-only gates can hide a
 * slow or failing low-volume endpoint behind a much faster high-volume route.
 */
export function evaluatePerformanceThresholds(
  summary: PerformanceSummary,
  thresholds: PerformanceThresholds
): PerformanceThresholdCheck[] {
  const checks: PerformanceThresholdCheck[] = [];
  const appendChecks = (scope: PerformanceThresholdCheck["scope"], errorRate: number, p95Ms: number) => {
    checks.push({
      scope,
      metric: "errorRate",
      actual: errorRate,
      limit: thresholds.maxErrorRate,
      passed: errorRate <= thresholds.maxErrorRate
    });
    if (thresholds.maxP95Ms !== undefined) {
      checks.push({
        scope,
        metric: "p95Ms",
        actual: p95Ms,
        limit: thresholds.maxP95Ms,
        passed: p95Ms <= thresholds.maxP95Ms
      });
    }
  };

  appendChecks("overall", summary.errorRate, summary.latencyMs.p95);
  for (const [endpoint, endpointSummary] of Object.entries(summary.endpoints)) {
    appendChecks(`endpoint:${endpoint}`, endpointSummary.errorRate, endpointSummary.latencyMs.p95);
  }
  return checks;
}
