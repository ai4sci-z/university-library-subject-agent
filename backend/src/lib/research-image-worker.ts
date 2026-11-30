import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { pool } from "../db/client.js";
import {
  observeResearchImage,
  ResearchImageObserverError,
  type GeneratedResearchImageObservations,
  type ResearchImageObserverInput
} from "./research-image-observer.js";
import {
  claimNextResearchImageObservationRun,
  completeResearchImageObservationRun,
  failResearchImageObservationRun,
  loadResearchImageObservationPayload,
  renewResearchImageObservationLease,
  ResearchImageStoreError,
  type ResearchImageObservationRunRow
} from "./research-image-store.js";

export interface ResearchImageWorkerPayload {
  job: ResearchImageObservationRunRow;
  page: Awaited<ReturnType<typeof loadResearchImageObservationPayload>>["page"];
  sanitizedBytes: Buffer;
}

export interface ResearchImageWorkerDependencies {
  claim(owner: string, leaseMs: number): Promise<ResearchImageObservationRunRow | null>;
  load(jobId: number, owner: string): Promise<ResearchImageWorkerPayload>;
  renew(jobId: number, owner: string, leaseMs: number): Promise<boolean>;
  observe(input: ResearchImageObserverInput, authorizeAttempt: () => Promise<boolean>): Promise<GeneratedResearchImageObservations>;
  complete(input: Parameters<typeof completeResearchImageObservationRun>[0]): ReturnType<typeof completeResearchImageObservationRun>;
  fail(input: Parameters<typeof failResearchImageObservationRun>[0]): ReturnType<typeof failResearchImageObservationRun>;
}

function defaultDependencies(): ResearchImageWorkerDependencies {
  return {
    claim: claimNextResearchImageObservationRun,
    load: loadResearchImageObservationPayload,
    renew: renewResearchImageObservationLease,
    observe: (input, authorizeAttempt) => observeResearchImage(input, { dependencies: { authorizeAttempt } }),
    complete: completeResearchImageObservationRun,
    fail: failResearchImageObservationRun
  };
}

function classifyFailure(error: unknown): { code: string; retryable: boolean } {
  if (error instanceof ResearchImageObserverError) {
    return { code: error.category.slice(0, 48), retryable: error.retryable };
  }
  if (error instanceof ResearchImageStoreError) {
    if (["stale", "not_found", "forbidden", "policy", "configuration"].includes(error.category)) {
      return { code: `store_${error.category}`.slice(0, 48), retryable: false };
    }
    return { code: "store_internal", retryable: error.category === "conflict" };
  }
  const message = error instanceof Error ? error.message : "";
  if (message === "IMAGE_LEASE_OR_AUTHORIZATION_LOST") return { code: "authorization_revoked", retryable: false };
  return { code: "internal_error", retryable: true };
}

async function withLeaseHeartbeat<T>(input: {
  jobId: number;
  owner: string;
  leaseMs: number;
  renew: ResearchImageWorkerDependencies["renew"];
  task: (authorizeAttempt: () => Promise<boolean>) => Promise<T>;
}): Promise<T> {
  let leaseLost = false;
  let pendingRenewal: Promise<boolean> | null = null;
  const authorizeAttempt = (): Promise<boolean> => {
    if (leaseLost) return Promise.resolve(false);
    if (pendingRenewal) return pendingRenewal;
    pendingRenewal = input.renew(input.jobId, input.owner, input.leaseMs)
      .then((renewed) => {
        if (!renewed) leaseLost = true;
        return renewed;
      })
      .catch(() => {
        leaseLost = true;
        return false;
      })
      .finally(() => { pendingRenewal = null; });
    return pendingRenewal;
  };
  const interval = setInterval(() => { void authorizeAttempt(); }, Math.max(1_000, Math.floor(input.leaseMs / 3)));
  interval.unref();
  try {
    const result = await input.task(authorizeAttempt);
    if (leaseLost) throw new Error("IMAGE_LEASE_OR_AUTHORIZATION_LOST");
    return result;
  } finally {
    clearInterval(interval);
    const finalRenewal = pendingRenewal as Promise<boolean> | null;
    if (finalRenewal) await finalRenewal.catch(() => undefined);
  }
}

export type ResearchImageWorkerJobResult = "idle" | "completed" | "retry_scheduled" | "failed" | "lease_lost";

