import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { pool } from "../db/client.js";
import { parseResearchSourceAsync, RESEARCH_TEXT_PARSER_VERSION, ResearchIngestionParseError } from "./research-ingestion-parser.js";
import {
  checkpointResearchIngestion,
  claimNextResearchIngestionJob,
  completeResearchIngestion,
  failResearchIngestion,
  loadResearchIngestionInput,
  persistResearchParsedBlocks,
  persistResearchSourceChunks,
  recordResearchEmbeddingOutcome,
  recoverPendingResearchIngestionPublications,
  researchIngestionInputHash,
  type ClaimedResearchIngestion,
  type ResearchCheckpointResult,
  type ResearchIngestionCheckpoint,
  type ResearchIngestionInput,
  type ResearchIngestionJobRow
} from "./research-ingestion-store.js";
import { embedAndPersistResearchChunks, resolveResearchEmbeddingConfig } from "./research-embedding.js";
import {
  LocalResearchObjectStore,
  RESEARCH_OBJECT_MIME_TYPES,
  ResearchObjectValidationError,
  type ResearchObjectMimeType
} from "./research-object-store.js";

export interface ResearchIngestionFailure {
  code: string;
  message: string;
  retryable: boolean;
}

export function classifyResearchIngestionFailure(error: unknown): ResearchIngestionFailure {
  if (error instanceof ResearchIngestionParseError) {
    return { code: error.category, message: error.message, retryable: error.retryable };
  }
  if (error instanceof ResearchObjectValidationError) {
    return { code: error.category, message: error.message, retryable: false };
  }
  const value = error as NodeJS.ErrnoException;
  const message = String(value?.message ?? error ?? "未知摄取错误").slice(0, 4_000);
  if (message === "INGESTION_LEASE_LOST") return { code: "lease_lost", message, retryable: false };
  if (message.startsWith("INGESTION_")) {
    const code = message.toLowerCase();
    const retryable = ["ingestion_object_unavailable"].includes(code);
    return { code, message, retryable };
  }
  if (["ENOENT", "EIO", "EMFILE", "ENFILE", "ETIMEDOUT", "ECONNRESET", "PROTOCOL_CONNECTION_LOST"].includes(value?.code ?? "")) {
    return { code: `io_${String(value.code).toLowerCase()}`, message, retryable: true };
  }
  return { code: "internal_error", message, retryable: true };
}

export interface ResearchIngestionWorkerDependencies {
  recoverPublications?(): ReturnType<typeof recoverPendingResearchIngestionPublications>;
  claim(owner: string, leaseMs: number): Promise<ClaimedResearchIngestion | null>;
  load(job: ResearchIngestionJobRow): Promise<ResearchIngestionInput>;
  readObject(storageKey: string): Promise<Buffer>;
  checkpoint(input: {
    jobId: number; owner: string; expectedCheckpointVersion: number; phase: ResearchIngestionJobRow["phase"];
    checkpoint: ResearchIngestionCheckpoint; processedBytes?: number; processedBlocks?: number; processedChunks?: number;
    leaseMs?: number;
  }): Promise<ResearchCheckpointResult>;
  persistBlocks(input: Parameters<typeof persistResearchParsedBlocks>[0]): ReturnType<typeof persistResearchParsedBlocks>;
  persistChunks(input: Parameters<typeof persistResearchSourceChunks>[0]): ReturnType<typeof persistResearchSourceChunks>;
  complete(input: Parameters<typeof completeResearchIngestion>[0]): ReturnType<typeof completeResearchIngestion>;
  embed?(job: ResearchIngestionJobRow): ReturnType<typeof embedAndPersistResearchChunks>;
  recordEmbedding?(input: Parameters<typeof recordResearchEmbeddingOutcome>[0]): ReturnType<typeof recordResearchEmbeddingOutcome>;
  fail(input: Parameters<typeof failResearchIngestion>[0]): ReturnType<typeof failResearchIngestion>;
}

