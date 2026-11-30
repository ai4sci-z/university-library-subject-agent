import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_RESEARCH_INGESTION_BENCHMARK_THRESHOLDS,
  RESEARCH_INGESTION_BENCHMARK_SCHEMA,
  researchIngestionBenchmarkThresholdsFromEnv,
  runResearchIngestionBenchmark,
  serializeResearchIngestionBenchmark,
  type ResearchIngestionBenchmarkReport
} from "../src/lib/research-ingestion-benchmark.ts";

let fullReport: ResearchIngestionBenchmarkReport | undefined;

test("10万、100万、1000万字符解析规模门禁输出稳定哈希、吞吐与峰值 RSS", { timeout: 120_000 }, () => {
  fullReport = runResearchIngestionBenchmark();
  assert.equal(fullReport.schemaVersion, RESEARCH_INGESTION_BENCHMARK_SCHEMA);
  assert.deepEqual(fullReport.results.map((item) => item.scaleTier), ["100k", "1m", "10m"]);
  assert.deepEqual(fullReport.results.map((item) => item.targetChars), [100_000, 1_000_000, 10_000_000]);
  assert.equal(fullReport.gate.passed, true, fullReport.gate.failedChecks.join(", "));
  for (const result of fullReport.results) {
    assert.equal(result.processedChars, result.targetChars * 2, "稳定性重放必须完整解析第二遍");
    assert.equal(result.hashStable, true);
    assert.equal(result.chunkCountStable, true);
    assert.ok(result.chunkCount > 0);
    assert.ok(result.charsPerSecond >= DEFAULT_RESEARCH_INGESTION_BENCHMARK_THRESHOLDS.minCharsPerSecond);
    assert.ok(result.peakRssMb > 0);
    assert.ok(result.peakRssDeltaMb >= 0);
  }
  const machineReadable = serializeResearchIngestionBenchmark(fullReport);
  assert.equal(machineReadable.endsWith("\n"), true);
  assert.deepEqual(JSON.parse(machineReadable), fullReport);
});

test("可配置阈值会产生机器可判定的非零门禁结果", { timeout: 30_000 }, () => {
  const report = runResearchIngestionBenchmark({
    fixtureIds: ["synthetic-single-book-100k-v1"],
    thresholds: {
      ...DEFAULT_RESEARCH_INGESTION_BENCHMARK_THRESHOLDS,
      minCharsPerSecond: Number.MAX_SAFE_INTEGER
    }
  });
  assert.equal(report.gate.passed, false);
  assert.deepEqual(report.gate.failedChecks, ["100k:throughput"]);
  assert.equal(report.results[0]?.checks.throughput, false);
});

test("环境变量阈值严格校验且不接受零值或非数值", () => {
  const configured = researchIngestionBenchmarkThresholdsFromEnv({
    RESEARCH_INGEST_BENCH_MIN_CHARS_PER_SECOND: "250000",
    RESEARCH_INGEST_BENCH_MAX_PEAK_RSS_MB: "1536",
    RESEARCH_INGEST_BENCH_MAX_RSS_DELTA_MB: "768",
    RESEARCH_INGEST_BENCH_MAX_CHUNKS_PER_MILLION: "2000"
  });
  assert.deepEqual(configured, {
    minCharsPerSecond: 250_000,
    maxPeakRssMb: 1_536,
    maxPeakRssDeltaMb: 768,
    maxChunksPerMillionChars: 2_000
  });
  assert.throws(
    () => researchIngestionBenchmarkThresholdsFromEnv({ RESEARCH_INGEST_BENCH_MAX_PEAK_RSS_MB: "0" }),
    /必须为正数/
  );
  assert.throws(
    () => researchIngestionBenchmarkThresholdsFromEnv({ RESEARCH_INGEST_BENCH_MIN_CHARS_PER_SECOND: "fast" }),
    /必须为正数/
  );
});
