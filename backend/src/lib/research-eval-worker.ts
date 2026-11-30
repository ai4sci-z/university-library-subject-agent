import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { pool } from "../db/client.js";
import {
  claimResearchEvalRun,
  completeResearchEvalRun,
  failResearchEvalRun,
  prepareResearchEvalExecution,
  renewResearchEvalLease,
  type ResearchEvalRunRow,
  type ResearchEvalPreparation
} from "./research-eval-store.js";
import {
  executeResearchEvalProductBatchReplay,
  executeResearchEvalSeedReplay,
  ResearchEvalExecutorError,
  type ResearchEvalSeedExecutionInput
} from "./research-eval-executor.js";
import { ResearchEvalModelError, type ResearchEvalTraceModelCallResult } from "./research-eval-model.js";
import { ResearchEvalBudgetError } from "./research-eval-budget-governor.js";
import {
  executeResearchEvalJudgeCanary,
  ResearchEvalJudgeCanaryError,
  type ResearchEvalJudgeCanaryExecutionInput,
  type ResearchEvalJudgeCanaryExecutionResult
} from "./research-eval-judge-canary-executor.js";

type ResearchEvalReadyPreparation = Extract<ResearchEvalPreparation, { status: "ready" }>;
type ResearchEvalExecutionResult = ResearchEvalTraceModelCallResult | ResearchEvalJudgeCanaryExecutionResult;

export interface ResearchEvalWorkerDependencies {
  claim(owner: string, leaseMs: number): Promise<ResearchEvalRunRow | null>;
  prepare(input: { runId: number; owner: string }): Promise<ResearchEvalPreparation>;
  execute(input: ResearchEvalSeedExecutionInput): Promise<ResearchEvalTraceModelCallResult>;
  executeJudge?(input: ResearchEvalJudgeCanaryExecutionInput): Promise<ResearchEvalJudgeCanaryExecutionResult>;
  complete(input: {
    runId: number;
    owner: string;
    execution: ResearchEvalExecutionResult | null;
    prepared: ResearchEvalReadyPreparation | null;
  }): Promise<"progressed" | "completed" | "failed" | "stale" | "lease_lost">;
  renew(runId: number, owner: string, leaseMs: number): Promise<boolean>;
  fail(input: { runId: number; owner: string; category: string }): Promise<boolean>;
}

function defaultDependencies(): ResearchEvalWorkerDependencies {
  return {
    claim: claimResearchEvalRun,
    prepare: prepareResearchEvalExecution,
    execute: executeResearchEvalSeedReplay,
    executeJudge: async (input) => executeResearchEvalJudgeCanary(input),
    complete: completeResearchEvalRun,
    renew: renewResearchEvalLease,
    fail: failResearchEvalRun
  };
}

