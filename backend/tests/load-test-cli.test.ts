import assert from "node:assert/strict";
import test from "node:test";
import {
  exitCodeForReport,
  MAX_LOCAL_CONCURRENCY,
  parseArgs,
  resolveReportPath,
  runCapacityBaseline
} from "../scripts/load-test.js";

test("capacity CLI accepts explicit loopback targets and threshold gates", () => {
  const options = parseArgs([
    "--base-url", "http://127.0.0.1:8080",
    "--endpoints", "/,/resources?subject=all,/api-health/database",
    "--requests", "10000",
    "--concurrency", "100",
    "--max-error-rate", "0.01",
    "--max-p95-ms", "750"
  ]);

  assert.equal(options.baseUrl.origin, "http://127.0.0.1:8080");
  assert.deepEqual(options.endpoints, ["/", "/resources?subject=all", "/api-health/database"]);
  assert.equal(options.requests, 10_000);
  assert.equal(options.concurrency, 100);
  assert.deepEqual(options.thresholds, { maxErrorRate: 0.01, maxP95Ms: 750 });
});

test("capacity reports resolve from the repository root regardless of npm workspace cwd", () => {
  const reportPath = resolveReportPath("tests/reports/performance.json");
  assert.equal(reportPath.endsWith("/tests/reports/performance.json"), true);
  assert.equal(reportPath.includes("/backend/tests/reports/"), false);
});

test("capacity CLI supports localhost and IPv6 loopback but rejects every public target", () => {
  assert.equal(parseArgs(["--base-url", "http://localhost:8080"]).baseUrl.hostname, "localhost");
  assert.equal(parseArgs(["--base-url", "http://[::1]:8080"]).baseUrl.hostname, "[::1]");
  assert.throws(
    () => parseArgs(["--base-url", "https://example.com"]),
    /只允许 127\.0\.0\.1、localhost 或 ::1/
  );
  assert.throws(
    () => parseArgs(["--base-url", "https://example.com", "--allow-public"]),
    /无法识别的参数：--allow-public/
  );
});

test("capacity CLI enforces the local concurrency hard cap", () => {
  assert.equal(
    parseArgs(["--base-url", "http://127.0.0.1:8080", "--concurrency", String(MAX_LOCAL_CONCURRENCY)]).concurrency,
    MAX_LOCAL_CONCURRENCY
  );
  assert.throws(
    () => parseArgs(["--base-url", "http://127.0.0.1:8080", "--concurrency", String(MAX_LOCAL_CONCURRENCY + 1)]),
    new RegExp(`--concurrency 必须是 1-${MAX_LOCAL_CONCURRENCY} 的整数`)
  );
});

test("capacity CLI rejects origin escapes, ambiguous base URLs and invalid thresholds", () => {
  assert.throws(
    () => parseArgs(["--base-url", "http://127.0.0.1:8080", "--endpoints", "//example.com/path"]),
    /同源站内绝对路径/
  );
  assert.throws(
    () => parseArgs(["--base-url", "http://127.0.0.1:8080/root"]),
    /必须是无账号、路径、查询参数和片段的本机 origin/
  );
  assert.throws(
    () => parseArgs(["--base-url", "http://127.0.0.1:8080", "--max-error-rate", "1.01"]),
    /--max-error-rate 必须是 0-1 的数字/
  );
  assert.throws(
    () => parseArgs(["--base-url", "http://127.0.0.1:8080", "--max-p95-ms", "0"]),
    /--max-p95-ms 必须是 1-120000 的数字/
  );
});

test("capacity CLI rejects unknown and duplicate options", () => {
  assert.throws(
    () => parseArgs(["--base-url", "http://127.0.0.1:8080", "--unexpected", "value"]),
    /无法识别的参数：--unexpected/
  );
  assert.throws(
    () => parseArgs(["--base-url", "http://127.0.0.1:8080", "--requests", "10", "--requests", "20"]),
    /--requests 不允许重复传入/
  );
});

test("capacity runner returns exit 0 for a passing gate and 2 for a failing gate", async () => {
  const options = parseArgs([
    "--base-url", "http://127.0.0.1:8080",
    "--endpoints", "/ok,/fail",
    "--requests", "2",
    "--concurrency", "1",
    "--warmup", "1",
    "--max-p95-ms", "1000"
  ]);
  const passing = await runCapacityBaseline(options, async (_baseUrl, endpoint) => ({
    endpoint,
    durationMs: endpoint === "/ok" ? 10 : 20,
    status: 200,
    ok: true
  }));
  assert.equal(passing.schemaVersion, 2);
  assert.equal(passing.gate.passed, true);
  assert.equal(exitCodeForReport(passing), 0);

  const failing = await runCapacityBaseline(options, async (_baseUrl, endpoint) => ({
    endpoint,
    durationMs: endpoint === "/ok" ? 10 : 20,
    status: endpoint === "/fail" ? 503 : 200,
    ok: endpoint !== "/fail"
  }));
  assert.equal(exitCodeForReport(failing), 2);
  assert.equal(failing.gate.passed, false);
  assert.equal(
    failing.gate.checks.some((check) => check.scope === "endpoint:/fail" && check.metric === "errorRate" && !check.passed),
    true
  );
});
