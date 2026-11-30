import { createHash } from "node:crypto";
import { availableParallelism, cpus, totalmem } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseResearchSource } from "./research-ingestion-parser.js";
import {
  getSyntheticCorpusFixture,
  iterateSyntheticDocuments,
  SYNTHETIC_CORPUS_GENERATOR_VERSION,
  type SyntheticCorpusFixture
} from "./synthetic-research-corpus.js";

export const RESEARCH_INGESTION_BENCHMARK_SCHEMA = "research-ingestion-benchmark.v1";
export const RESEARCH_INGESTION_BENCHMARK_RUNNER_VERSION = "1.0.0";

const DEFAULT_FIXTURE_IDS = [
  "synthetic-single-book-100k-v1",
  "synthetic-multi-volume-1m-v1",
  "synthetic-multi-document-10m-v1"
] as const;

export interface ResearchIngestionBenchmarkThresholds {
  minCharsPerSecond: number;
  maxPeakRssMb: number;
  maxPeakRssDeltaMb: number;
  maxChunksPerMillionChars: number;
}

export const DEFAULT_RESEARCH_INGESTION_BENCHMARK_THRESHOLDS: Readonly<ResearchIngestionBenchmarkThresholds> = {
  minCharsPerSecond: 100_000,
  maxPeakRssMb: 2_048,
  maxPeakRssDeltaMb: 1_024,
  maxChunksPerMillionChars: 5_000
};

export interface ResearchIngestionBenchmarkScaleResult {
  fixtureId: string;
  scaleTier: SyntheticCorpusFixture["scaleTier"];
  targetChars: number;
  parsePasses: 2;
  processedChars: number;
  documentCount: number;
  chunkCount: number;
  chunksPerMillionChars: number;
  outputHash: string;
  replayOutputHash: string;
  hashStable: boolean;
  chunkCountStable: boolean;
  elapsedMs: number;
  charsPerSecond: number;
  baselineRssMb: number;
  peakRssMb: number;
  peakRssDeltaMb: number;
  checks: Record<
    "exactCharacterCount" | "stableOutputHash" | "stableChunkCount" | "throughput" | "peakRss" | "peakRssDelta" | "chunkDensity",
    boolean
  >;
  passed: boolean;
}

export interface ResearchIngestionBenchmarkReport {
  schemaVersion: typeof RESEARCH_INGESTION_BENCHMARK_SCHEMA;
  runnerVersion: typeof RESEARCH_INGESTION_BENCHMARK_RUNNER_VERSION;
  generatorVersion: string;
  generatedAt: string;
  environment: {
    node: string;
    platform: NodeJS.Platform;
    arch: string;
    logicalCpuCount: number;
    availableParallelism: number;
    totalMemoryMb: number;
  };
  thresholds: ResearchIngestionBenchmarkThresholds;
  results: ResearchIngestionBenchmarkScaleResult[];
  gate: { passed: boolean; failedChecks: string[] };
}

