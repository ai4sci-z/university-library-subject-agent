import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluatePerformanceThresholds,
  percentile,
  summarizePerformance,
  type RequestSample
} from "../src/lib/performance-metrics.js";

test("percentile uses nearest-rank without mutating input", () => {
  const values = [40, 10, 30, 20];
  assert.equal(percentile(values, 0.5), 20);
  assert.equal(percentile(values, 0.95), 40);
  assert.deepEqual(values, [40, 10, 30, 20]);
  assert.throws(() => percentile(values, 1.1), RangeError);
});

test("summary reports latency, throughput, status and endpoint failures", () => {
  const samples: RequestSample[] = [
    { durationMs: 10, status: 200, ok: true, endpoint: "/" },
    { durationMs: 20, status: 200, ok: true, endpoint: "/health" },
    { durationMs: 30, status: 503, ok: false, endpoint: "/health", error: "HTTPError" },
    { durationMs: 40, status: 0, ok: false, endpoint: "/", error: "AbortError" }
  ];
  const summary = summarizePerformance(samples, 200);
  assert.equal(summary.totalRequests, 4);
  assert.equal(summary.successfulRequests, 2);
  assert.equal(summary.failedRequests, 2);
  assert.equal(summary.errorRate, 0.5);
  assert.equal(summary.requestsPerSecond, 20);
  assert.deepEqual(summary.latencyMs, { min: 10, average: 25, p50: 20, p95: 40, p99: 40, max: 40 });
  assert.deepEqual(summary.statusCodes, { "200": 2, "503": 1, network_error: 1 });
  assert.deepEqual(summary.endpoints["/health"], {
    requests: 2,
    successfulRequests: 1,
    failedRequests: 1,
    errorRate: 0.5,
    requestsPerSecond: 10,
    latencyMs: { min: 20, average: 25, p50: 20, p95: 30, p99: 30, max: 30 },
    statusCodes: { "200": 1, "503": 1 },
    errors: { HTTPError: 1 }
  });
  assert.deepEqual(summary.errors, { HTTPError: 1, AbortError: 1 });
});

test("thresholds inspect each endpoint so low-volume regressions cannot hide in aggregate percentiles", () => {
  const samples: RequestSample[] = [
    ...Array.from({ length: 99 }, () => ({ durationMs: 10, status: 200, ok: true, endpoint: "/" })),
    { durationMs: 1_000, status: 200, ok: true, endpoint: "/slow" }
  ];
  const summary = summarizePerformance(samples, 1_000);
  assert.equal(summary.latencyMs.p95, 10);
  assert.equal(summary.endpoints["/slow"]?.latencyMs.p95, 1_000);

  const checks = evaluatePerformanceThresholds(summary, { maxErrorRate: 0, maxP95Ms: 100 });
  assert.equal(checks.find((check) => check.scope === "overall" && check.metric === "p95Ms")?.passed, true);
  assert.equal(checks.find((check) => check.scope === "endpoint:/slow" && check.metric === "p95Ms")?.passed, false);
  assert.equal(checks.every((check) => check.passed), false);
});

test("empty summaries remain finite and satisfy the default zero-error gate", () => {
  const summary = summarizePerformance([], 0);
  assert.equal(summary.requestsPerSecond, 0);
  assert.deepEqual(summary.latencyMs, { min: 0, average: 0, p50: 0, p95: 0, p99: 0, max: 0 });
  assert.deepEqual(summary.endpoints, {});
  assert.deepEqual(evaluatePerformanceThresholds(summary, { maxErrorRate: 0 }), [
    { scope: "overall", metric: "errorRate", actual: 0, limit: 0, passed: true }
  ]);
});