export async function runOneResearchEval(input: {
  owner: string;
  leaseMs?: number;
  dependencies?: ResearchEvalWorkerDependencies;
}): Promise<"idle" | "progressed" | "completed" | "failed" | "stale" | "lease_lost"> {
  const leaseMs = input.leaseMs ?? 30_000;
  const dependencies = input.dependencies ?? defaultDependencies();
  const run = await dependencies.claim(input.owner, leaseMs);
  if (!run) return "idle";
  let preparationKind: "seed" | "judge_canary" | "product_trace_batch" | null = null;
  let leaseLost = false;
  let renewing = false;
  const timer = setInterval(() => {
    if (renewing || leaseLost) return;
    renewing = true;
    void dependencies.renew(run.id, input.owner, leaseMs)
      .then((ok) => { if (!ok) leaseLost = true; })
      .catch(() => { leaseLost = true; })
      .finally(() => { renewing = false; });
  }, Math.max(1_000, Math.floor(leaseMs / 3)));
  timer.unref();
  try {
    const preparation = await dependencies.prepare({ runId: run.id, owner: input.owner });
    if (preparation?.status === "stale") return "stale";
    if (preparation?.status === "ready" && !await dependencies.renew(run.id, input.owner, leaseMs)) {
      return "lease_lost";
    }
    if (preparation?.status === "ready") {
      preparationKind = preparation.kind === "judge_canary" ? "judge_canary"
        : preparation.kind === "product_trace_batch" ? "product_trace_batch" : "seed";
    }
    const execution = preparation?.status === "ready"
      ? preparation.kind === "judge_canary"
        ? await (dependencies.executeJudge ?? (async () => {
          throw new ResearchEvalJudgeCanaryError("environment_forbidden", "Judge 金丝雀执行器未启用");
        }))({
          datasetHash: preparation.datasetHash,
          caseHash: preparation.caseHash
        })
        : preparation.kind === "product_trace_batch"
          ? await executeResearchEvalProductBatchReplay({
            capability: preparation.capability,
            identity: preparation.identity,
            trace: preparation.trace
          })
        : await dependencies.execute({
          datasetHash: preparation.datasetHash,
          candidateModelAlias: preparation.candidateModelAlias,
          trace: preparation.trace
        })
      : null;
    const prepared = preparation?.status === "ready" ? preparation : null;
    const result = await dependencies.complete({
      runId: run.id,
      owner: input.owner,
      execution,
      prepared
    });
    return leaseLost && result === "completed" ? "lease_lost" : result;
  } catch (error) {
    const category = error instanceof ResearchEvalExecutorError
      ? `${preparationKind === "product_trace_batch" ? "product_batch" : "seed"}_${error.category}`
      : error instanceof ResearchEvalModelError
        ? `seed_${error.category}`
        : error instanceof ResearchEvalJudgeCanaryError
          ? `judge_canary_${error.category}`
        : error instanceof ResearchEvalBudgetError
          ? `budget_${error.category}`
          : "internal_error";
    const failed = await dependencies.fail({ runId: run.id, owner: input.owner, category });
    return failed ? "failed" : "lease_lost";
  } finally {
    clearInterval(timer);
  }
}

export interface ResearchEvalWorkerHeartbeat {
  schemaVersion: 1;
  owner: string;
  pid: number;
  status: "starting" | "idle" | "working" | "stopping" | "error";
  lastResult?: string;
  updatedAt: string;
}

export async function writeResearchEvalHeartbeat(path: string, value: ResearchEvalWorkerHeartbeat): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, destination);
}

export async function runResearchEvalWorker(options: {
  signal?: AbortSignal;
  owner?: string;
  pollMs?: number;
  leaseMs?: number;
  heartbeatPath?: string;
  dependencies?: ResearchEvalWorkerDependencies;
} = {}) {
  const owner = options.owner ?? `${hostname()}:${process.pid}:${randomUUID()}`;
  const pollMs = Math.max(100, options.pollMs ?? Number(process.env.RESEARCH_EVAL_POLL_MS || 1_000));
  const heartbeatPath = options.heartbeatPath ?? process.env.RESEARCH_EVAL_HEARTBEAT_FILE
    ?? "/tmp/research-eval-worker-heartbeat.json";
  const heartbeat = (status: ResearchEvalWorkerHeartbeat["status"], lastResult?: string) => writeResearchEvalHeartbeat(heartbeatPath, {
    schemaVersion: 1,
    owner,
    pid: process.pid,
    status,
    ...(lastResult ? { lastResult } : {}),
    updatedAt: new Date().toISOString()
  });
  await heartbeat("starting");
  while (!options.signal?.aborted) {
    try {
      const result = await runOneResearchEval({ owner, leaseMs: options.leaseMs, dependencies: options.dependencies });
      await heartbeat(result === "idle" ? "idle" : "working", result);
      if (result === "idle") await new Promise<void>((resolvePromise) => {
        const timer = setTimeout(resolvePromise, pollMs);
        options.signal?.addEventListener("abort", () => { clearTimeout(timer); resolvePromise(); }, { once: true });
      });
    } catch {
      await heartbeat("error", "worker_error");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, pollMs));
    }
  }
  await heartbeat("stopping");
}

async function main() {
  if (process.argv.includes("--contract-smoke")) {
    console.log(JSON.stringify({
      ok: true,
      dataset: "research-eval-infrastructure-canary.v1",
      externalProcessing: false,
      candidateCalls: 0,
      judgeCalls: 0
    }));
    return;
  }
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  try { await runResearchEvalWorker({ signal: controller.signal }); }
  finally { await pool.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("research eval worker failed");
    process.exitCode = 1;
  });
}