export async function runOneResearchImageObservationJob(input: {
  owner: string;
  leaseMs?: number;
  dependencies?: ResearchImageWorkerDependencies;
}): Promise<ResearchImageWorkerJobResult> {
  const dependencies = input.dependencies ?? defaultDependencies();
  const leaseMs = input.leaseMs ?? 60_000;
  const job = await dependencies.claim(input.owner, leaseMs);
  if (!job) return "idle";
  try {
    return await withLeaseHeartbeat({
      jobId: job.id,
      owner: input.owner,
      leaseMs,
      renew: dependencies.renew,
      task: async (authorizeAttempt) => {
        // load() re-locks project membership, current registry config, attachment/page status and
        // immutable object hash immediately before any provider request.
        const payload = await dependencies.load(job.id, input.owner);
        if (payload.job.id !== job.id || payload.job.version !== job.version
          || payload.job.modelAlias !== job.modelAlias || payload.job.modelVersion !== job.modelVersion
          || payload.page.attachmentRef.length < 1) {
          throw new Error("IMAGE_LEASE_OR_AUTHORIZATION_LOST");
        }
        const generated = await dependencies.observe({
          userId: payload.job.confirmedBy,
          page: payload.page,
          sanitizedBytes: Buffer.from(payload.sanitizedBytes),
          capability: payload.job.capability,
          outboundConfirmed: true
        }, authorizeAttempt);
        // A final renewal repeats ACL/hash/config lineage checks after the model returned and before
        // any content reaches observations. complete() then repeats them under the persistence lock.
        if (!await authorizeAttempt()) throw new Error("IMAGE_LEASE_OR_AUTHORIZATION_LOST");
        const completed = await dependencies.complete({
          jobId: job.id,
          owner: input.owner,
          expectedVersion: job.version,
          observations: generated.observations
        });
        if (!completed) throw new Error("IMAGE_LEASE_OR_AUTHORIZATION_LOST");
        return "completed" as const;
      }
    });
  } catch (error) {
    const classified = classifyFailure(error);
    const outcome = await dependencies.fail({
      jobId: job.id,
      owner: input.owner,
      errorCategory: classified.code,
      retryable: classified.retryable
    });
    return outcome;
  }
}

export interface ResearchImageWorkerHeartbeat {
  schemaVersion: 1;
  owner: string;
  pid: number;
  status: "starting" | "idle" | "working" | "stopping" | "error";
  lastResult?: ResearchImageWorkerJobResult | "worker_error";
  updatedAt: string;
}

export async function writeResearchImageWorkerHeartbeat(
  path: string,
  value: ResearchImageWorkerHeartbeat
): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, destination);
}

export async function runResearchImageWorker(options: {
  signal?: AbortSignal;
  owner?: string;
  pollMs?: number;
  leaseMs?: number;
  heartbeatPath?: string;
  dependencies?: ResearchImageWorkerDependencies;
} = {}): Promise<void> {
  const owner = options.owner ?? `${hostname()}:${process.pid}:${randomUUID()}`;
  const configuredPollMs = Number(process.env.RESEARCH_IMAGE_POLL_MS);
  const pollMs = Math.max(100, options.pollMs ?? (Number.isFinite(configuredPollMs) && configuredPollMs > 0
    ? configuredPollMs : 1_000));
  const heartbeatPath = options.heartbeatPath
    ?? process.env.RESEARCH_IMAGE_HEARTBEAT_FILE
    ?? "/tmp/research-image-worker-heartbeat.json";
  const heartbeat = async (status: ResearchImageWorkerHeartbeat["status"], lastResult?: ResearchImageWorkerHeartbeat["lastResult"]) => {
    await writeResearchImageWorkerHeartbeat(heartbeatPath, {
      schemaVersion: 1,
      owner,
      pid: process.pid,
      status,
      ...(lastResult ? { lastResult } : {}),
      updatedAt: new Date().toISOString()
    });
  };
  await heartbeat("starting");
  while (!options.signal?.aborted) {
    try {
      const result = await runOneResearchImageObservationJob({
        owner,
        leaseMs: options.leaseMs,
        dependencies: options.dependencies
      });
      await heartbeat(result === "idle" ? "idle" : "working", result);
      if (result === "idle") {
        await new Promise<void>((resolvePromise) => {
          const timeout = setTimeout(resolvePromise, pollMs);
          options.signal?.addEventListener("abort", () => { clearTimeout(timeout); resolvePromise(); }, { once: true });
        });
      }
    } catch {
      await heartbeat("error", "worker_error");
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, pollMs));
    }
  }
  await heartbeat("stopping");
}

async function main(): Promise<void> {
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  try {
    await runResearchImageWorker({ signal: controller.signal });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("research image worker failed");
    process.exitCode = 1;
  });
}
