import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import {
  evaluatePerformanceThresholds,
  summarizePerformance,
  type PerformanceThresholds,
  type RequestSample
} from "../src/lib/performance-metrics.js";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const MAX_LOCAL_CONCURRENCY = 500;
const KNOWN_OPTIONS = new Set([
  "--base-url",
  "--endpoints",
  "--requests",
  "--concurrency",
  "--timeout-ms",
  "--warmup",
  "--output",
  "--max-error-rate",
  "--max-p95-ms"
]);

export type Options = {
  baseUrl: URL;
  endpoints: string[];
  requests: number;
  concurrency: number;
  timeoutMs: number;
  warmup: number;
  output?: string;
  thresholds: PerformanceThresholds;
};

type RequestExecutor = (baseUrl: URL, endpoint: string, timeoutMs: number) => Promise<RequestSample>;

export type PerformanceReport = {
  schemaVersion: 2;
  generatedAt: string;
  target: string;
  configuration: {
    endpoints: string[];
    requests: number;
    concurrency: number;
    timeoutMs: number;
    warmup: number;
    thresholds: PerformanceThresholds;
  };
  summary: ReturnType<typeof summarizePerformance>;
  gate: {
    passed: boolean;
    checks: ReturnType<typeof evaluatePerformanceThresholds>;
  };
};

function readInteger(value: string | undefined, name: string, fallback: number, max: number): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${name} 必须是 1-${max} 的整数`);
  }
  return parsed;
}

function readNumber(
  value: string | undefined,
  name: string,
  fallback: number | undefined,
  minimum: number,
  maximum: number
): number | undefined {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} 必须是 ${minimum}-${maximum} 的数字`);
  }
  return parsed;
}

function isLocalTarget(url: URL): boolean {
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return LOCAL_HOSTS.has(hostname);
}

function validateEndpoint(endpoint: string, baseUrl: URL): boolean {
  if (!endpoint.startsWith("/") || endpoint.startsWith("//") || endpoint.includes("\\")) return false;
  const resolvedEndpoint = new URL(endpoint, baseUrl);
  return resolvedEndpoint.origin === baseUrl.origin;
}

export function parseArgs(argv: string[]): Options {
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];
    if (!current?.startsWith("--")) throw new Error(`无法识别的参数：${current}`);
    if (!KNOWN_OPTIONS.has(current)) throw new Error(`无法识别的参数：${current}`);
    if (args.has(current)) throw new Error(`${current} 不允许重复传入`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${current} 缺少参数值`);
    args.set(current, value);
    index += 1;
  }

  const rawBaseUrl = args.get("--base-url");
  if (!rawBaseUrl) throw new Error("必须显式提供 --base-url，例如 http://127.0.0.1:8080");
  const baseUrl = new URL(rawBaseUrl);
  if (!["http:", "https:"].includes(baseUrl.protocol)) throw new Error("--base-url 只允许 http/https");
  if (baseUrl.username || baseUrl.password || baseUrl.pathname !== "/" || baseUrl.search || baseUrl.hash) {
    throw new Error("--base-url 必须是无账号、路径、查询参数和片段的本机 origin");
  }
  if (!isLocalTarget(baseUrl)) {
    throw new Error("容量测试只允许 127.0.0.1、localhost 或 ::1 本机目标，不提供公网绕过开关");
  }

  const endpoints = (args.get("--endpoints") ?? "/,/api-health/database")
    .split(",")
    .map((endpoint) => endpoint.trim())
    .filter(Boolean);
  if (endpoints.length === 0 || endpoints.some((endpoint) => !validateEndpoint(endpoint, baseUrl))) {
    throw new Error("--endpoints 必须是逗号分隔的同源站内绝对路径，禁止协议相对地址和反斜杠");
  }

  const requests = readInteger(args.get("--requests"), "--requests", 1_000, 1_000_000);
  const concurrency = readInteger(args.get("--concurrency"), "--concurrency", 50, MAX_LOCAL_CONCURRENCY);
  return {
    baseUrl,
    endpoints,
    requests,
    concurrency: Math.min(concurrency, requests),
    timeoutMs: readInteger(args.get("--timeout-ms"), "--timeout-ms", 10_000, 120_000),
    warmup: readInteger(args.get("--warmup"), "--warmup", 20, 10_000),
    output: args.get("--output"),
    thresholds: {
      maxErrorRate: readNumber(args.get("--max-error-rate"), "--max-error-rate", 0, 0, 1)!,
      maxP95Ms: readNumber(args.get("--max-p95-ms"), "--max-p95-ms", undefined, 1, 120_000)
    }
  };
}

async function requestOnce(baseUrl: URL, endpoint: string, timeoutMs: number): Promise<RequestSample> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = performance.now();
  try {
    const response = await fetch(new URL(endpoint, baseUrl), {
      signal: controller.signal,
      redirect: "manual",
      headers: { accept: "application/json,text/html;q=0.9", "user-agent": "subject-agent-capacity-baseline/1.0" }
    });
    await response.arrayBuffer();
    return { durationMs: performance.now() - startedAt, status: response.status, ok: response.ok, endpoint };
  } catch (error) {
    const message = error instanceof Error ? error.name : "UnknownError";
    return { durationMs: performance.now() - startedAt, status: 0, ok: false, endpoint, error: message };
  } finally {
    clearTimeout(timer);
  }
}

export async function runCapacityBaseline(
  options: Options,
  executeRequest: RequestExecutor = requestOnce
): Promise<PerformanceReport> {
  for (let index = 0; index < options.warmup; index += 1) {
    await executeRequest(options.baseUrl, options.endpoints[index % options.endpoints.length]!, options.timeoutMs);
  }

  const samples = new Array<RequestSample>(options.requests);
  let nextIndex = 0;
  const startedAt = performance.now();
  const worker = async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= options.requests) return;
      const endpoint = options.endpoints[index % options.endpoints.length]!;
      samples[index] = await executeRequest(options.baseUrl, endpoint, options.timeoutMs);
    }
  };
  await Promise.all(Array.from({ length: options.concurrency }, worker));
  const durationMs = performance.now() - startedAt;
  const summary = summarizePerformance(samples, durationMs);
  const checks = evaluatePerformanceThresholds(summary, options.thresholds);
  return {
    schemaVersion: 2 as const,
    generatedAt: new Date().toISOString(),
    target: options.baseUrl.origin,
    configuration: {
      endpoints: options.endpoints,
      requests: options.requests,
      concurrency: options.concurrency,
      timeoutMs: options.timeoutMs,
      warmup: options.warmup,
      thresholds: options.thresholds
    },
    summary,
    gate: {
      passed: checks.every((check) => check.passed),
      checks
    }
  };
}

export function exitCodeForReport(report: PerformanceReport): 0 | 2 {
  return report.gate.passed ? 0 : 2;
}

export function resolveReportPath(output: string): string {
  return resolve(PROJECT_ROOT, output);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const report = await runCapacityBaseline(options);
  if (options.output) {
    const output = resolveReportPath(options.output);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = exitCodeForReport(report);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`容量测试未执行：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