function defaultDependencies(store: LocalResearchObjectStore): ResearchIngestionWorkerDependencies {
  return {
    recoverPublications: () => recoverPendingResearchIngestionPublications({ store }),
    claim: claimNextResearchIngestionJob,
    load: loadResearchIngestionInput,
    readObject: (storageKey) => store.read(storageKey),
    checkpoint: checkpointResearchIngestion,
    persistBlocks: persistResearchParsedBlocks,
    persistChunks: persistResearchSourceChunks,
    complete: completeResearchIngestion,
    embed: (job) => embedAndPersistResearchChunks({
      projectId: job.projectId,
      corpusId: job.corpusId,
      ingestionJobId: job.id,
      limit: 50_000
    }),
    recordEmbedding: recordResearchEmbeddingOutcome,
    fail: failResearchIngestion
  };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertSupportedMediaType(value: string): ResearchObjectMimeType {
  if (!(RESEARCH_OBJECT_MIME_TYPES as readonly string[]).includes(value)) {
    throw new ResearchIngestionParseError("unsupported_format", `不支持的来源媒体类型：${value}`);
  }
  return value as ResearchObjectMimeType;
}

function assertJobInput(job: ResearchIngestionJobRow, input: ResearchIngestionInput, bytes: Buffer): void {
  if (input.object.storageProvider !== "local") throw new Error("INGESTION_STORAGE_PROVIDER_UNAVAILABLE");
  if (bytes.length !== input.object.byteSize) throw new Error("INGESTION_OBJECT_SIZE_MISMATCH");
  if (sha256(bytes) !== input.object.sha256) throw new Error("INGESTION_OBJECT_HASH_MISMATCH");
  if (input.parser.parserVersion !== RESEARCH_TEXT_PARSER_VERSION) throw new Error("INGESTION_PARSER_UNAVAILABLE");
  const expectedInputHash = researchIngestionInputHash({
    objectSha256: input.object.sha256,
    parserVersionId: input.parser.id,
    parserVersion: input.parser.parserVersion,
    parserConfigHash: input.parser.configHash
  });
  if (job.inputHash !== expectedInputHash) throw new Error("INGESTION_INPUT_HASH_MISMATCH");
}

class ResearchIngestionControlStop extends Error {
  constructor(readonly state: "paused" | "cancelled" | "lease_lost") {
    super(`INGESTION_CONTROL_${state.toUpperCase()}`);
  }
}

function requireRunning(result: ResearchCheckpointResult): number {
  if (result.state !== "running") throw new ResearchIngestionControlStop(result.state);
  return result.checkpointVersion;
}

/** Claims and processes at most one source. Every failure is persisted on that source's job;
 * the caller can immediately continue with another file. */
export async function runOneResearchIngestionJob(input: {
  owner: string;
  leaseMs?: number;
  dependencies?: ResearchIngestionWorkerDependencies;
  objectStore?: LocalResearchObjectStore;
}): Promise<"idle" | "completed" | "paused_or_cancelled" | "failed" | "lease_lost"> {
  const leaseMs = input.leaseMs ?? 30_000;
  const dependencies = input.dependencies ?? defaultDependencies(input.objectStore ?? new LocalResearchObjectStore());
  await dependencies.recoverPublications?.();
  const claimed = await dependencies.claim(input.owner, leaseMs);
  if (!claimed) return "idle";
  const { job } = claimed;
  let checkpointVersion = job.checkpointVersion;
  let checkpoint: ResearchIngestionCheckpoint = claimed.checkpoint;
  try {
    const source = await dependencies.load(job);
    const bytes = await dependencies.readObject(source.object.storageKey);
    assertJobInput(job, source, bytes);
    checkpoint = { ...checkpoint, verified: true, lastPhase: "verify" };
    let transition = await dependencies.checkpoint({
      jobId: job.id, owner: input.owner, expectedCheckpointVersion: checkpointVersion,
      phase: "parse", checkpoint, processedBytes: bytes.length, leaseMs
    });
    if (transition.state !== "running") return "paused_or_cancelled";
    checkpointVersion = transition.checkpointVersion;

    const parsed = await parseResearchSourceAsync({ bytes, mimeType: assertSupportedMediaType(source.object.mediaType) });
    checkpoint = {
      ...checkpoint, normalizedTextHash: parsed.normalizedTextHash,
      normalizedCharCount: parsed.normalizedCharCount, lastPhase: "parse"
    };
    transition = await dependencies.checkpoint({
      jobId: job.id, owner: input.owner, expectedCheckpointVersion: checkpointVersion,
      phase: "chunk", checkpoint, leaseMs
    });
    if (transition.state !== "running") return "paused_or_cancelled";
    checkpointVersion = transition.checkpointVersion;

    const blockIds = await dependencies.persistBlocks({
      job, parsed, startOrdinal: checkpoint.processedBlocks ?? 0,
      onProgress: async (processed) => {
        if (processed % 50 !== 0 && processed !== parsed.blocks.length) return;
        checkpoint = { ...checkpoint, processedBlocks: processed, lastPhase: "parse" };
        const result = await dependencies.checkpoint({
          jobId: job.id, owner: input.owner, expectedCheckpointVersion: checkpointVersion,
          phase: "chunk", checkpoint, processedBlocks: processed, leaseMs
        });
        checkpointVersion = requireRunning(result);
      }
    });
    checkpoint = { ...checkpoint, processedBlocks: parsed.blocks.length, lastPhase: "chunk" };
    await dependencies.persistChunks({
      job, parsed, blockIds, startOrdinal: checkpoint.processedChunks ?? 0,
      onProgress: async (processed) => {
        if (processed % 50 !== 0 && processed !== parsed.chunks.length) return;
        checkpoint = { ...checkpoint, processedChunks: processed, lastPhase: "chunk" };
        const result = await dependencies.checkpoint({
          jobId: job.id, owner: input.owner, expectedCheckpointVersion: checkpointVersion,
          phase: "embed", checkpoint, processedBlocks: parsed.blocks.length, processedChunks: processed, leaseMs
        });
        checkpointVersion = requireRunning(result);
      }
    });
    const embeddingConfigured = Boolean(resolveResearchEmbeddingConfig()) && Boolean(dependencies.embed);
    checkpoint = {
      ...checkpoint, processedBlocks: parsed.blocks.length, processedChunks: parsed.chunks.length,
      embeddingDeferred: true, embeddingReason: embeddingConfigured ? "pending" : "not_configured", lastPhase: "embed"
    };
    transition = await dependencies.checkpoint({
      jobId: job.id, owner: input.owner, expectedCheckpointVersion: checkpointVersion,
      phase: "finalize", checkpoint, processedBlocks: parsed.blocks.length, processedChunks: parsed.chunks.length, leaseMs
    });
    if (transition.state !== "running") return "paused_or_cancelled";
    checkpointVersion = transition.checkpointVersion;
    const completed = await dependencies.complete({
      jobId: job.id, owner: input.owner, expectedCheckpointVersion: checkpointVersion, checkpoint
    });
    if (!completed) return "lease_lost";
    if (embeddingConfigured && dependencies.embed && dependencies.recordEmbedding) {
      try {
        const outcome = await dependencies.embed(job);
        await dependencies.recordEmbedding({
          jobId: job.id,
          deferred: outcome.status !== "completed" || outcome.failed > 0,
          ...(outcome.status === "not_configured"
            ? { reason: "not_configured" as const }
            : outcome.failed > 0 ? { reason: "upstream_unavailable" as const } : {}),
          embeddedChunks: outcome.embedded + outcome.skipped,
          failedEmbeddings: outcome.failed,
          model: resolveResearchEmbeddingConfig()?.model,
          modelVersion: resolveResearchEmbeddingConfig()?.modelVersion
        });
      } catch {
        await dependencies.recordEmbedding({
          jobId: job.id,
          deferred: true,
          reason: "upstream_unavailable",
          embeddedChunks: 0,
          failedEmbeddings: parsed.chunks.length
        }).catch(() => false);
      }
    }
    return "completed";
  } catch (error) {
    if (error instanceof ResearchIngestionControlStop) {
      return error.state === "lease_lost" ? "lease_lost" : "paused_or_cancelled";
    }
    const failure = classifyResearchIngestionFailure(error);
    if (failure.code === "lease_lost") return "lease_lost";
    const outcome = await dependencies.fail({
      jobId: job.id, owner: input.owner, errorCode: failure.code,
      errorMessage: failure.message, retryable: failure.retryable
    });
    return outcome === "lease_lost" ? "lease_lost" : "failed";
  }
}

export interface ResearchIngestionWorkerHeartbeat {
  schemaVersion: 1;
  owner: string;
  pid: number;
  status: "starting" | "idle" | "working" | "stopping" | "error";
  lastResult?: string;
  updatedAt: string;
}

export async function writeResearchIngestionHeartbeat(path: string, value: ResearchIngestionWorkerHeartbeat): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, destination);
}

