import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { cpus, freemem, loadavg, platform, release, totalmem } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { createClassroomTransport, runClassroomScenario, type ClassroomScenarioOptions } from "./lib/classroom-scenario.js";

const runFile = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const knownOptions = new Set(["--base-url", "--sessions", "--rounds", "--resources", "--pause-ms", "--timeout-ms",
  "--network", "--api-pid", "--server-profile", "--output"]);
export type ClassroomOptions = ClassroomScenarioOptions & {
  baseUrl: URL; sessions: number; resourceCount: number; apiPid: number; output: string;
  serverProfile: "defaults" | "classroom-nat";
};

export function parseClassroomArgs(argv: string[]): ClassroomOptions {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]!; const value = argv[i + 1];
    if (!knownOptions.has(key) || args.has(key) || value === undefined || value.startsWith("--")) throw new Error("Invalid or duplicate classroom option");
    args.set(key, value);
  }
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const value = Number(args.get(key) ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
    return value;
  };
  const baseUrl = new URL(args.get("--base-url") ?? "http://127.0.0.1:8790");
  if (baseUrl.href !== "http://127.0.0.1:8790/") throw new Error("Only the isolated 127.0.0.1:8790 API is permitted");
  const network = args.get("--network") ?? "shared";
  const serverProfile = args.get("--server-profile") ?? "defaults";
  if (!["shared", "distinct"].includes(network) || !["defaults", "classroom-nat"].includes(serverProfile)) throw new Error("Invalid classroom profile");
  if (!args.get("--output")) throw new Error("--output is required to preserve acceptance evidence");
  return { baseUrl, sessions: integer("--sessions", 80, 2, 100), rounds: integer("--rounds", 3, 1, 20),
    resourceCount: integer("--resources", 5_000, 100, 10_000), pauseMs: integer("--pause-ms", 250, 0, 5_000),
    timeoutMs: integer("--timeout-ms", 30_000, 100, 120_000), apiPid: integer("--api-pid", 0, 1, 2_147_483_647),
    network: network as ClassroomOptions["network"], serverProfile: serverProfile as ClassroomOptions["serverProfile"],
    output: resolve(ROOT, args.get("--output")!) };
}

type UtilizationSample = { elapsedMs: number; apiCpuPercent: number; apiRssBytes: number; hostFreeBytes: number; hostLoad1m: number };
export async function startClassroomResourceSampler(apiPid: number) {
  const samples: UtilizationSample[] = [];
  const startedAt = performance.now();
  let errors = 0;
  let pending: Promise<void> | undefined;
  const sample = async () => {
    try {
      const { stdout } = await runFile("ps", ["-p", String(apiPid), "-o", "%cpu=,rss="], { timeout: 2_000, maxBuffer: 4096 });
      const values = stdout.trim().split(/\s+/).map(Number);
      if (values.length !== 2 || values.some((value) => !Number.isFinite(value) || value < 0)) throw new Error("Unavailable process metrics");
      samples.push({ elapsedMs: performance.now() - startedAt, apiCpuPercent: values[0]!, apiRssBytes: values[1]! * 1024,
        hostFreeBytes: freemem(), hostLoad1m: loadavg()[0]! });
    } catch { errors += 1; }
  };
  await sample();
  const timer = setInterval(() => {
    if (!pending) pending = sample().finally(() => { pending = undefined; });
  }, 1_000);
  timer.unref();
  return {
    stop: async () => {
      clearInterval(timer);
      await pending;
      await sample();
      return { source: "ps %cpu/rss; host freemem/loadavg", cpuMeaning: "OS process CPU estimate, not request CPU time",
        intervalMs: 1_000, errors, samples,
        peakApiRssBytes: Math.max(0, ...samples.map((sample) => sample.apiRssBytes)),
        peakApiCpuPercent: Math.max(0, ...samples.map((sample) => sample.apiCpuPercent)) };
    }
  };
}