interface ParsePassResult {
  actualChars: number;
  documentCount: number;
  chunkCount: number;
  outputHash: string;
  elapsedMs: number;
  peakRssBytes: number;
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parsePositiveNumber(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} 必须为正数`);
  return parsed;
}

export function researchIngestionBenchmarkThresholdsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): ResearchIngestionBenchmarkThresholds {
  return {
    minCharsPerSecond: parsePositiveNumber(
      env.RESEARCH_INGEST_BENCH_MIN_CHARS_PER_SECOND,
      DEFAULT_RESEARCH_INGESTION_BENCHMARK_THRESHOLDS.minCharsPerSecond,
      "RESEARCH_INGEST_BENCH_MIN_CHARS_PER_SECOND"
    ),
    maxPeakRssMb: parsePositiveNumber(
      env.RESEARCH_INGEST_BENCH_MAX_PEAK_RSS_MB,
      DEFAULT_RESEARCH_INGESTION_BENCHMARK_THRESHOLDS.maxPeakRssMb,
      "RESEARCH_INGEST_BENCH_MAX_PEAK_RSS_MB"
    ),
    maxPeakRssDeltaMb: parsePositiveNumber(
      env.RESEARCH_INGEST_BENCH_MAX_RSS_DELTA_MB,
      DEFAULT_RESEARCH_INGESTION_BENCHMARK_THRESHOLDS.maxPeakRssDeltaMb,
      "RESEARCH_INGEST_BENCH_MAX_RSS_DELTA_MB"
    ),
    maxChunksPerMillionChars: parsePositiveNumber(
      env.RESEARCH_INGEST_BENCH_MAX_CHUNKS_PER_MILLION,
      DEFAULT_RESEARCH_INGESTION_BENCHMARK_THRESHOLDS.maxChunksPerMillionChars,
      "RESEARCH_INGEST_BENCH_MAX_CHUNKS_PER_MILLION"
    )
  };
}

function runParsePass(fixture: SyntheticCorpusFixture): ParsePassResult {
  const hash = createHash("sha256");
  const startedAt = performance.now();
  let actualChars = 0;
  let documentCount = 0;
  let chunkCount = 0;
  let peakRssBytes = process.memoryUsage().rss;
  for (const document of iterateSyntheticDocuments(fixture)) {
    const parsed = parseResearchSource({
      bytes: Buffer.from(document.content, "utf8"),
      mimeType: "text/plain"
    });
    actualChars += parsed.normalizedCharCount;
    documentCount += 1;
    chunkCount += parsed.chunks.length;
    hash.update(document.id).update("\0").update(parsed.normalizedTextHash);
    for (const chunk of parsed.chunks) hash.update("\n").update(chunk.contentHash);
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
  }
  return {
    actualChars,
    documentCount,
    chunkCount,
    outputHash: hash.digest("hex"),
    elapsedMs: Math.max(0.001, performance.now() - startedAt),
    peakRssBytes
  };
}

function evaluateScale(
  fixture: SyntheticCorpusFixture,
  baselineRssBytes: number,
  first: ParsePassResult,
  replay: ParsePassResult,
  thresholds: ResearchIngestionBenchmarkThresholds
): ResearchIngestionBenchmarkScaleResult {
  const elapsedMs = first.elapsedMs + replay.elapsedMs;
  const processedChars = first.actualChars + replay.actualChars;
  const peakRssBytes = Math.max(first.peakRssBytes, replay.peakRssBytes);
  const peakRssMb = peakRssBytes / 1024 / 1024;
  const baselineRssMb = baselineRssBytes / 1024 / 1024;
  const peakRssDeltaMb = Math.max(0, peakRssMb - baselineRssMb);
  const charsPerSecond = (processedChars / elapsedMs) * 1_000;
  const chunksPerMillionChars = (first.chunkCount / fixture.targetChars) * 1_000_000;
  const checks = {
    exactCharacterCount: first.actualChars === fixture.targetChars && replay.actualChars === fixture.targetChars,
    stableOutputHash: first.outputHash === replay.outputHash,
    stableChunkCount: first.chunkCount === replay.chunkCount && first.documentCount === replay.documentCount,
    throughput: charsPerSecond >= thresholds.minCharsPerSecond,
    peakRss: peakRssMb <= thresholds.maxPeakRssMb,
    peakRssDelta: peakRssDeltaMb <= thresholds.maxPeakRssDeltaMb,
    chunkDensity: chunksPerMillionChars <= thresholds.maxChunksPerMillionChars
  };
  return {
    fixtureId: fixture.id,
    scaleTier: fixture.scaleTier,
    targetChars: fixture.targetChars,
    parsePasses: 2,
    processedChars,
    documentCount: first.documentCount,
    chunkCount: first.chunkCount,
    chunksPerMillionChars: round(chunksPerMillionChars),
    outputHash: first.outputHash,
    replayOutputHash: replay.outputHash,
    hashStable: checks.stableOutputHash,
    chunkCountStable: checks.stableChunkCount,
    elapsedMs: round(elapsedMs),
    charsPerSecond: Math.round(charsPerSecond),
    baselineRssMb: round(baselineRssMb),
    peakRssMb: round(peakRssMb),
    peakRssDeltaMb: round(peakRssDeltaMb),
    checks,
    passed: Object.values(checks).every(Boolean)
  };
}

export function evaluateResearchIngestionBenchmark(
  results: readonly ResearchIngestionBenchmarkScaleResult[]
): ResearchIngestionBenchmarkReport["gate"] {
  const failedChecks = results.flatMap((result) => Object.entries(result.checks)
    .filter(([, passed]) => !passed)
    .map(([check]) => `${result.scaleTier}:${check}`));
  return { passed: failedChecks.length === 0, failedChecks };
}

export function runResearchIngestionBenchmark(options: {
  fixtureIds?: readonly string[];
  thresholds?: ResearchIngestionBenchmarkThresholds;
} = {}): ResearchIngestionBenchmarkReport {
  const thresholds = options.thresholds ?? researchIngestionBenchmarkThresholdsFromEnv();
  const fixtureIds = options.fixtureIds ?? DEFAULT_FIXTURE_IDS;
  const baselineRssBytes = process.memoryUsage().rss;
  const results = fixtureIds.map((fixtureId) => {
    const fixture = getSyntheticCorpusFixture(fixtureId);
    const first = runParsePass(fixture);
    const replay = runParsePass(fixture);
    return evaluateScale(fixture, baselineRssBytes, first, replay, thresholds);
  });
  return {
    schemaVersion: RESEARCH_INGESTION_BENCHMARK_SCHEMA,
    runnerVersion: RESEARCH_INGESTION_BENCHMARK_RUNNER_VERSION,
    generatorVersion: SYNTHETIC_CORPUS_GENERATOR_VERSION,
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      logicalCpuCount: cpus().length,
      availableParallelism: availableParallelism(),
      totalMemoryMb: Math.round(totalmem() / 1024 / 1024)
    },
    thresholds: { ...thresholds },
    results,
    gate: evaluateResearchIngestionBenchmark(results)
  };
}

export function serializeResearchIngestionBenchmark(report: ResearchIngestionBenchmarkReport): string {
  return `${JSON.stringify(report)}\n`;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return Boolean(entry) && pathToFileURL(resolve(entry!)).href === import.meta.url;
}

if (isMainModule()) {
  const report = runResearchIngestionBenchmark();
  process.stdout.write(serializeResearchIngestionBenchmark(report));
  if (!report.gate.passed) process.exitCode = 2;
}
