import { createHash } from "node:crypto";
import { parseResearchSource, ResearchIngestionParseError } from "./research-ingestion-parser.js";
import type { ResearchObjectMimeType } from "./research-object-store.js";

export const RESEARCH_INGESTION_CHECKPOINT_SCHEMA = "research-ingestion-checkpoint.v1";

export interface ResearchIngestionContractSource {
  id: string;
  sha256: string;
  bytes: Buffer;
  mimeType: ResearchObjectMimeType;
}

export type ResearchIngestionContractState = "queued" | "running" | "paused" | "completed" | "cancelled";

export interface ResearchIngestionContractFailure {
  sourceId: string;
  sha256: string;
  category: "hash_mismatch" | "unsupported_format" | "invalid_utf8" | "invalid_text" | "unexpected";
  retryable: boolean;
  message: string;
}

export interface ResearchIngestionContractCheckpoint {
  schemaVersion: typeof RESEARCH_INGESTION_CHECKPOINT_SCHEMA;
  sourceManifestHash: string;
  state: ResearchIngestionContractState;
  nextSourceIndex: number;
  visitedSourceCount: number;
  successfulSourceCount: number;
  deduplicatedSourceCount: number;
  processedChars: number;
  chunkCount: number;
  outputHash: string;
  seenInputHashes: string[];
  failures: ResearchIngestionContractFailure[];
  lastWorkerId: string | null;
  leaseGeneration: number;
  takeoverCount: number;
  transitions: Array<"claim" | "yield" | "pause" | "resume" | "cancel" | "complete">;
}