export async function runClassroomAcceptance(options: ClassroomOptions, signal?: AbortSignal) {
  const listener = await runFile("lsof", ["-nP", "-a", "-p", String(options.apiPid), "-iTCP:8790", "-sTCP:LISTEN", "-t"],
    { timeout: 3_000, maxBuffer: 4096 });
  if (listener.stdout.trim() !== String(options.apiPid)) throw new Error("API process does not own the isolated listener");
  const sourceFiles = ["backend/src/api/stats.ts", "backend/src/api/annotations.ts", "backend/scripts/classroom-test.ts",
    "backend/scripts/lib/classroom-scenario.ts", "backend/scripts/lib/classroom-fixture.ts"];
  const sourceHashes: Record<string, string> = {};
  for (const file of sourceFiles) sourceHashes[file] = createHash("sha256").update(await readFile(resolve(ROOT, file))).digest("hex");
  // Importing this module or parsing CLI arguments must never load backend/.env or open a database.
  const { createClassroomFixture } = await import("./lib/classroom-fixture.js");
  const fixture = await createClassroomFixture({ sessions: options.sessions, resourceCount: options.resourceCount });
  let scenario: Awaited<ReturnType<typeof runClassroomScenario>>["report"] | null = null;
  let databaseCheck: { expected: number; actual: number; matched: boolean } | null = null;
  let cleanup: { remainingAccounts: number; remainingResources: number; remainingAnnotations: number } | null = null;
  let resourceUsage: Awaited<ReturnType<Awaited<ReturnType<typeof startClassroomResourceSampler>>["stop"]>> | null = null;
  let errorCode: string | null = null;
  const sampler = await startClassroomResourceSampler(options.apiPid);
  try {
    const scenarioOptions = { ...options, signal };
    if (signal?.aborted) throw new Error("CLASSROOM_INTERRUPTED");
    const result = await runClassroomScenario(fixture, scenarioOptions, createClassroomTransport(options.baseUrl, scenarioOptions));
    scenario = result.report;
    databaseCheck = await fixture.verifyAnnotations(result.expectedAnnotations);
  } catch { errorCode = "CLASSROOM_EXECUTION_FAILED"; }
  finally {
    resourceUsage = await sampler.stop();
    try { cleanup = await fixture.cleanup(); } catch { errorCode = "CLASSROOM_CLEANUP_FAILED"; }
  }
  if (signal?.aborted && errorCode !== "CLASSROOM_CLEANUP_FAILED") errorCode = "CLASSROOM_INTERRUPTED";
  const checks = [
    { name: "business-scenario", passed: scenario?.passed === true },
    { name: "database-reconciliation", passed: databaseCheck?.matched === true
      && databaseCheck.expected === options.sessions * options.rounds },
    { name: "resource-utilization-recorded", passed: resourceUsage.errors === 0 && resourceUsage.samples.length >= 2 },
    { name: "fixture-cleanup", passed: cleanup !== null && Object.values(cleanup).every((count) => count === 0) },
    { name: "execution-completed", passed: errorCode === null }
  ];
  const report = {
    schemaVersion: "classroom-acceptance-v1", generatedAt: new Date().toISOString(),
    scope: "isolated-local-http-business", target: options.baseUrl.origin,
    hardwareValidated: false, schoolNetworkValidated: false, browserSessionBenchmark: false, syntheticData: true, modelServicesUsed: false,
    sourceHashes,
    configuration: { sessions: options.sessions, rounds: options.rounds, resourceCount: options.resourceCount,
      network: options.network, proxy: "controlled-header-simulation; not actual nginx/NAT", timeoutMs: options.timeoutMs,
      pauseMs: options.pauseMs, loginConcurrency: 8, declaredServerProfile: options.serverProfile,
      declaredLimits: { perAccountLoginsPer10m: 10, perIpLoginsPer10m: options.serverProfile === "defaults" ? 30 : 120,
        perIpRequestsPerMinute: options.serverProfile === "defaults" ? 600 : 12_000 },
      requiredSuccessRate: 0.95, latencyThresholdMs: null },
    environment: { platform: platform(), release: release(), cpuCount: cpus().length, memoryBytes: totalmem(),
      database: "isolated-mysql-3307", driverRuntime: process.version, redis: "not-used; single-process-memory-rate-limiter" },
    scenario, databaseCheck, resourceUsage, cleanup, errorCode, checks, passed: checks.every((check) => check.passed)
  };
  await mkdir(dirname(options.output), { recursive: true });
  await writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  Promise.resolve().then(() => runClassroomAcceptance(parseClassroomArgs(process.argv.slice(2)), abort.signal)).then((report) => {
    process.stdout.write(`${JSON.stringify({ passed: report.passed, authenticatedSessions: report.scenario?.authenticatedSessions,
      summary: report.scenario?.summary, checks: report.checks, cleanup: report.cleanup })}\n`);
    process.exitCode = report.passed ? 0 : 2;
  }).catch(() => {
    // Never print an upstream/driver error containing credentials, tokens, or fixture contents.
    process.stderr.write("CLASSROOM_SETUP_OR_REPORT_FAILED: check isolated database, CLI options and output path\n");
    process.exitCode = 1;
  }).finally(() => {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  });
}