export async function runResearchIngestionWorker(options: {
  signal?: AbortSignal;
  owner?: string;
  pollMs?: number;
  leaseMs?: number;
  heartbeatPath?: string;
  dependencies?: ResearchIngestionWorkerDependencies;
  objectStore?: LocalResearchObjectStore;
} = {}): Promise<void> {
  const owner = options.owner ?? `${hostname()}:${process.pid}:${randomUUID()}`;
  const configuredPollMs = Number(process.env.RESEARCH_INGESTION_POLL_MS);
  const pollMs = Math.max(100, options.pollMs ?? (Number.isFinite(configuredPollMs) && configuredPollMs > 0 ? configuredPollMs : 1_000));
  const heartbeatPath = options.heartbeatPath
    ?? process.env.RESEARCH_INGESTION_HEARTBEAT_FILE
    ?? "/tmp/research-ingestion-worker-heartbeat.json";
  const heartbeat = async (status: ResearchIngestionWorkerHeartbeat["status"], lastResult?: string) => {
    await writeResearchIngestionHeartbeat(heartbeatPath, {
      schemaVersion: 1, owner, pid: process.pid, status, ...(lastResult ? { lastResult } : {}), updatedAt: new Date().toISOString()
    });
  };
  await heartbeat("starting");
  while (!options.signal?.aborted) {
    await heartbeat("working");
    try {
      const result = await runOneResearchIngestionJob({
        owner, leaseMs: options.leaseMs, dependencies: options.dependencies, objectStore: options.objectStore
      });
      await heartbeat(result === "idle" ? "idle" : "working", result);
      if (result === "idle") {
        await new Promise<void>((resolvePromise) => {
          const timeout = setTimeout(resolvePromise, pollMs);
          options.signal?.addEventListener("abort", () => { clearTimeout(timeout); resolvePromise(); }, { once: true });
        });
      }
    } catch (error) {
      await heartbeat("error", String((error as Error)?.message ?? error).slice(0, 500));
      await new Promise((resolvePromise) => setTimeout(resolvePromise, pollMs));
    }
  }
  await heartbeat("stopping");
}

async function main(): Promise<void> {
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  try {
    await runResearchIngestionWorker({ signal: controller.signal });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("research ingestion worker failed", error);
    process.exitCode = 1;
  });
}