export interface ResearchIngestionContractRunOptions {
  sources: readonly ResearchIngestionContractSource[];
  checkpoint?: ResearchIngestionContractCheckpoint;
  workerId: string;
  resumePaused?: boolean;
  maxVisitedSources?: number;
  stopMode?: "yield" | "pause" | "cancel";
  chunkTargetChars?: number;
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sourceManifestHash(sources: readonly ResearchIngestionContractSource[]): string {
  const hash = createHash("sha256");
  for (const source of sources) hash.update(source.id).update("\0").update(source.sha256).update("\n");
  return hash.digest("hex");
}

function initialCheckpoint(sources: readonly ResearchIngestionContractSource[]): ResearchIngestionContractCheckpoint {
  return {
    schemaVersion: RESEARCH_INGESTION_CHECKPOINT_SCHEMA,
    sourceManifestHash: sourceManifestHash(sources),
    state: "queued",
    nextSourceIndex: 0,
    visitedSourceCount: 0,
    successfulSourceCount: 0,
    deduplicatedSourceCount: 0,
    processedChars: 0,
    chunkCount: 0,
    outputHash: sha256(""),
    seenInputHashes: [],
    failures: [],
    lastWorkerId: null,
    leaseGeneration: 0,
    takeoverCount: 0,
    transitions: []
  };
}

function cloneCheckpoint(checkpoint: ResearchIngestionContractCheckpoint): ResearchIngestionContractCheckpoint {
  return {
    ...checkpoint,
    seenInputHashes: [...checkpoint.seenInputHashes],
    failures: checkpoint.failures.map((failure) => ({ ...failure })),
    transitions: [...checkpoint.transitions]
  };
}

function assertCheckpoint(
  checkpoint: ResearchIngestionContractCheckpoint,
  sources: readonly ResearchIngestionContractSource[]
): void {
  if (checkpoint.schemaVersion !== RESEARCH_INGESTION_CHECKPOINT_SCHEMA) throw new Error("checkpoint schema version 不受支持");
  if (checkpoint.sourceManifestHash !== sourceManifestHash(sources)) throw new Error("checkpoint 与当前来源清单不匹配");
  if (!Number.isSafeInteger(checkpoint.nextSourceIndex) || checkpoint.nextSourceIndex < 0 || checkpoint.nextSourceIndex > sources.length) {
    throw new Error("checkpoint nextSourceIndex 越界");
  }
  if (!/^[0-9a-f]{64}$/.test(checkpoint.outputHash)) throw new Error("checkpoint outputHash 非法");
}

function sanitizedFailure(source: ResearchIngestionContractSource, error: unknown): ResearchIngestionContractFailure {
  if (error instanceof ResearchIngestionParseError) {
    return {
      sourceId: source.id,
      sha256: source.sha256,
      category: error.category,
      retryable: error.retryable,
      message: error.message.replace(/[\u0000-\u001f]/g, " ").slice(0, 200)
    };
  }
  return {
    sourceId: source.id,
    sha256: source.sha256,
    category: "unexpected",
    retryable: false,
    message: "摄取出现未分类错误"
  };
}

function nextOutputHash(current: string, sourceHash: string, parsedHash: string, chunkHashes: readonly string[]): string {
  const hash = createHash("sha256").update(current).update("\n").update(sourceHash).update("\n").update(parsedHash);
  for (const chunkHash of chunkHashes) hash.update("\n").update(chunkHash);
  return hash.digest("hex");
}

/**
 * 可序列化、无数据库副作用的恢复契约执行器。
 * 每访问一个来源就推进 checkpoint；坏文件被隔离，重复 hash 不再解析，cancel 为终态。
 */
export function runResearchIngestionContract(options: ResearchIngestionContractRunOptions): ResearchIngestionContractCheckpoint {
  if (!options.workerId.trim()) throw new Error("workerId 不能为空");
  if (options.maxVisitedSources !== undefined && (!Number.isSafeInteger(options.maxVisitedSources) || options.maxVisitedSources < 1)) {
    throw new Error("maxVisitedSources 必须为正整数");
  }
  const checkpoint = cloneCheckpoint(options.checkpoint ?? initialCheckpoint(options.sources));
  assertCheckpoint(checkpoint, options.sources);
  if (checkpoint.state === "completed" || checkpoint.state === "cancelled") return checkpoint;
  if (checkpoint.state === "paused" && !options.resumePaused) return checkpoint;

  const changedWorker = checkpoint.lastWorkerId !== null && checkpoint.lastWorkerId !== options.workerId;
  if (checkpoint.state === "paused") checkpoint.transitions.push("resume");
  checkpoint.state = "running";
  checkpoint.leaseGeneration += 1;
  if (changedWorker) checkpoint.takeoverCount += 1;
  checkpoint.lastWorkerId = options.workerId;
  checkpoint.transitions.push("claim");

  const seenHashes = new Set(checkpoint.seenInputHashes);
  let visitedThisRun = 0;
  while (checkpoint.nextSourceIndex < options.sources.length) {
    const source = options.sources[checkpoint.nextSourceIndex]!;
    checkpoint.nextSourceIndex += 1;
    checkpoint.visitedSourceCount += 1;
    visitedThisRun += 1;

    if (seenHashes.has(source.sha256)) {
      checkpoint.deduplicatedSourceCount += 1;
    } else {
      seenHashes.add(source.sha256);
      checkpoint.seenInputHashes.push(source.sha256);
      const actualHash = sha256(source.bytes);
      if (actualHash !== source.sha256) {
        checkpoint.failures.push({
          sourceId: source.id,
          sha256: source.sha256,
          category: "hash_mismatch",
          retryable: false,
          message: "来源内容与声明的 SHA-256 不一致"
        });
      } else {
        try {
          const parsed = parseResearchSource({
            bytes: source.bytes,
            mimeType: source.mimeType,
            chunkTargetChars: options.chunkTargetChars
          });
          checkpoint.successfulSourceCount += 1;
          checkpoint.processedChars += parsed.normalizedCharCount;
          checkpoint.chunkCount += parsed.chunks.length;
          checkpoint.outputHash = nextOutputHash(
            checkpoint.outputHash,
            source.sha256,
            parsed.normalizedTextHash,
            parsed.chunks.map((chunk) => chunk.contentHash)
          );
        } catch (error) {
          checkpoint.failures.push(sanitizedFailure(source, error));
        }
      }
    }

    if (options.maxVisitedSources !== undefined && visitedThisRun >= options.maxVisitedSources && checkpoint.nextSourceIndex < options.sources.length) {
      const mode = options.stopMode ?? "yield";
      if (mode === "pause") {
        checkpoint.state = "paused";
        checkpoint.transitions.push("pause");
      } else if (mode === "cancel") {
        checkpoint.state = "cancelled";
        checkpoint.transitions.push("cancel");
      } else {
        checkpoint.state = "queued";
        checkpoint.transitions.push("yield");
      }
      return checkpoint;
    }
  }

  checkpoint.state = "completed";
  checkpoint.transitions.push("complete");
  return checkpoint;
}

export function researchContractSource(input: {
  id: string;
  text: string;
  mimeType?: "text/plain" | "text/markdown";
}): ResearchIngestionContractSource {
  const bytes = Buffer.from(input.text, "utf8");
  return { id: input.id, bytes, sha256: sha256(bytes), mimeType: input.mimeType ?? "text/plain" };
}
