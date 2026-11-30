import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { pool } from "../db/client.js";
import {
  beginResearchRevisionReview,
  claimNextResearchRevisionJob,
  completeResearchRevisionReview,
  failResearchRevisionJob,
  loadResearchRevisionJobInput,
  renewResearchRevisionLease,
  type ResearchRevisionJobInput,
  type ResearchRevisionJobRow
} from "./research-revision-store.js";
import {
  buildResearchRevisionJsonRequest,
  generateResearchRevisionPatchSet,
  RESEARCH_REVISION_GENERATOR_PROMPT_VERSION,
  RESEARCH_REVISION_PROCESSING_POLICY_VERSION,
  RESEARCH_REVISION_REVIEWER_PROMPT_VERSION,
  ResearchRevisionModelError,
  reviewResearchRevisionPatchSet,
  validateResearchRevisionModelAvailability,
  type GeneratedResearchRevisionPatchSet,
  type ReviewedResearchRevisionPatchSet
} from "./research-revision-model.js";
import { RESEARCH_REVISION_RUBRIC_VERSION, RESEARCH_REVISION_SCHEMA_VERSION } from "./research-revision-contract.js";

export interface ResearchRevisionWorkerDependencies {
  claim(owner: string, leaseMs: number): Promise<ResearchRevisionJobRow | null>;
  load(job: ResearchRevisionJobRow): Promise<ResearchRevisionJobInput>;
  beginReview(input: { jobId: number; owner: string }): Promise<boolean>;
  complete(input: Parameters<typeof completeResearchRevisionReview>[0]): Promise<boolean>;
  renew(jobId: number, owner: string, leaseMs: number): Promise<boolean>;
  fail(input: Parameters<typeof failResearchRevisionJob>[0]): ReturnType<typeof failResearchRevisionJob>;
  generate(input: Parameters<typeof generateResearchRevisionPatchSet>[0]): Promise<GeneratedResearchRevisionPatchSet>;
  review(input: Parameters<typeof reviewResearchRevisionPatchSet>[0]): Promise<ReviewedResearchRevisionPatchSet>;
}

function defaultDependencies(): ResearchRevisionWorkerDependencies {
  const { config } = validateResearchRevisionModelAvailability();
  return {
    claim: claimNextResearchRevisionJob,
    load: loadResearchRevisionJobInput,
    beginReview: beginResearchRevisionReview,
    complete: completeResearchRevisionReview,
    renew: renewResearchRevisionLease,
    fail: failResearchRevisionJob,
    generate: (input) => generateResearchRevisionPatchSet(input, { config }),
    review: (input) => reviewResearchRevisionPatchSet(input, { config })
  };
}

function failure(error: unknown): { category: string; retryable: boolean } {
  if (error instanceof ResearchRevisionModelError) {
    // The model adapter has already consumed its bounded retry budget. Re-queuing the
    // durable job would multiply calls (adapter attempts × job attempts) and repeat cost.
    return { category: String(error.category).slice(0, 64), retryable: false };
  }
  const marker = String((error as Error)?.message ?? "");
  if (marker === "REVISION_LEASE_LOST") return { category: "lease_lost", retryable: false };
  if (marker.includes("stale") || marker.includes("撤权") || marker.includes("归档") || marker.includes("变化")) {
    return { category: "lineage_invalid", retryable: false };
  }
  return { category: "internal_error", retryable: true };
}

function assertFrozenResearchRevisionContract(job: ResearchRevisionJobRow): void {
  if (job.generatorPromptVersion !== RESEARCH_REVISION_GENERATOR_PROMPT_VERSION
    || job.reviewerPromptVersion !== RESEARCH_REVISION_REVIEWER_PROMPT_VERSION
    || job.schemaContractVersion !== RESEARCH_REVISION_SCHEMA_VERSION
    || job.rubricVersion !== RESEARCH_REVISION_RUBRIC_VERSION
    || job.processingPolicyVersion !== RESEARCH_REVISION_PROCESSING_POLICY_VERSION) {
    throw new ResearchRevisionModelError("configuration", false, "研究修订作业使用的冻结模型契约已过期，请基于当前版本新建任务");
  }
}

async function withLease<T>(input: {
  jobId: number;
  owner: string;
  leaseMs: number;
  renew: ResearchRevisionWorkerDependencies["renew"];
  task: () => Promise<T>;
}): Promise<T> {
  let lost = false;
  let renewing = false;
  const timer = setInterval(() => {
    if (lost || renewing) return;
    renewing = true;
    void input.renew(input.jobId, input.owner, input.leaseMs)
      .then((ok) => { if (!ok) lost = true; })
      .catch(() => { lost = true; })
      .finally(() => { renewing = false; });
  }, Math.max(1_000, Math.floor(input.leaseMs / 3)));
  timer.unref();
  try {
    const result = await input.task();
    if (lost) throw new Error("REVISION_LEASE_LOST");
    return result;
  } finally {
    clearInterval(timer);
  }
}

export async function runOneResearchRevisionJob(input: {
  owner: string;
  leaseMs?: number;
  dependencies?: ResearchRevisionWorkerDependencies;
}): Promise<"idle" | "completed" | "failed" | "lease_lost"> {
  const dependencies = input.dependencies ?? defaultDependencies();
  const leaseMs = input.leaseMs ?? 60_000;
  const job = await dependencies.claim(input.owner, leaseMs);
  if (!job) return "idle";
  try {
    return await withLease({
      jobId: job.id,
      owner: input.owner,
      leaseMs,
      renew: dependencies.renew,
      task: async () => {
        assertFrozenResearchRevisionContract(job);
        const loaded = await dependencies.load(job);
        const evidence = loaded.evidence.map((entry) => ({
          evidenceKey: entry.evidenceKey,
          evidenceKind: entry.evidenceKind,
          supportType: entry.supportType,
          locator: entry.locator,
          excerpt: entry.excerpt
        }));
        const generated = await dependencies.generate({
          userId: job.confirmedBy,
          objective: job.objective,
          baseSection: loaded.baseSection,
          evidence
        });
        if (generated.provenance.modelAlias !== job.generatorModelAlias
          || generated.provenance.promptVersion !== job.generatorPromptVersion
          || generated.provenance.schemaContractVersion !== job.schemaContractVersion) {
          throw new ResearchRevisionModelError("configuration", false, "生成模型配置与持久作业契约不一致");
        }
        if (!await dependencies.beginReview({ jobId: job.id, owner: input.owner })) {
          throw new Error("REVISION_LEASE_LOST");
        }
        // 评审模型只收到服务端物化、严格验证后的补丁；生成器原始响应不会跨阶段传递。
        const refreshed = await dependencies.load({ ...job, phase: "review" });
        const reviewed = await dependencies.review({
          userId: job.confirmedBy,
          objective: job.objective,
          baseSection: refreshed.baseSection,
          evidence: refreshed.evidence.map((entry) => ({
            evidenceKey: entry.evidenceKey,
            evidenceKind: entry.evidenceKind,
            supportType: entry.supportType,
            locator: entry.locator,
            excerpt: entry.excerpt
          })),
          patchSet: generated.patchSet
        });
        if (reviewed.provenance.modelAlias !== job.reviewerModelAlias
          || reviewed.provenance.promptVersion !== job.reviewerPromptVersion
          || reviewed.provenance.schemaContractVersion !== job.schemaContractVersion
          || reviewed.provenance.rubricVersion !== job.rubricVersion) {
          throw new ResearchRevisionModelError("configuration", false, "评审模型配置与持久作业契约不一致");
        }
        if (generated.usage.costMicros + reviewed.usage.costMicros > job.maxCostMicros) {
          throw new ResearchRevisionModelError("cost_budget", false, "生成与独立评审的合计成本超过作业预算");
        }
        const completed = await dependencies.complete({
          jobId: job.id,
          owner: input.owner,
          patchSet: generated.patchSet,
          review: reviewed.review,
          generatorUsage: generated.usage,
          reviewerUsage: reviewed.usage
        });
        if (!completed) throw new Error("REVISION_LEASE_LOST");
        return "completed" as const;
      }
    });
  } catch (error) {
    const classified = failure(error);
    if (classified.category === "lease_lost") return "lease_lost";
    const result = await dependencies.fail({
      jobId: job.id,
      owner: input.owner,
      category: classified.category,
      retryable: classified.retryable
    });
    return result === "lease_lost" ? "lease_lost" : "failed";
  }
}

export interface ResearchRevisionWorkerHeartbeat {
  schemaVersion: 1;
  owner: string;
  pid: number;
  status: "starting" | "idle" | "working" | "stopping" | "error";
  lastResult?: string;
  updatedAt: string;
}

export async function writeResearchRevisionHeartbeat(path: string, value: ResearchRevisionWorkerHeartbeat): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, destination);
}

export async function runResearchRevisionWorker(options: {
  signal?: AbortSignal;
  owner?: string;
  pollMs?: number;
  leaseMs?: number;
  heartbeatPath?: string;
  dependencies?: ResearchRevisionWorkerDependencies;
} = {}): Promise<void> {
  const owner = options.owner ?? `${hostname()}:${process.pid}:${randomUUID()}`;
  const pollMs = Math.max(100, options.pollMs ?? Number(process.env.RESEARCH_REVISION_POLL_MS || 1_000));
  const heartbeatPath = options.heartbeatPath ?? process.env.RESEARCH_REVISION_HEARTBEAT_FILE
    ?? "/tmp/research-revision-worker-heartbeat.json";
  const heartbeat = (status: ResearchRevisionWorkerHeartbeat["status"], lastResult?: string) =>
    writeResearchRevisionHeartbeat(heartbeatPath, {
      schemaVersion: 1, owner, pid: process.pid, status, ...(lastResult ? { lastResult } : {}), updatedAt: new Date().toISOString()
    });
  await heartbeat("starting");
  while (!options.signal?.aborted) {
    try {
      const result = await runOneResearchRevisionJob({ owner, leaseMs: options.leaseMs, dependencies: options.dependencies });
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

async function main(): Promise<void> {
  if (process.argv.includes("--contract-smoke")) {
    const availability = validateResearchRevisionModelAvailability();
    const aliases = [availability.generator, availability.reviewer]
      .map((model) => ({ id: model.modelAlias, provider: model.provider, available: true }));
    const request = buildResearchRevisionJsonRequest({
      model: "release-contract-smoke",
      messages: [{ role: "user", content: "contract-smoke" }],
      maxTokens: 512
    }) as Record<string, unknown>;
    console.log(JSON.stringify({
      ok: true,
      aliases,
      responseFormat: (request.response_format as { type?: string } | undefined)?.type,
      toolCallsEnabled: ["tools", "tool_choice", "functions", "function_call"].some((key) => key in request)
    }));
    return;
  }
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  try { await runResearchRevisionWorker({ signal: controller.signal }); }
  finally { await pool.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("research revision worker failed");
    process.exitCode = 1;
  });
}
