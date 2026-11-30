import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { RESEARCH_TEXT_PARSER_VERSION } from "../src/lib/research-ingestion-parser.ts";
import { researchIngestionInputHash, type ClaimedResearchIngestion, type ResearchIngestionInput, type ResearchIngestionJobRow } from "../src/lib/research-ingestion-store.ts";
import {
  classifyResearchIngestionFailure,
  runOneResearchIngestionJob,
  writeResearchIngestionHeartbeat,
  type ResearchIngestionWorkerDependencies
} from "../src/lib/research-ingestion-worker.ts";

function fixture(mediaType: string, bytes: Buffer): { claimed: ClaimedResearchIngestion; source: ResearchIngestionInput } {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const parser = {
    id: 7, publicId: "parser", projectId: 1, parserName: "research-text", parserVersion: RESEARCH_TEXT_PARSER_VERSION,
    artifactDigest: "test", configHash: "a".repeat(64), supportedFormats: ["txt", "md"], capabilities: {},
    status: "active", createdBy: 1, createdAt: new Date()
  } as unknown as ResearchIngestionInput["parser"];
  const object = {
    id: 9, publicId: "object", projectId: 1, sha256, byteSize: bytes.length,
    storageProvider: "local", storageBucket: "research", storageKey: `sha256/${sha256.slice(0, 2)}/${sha256}`,
    objectVersion: null, etag: null, originalFilename: mediaType === "application/pdf" ? "bad.pdf" : "good.md",
    mediaType, detectedFormat: mediaType === "application/pdf" ? "pdf" : "markdown", license: null,
    encryptionKeyVersion: null, metadata: null, createdBy: 1, createdAt: new Date(), revokedAt: null, deletedAt: null
  } as unknown as ResearchIngestionInput["object"];
  const job = {
    id: 11, publicId: "job", projectId: 1, corpusId: 2, corpusSourceId: 3, snapshotId: 4, parserVersionId: parser.id,
    status: "running", phase: "verify", version: 2, requestKey: "request",
    inputHash: researchIngestionInputHash({
      objectSha256: sha256, parserVersionId: parser.id, parserVersion: parser.parserVersion, parserConfigHash: parser.configHash
    }),
    attempt: 1, maxAttempts: 5, priority: 0, checkpointVersion: 0, checkpoint: null,
    processedBytes: 0, processedBlocks: 0, processedChunks: 0,
    leaseOwner: "worker", leaseExpiresAt: new Date(Date.now() + 30_000), heartbeatAt: new Date(),
    pauseRequestedAt: null, pauseRequestedBy: null, pauseReason: null,
    cancelRequestedAt: null, cancelRequestedBy: null, cancelReason: null,
    nextAttemptAt: null, errorCode: null, errorMessage: null, deadLetteredAt: null,
    createdBy: 1, startedAt: new Date(), completedAt: null, createdAt: new Date(), updatedAt: new Date()
  } as ResearchIngestionJobRow;
  return { claimed: { job, checkpoint: { schemaVersion: 1 } }, source: { object, parser } };
}

test("worker 完成 UTF-8 Markdown 的 verify→parse→chunk→deferred embedding 检查点", async () => {
  const bytes = Buffer.from("# 标题\n\n第一段。\n\n第二段。", "utf8");
  const { claimed, source } = fixture("text/markdown", bytes);
  let checkpointVersion = 0;
  let completeCheckpoint: Record<string, unknown> | null = null;
  let persistedBlocks = 0;
  let persistedChunks = 0;
  const dependencies: ResearchIngestionWorkerDependencies = {
    claim: async () => claimed,
    load: async () => source,
    readObject: async () => bytes,
    checkpoint: async (input) => {
      assert.equal(input.expectedCheckpointVersion, checkpointVersion);
      checkpointVersion += 1;
      return { state: "running", checkpointVersion };
    },
    persistBlocks: async (input) => {
      persistedBlocks = input.parsed.blocks.length;
      await input.onProgress?.(persistedBlocks);
      return new Map(input.parsed.blocks.map((block) => [block.ordinal, block.ordinal + 100]));
    },
    persistChunks: async (input) => {
      persistedChunks = input.parsed.chunks.length;
      await input.onProgress?.(persistedChunks);
    },
    complete: async (input) => {
      assert.equal(input.expectedCheckpointVersion, checkpointVersion);
      completeCheckpoint = input.checkpoint as Record<string, unknown>;
      return true;
    },
    fail: async () => { throw new Error("成功任务不得进入失败分支"); }
  };
  assert.equal(await runOneResearchIngestionJob({ owner: "worker", dependencies }), "completed");
  assert.equal(persistedBlocks, 3);
  assert.ok(persistedChunks >= 1);
  assert.equal(completeCheckpoint?.embeddingDeferred, true);
  assert.equal(completeCheckpoint?.embeddingReason, "not_configured");
});

test("损坏 PDF 被明确隔离，后续好文件仍可继续摄取", async () => {
  const badBytes = Buffer.from("%PDF-1.7\nfixture", "ascii");
  const goodBytes = Buffer.from("可用文本。", "utf8");
  const bad = fixture("application/pdf", badBytes);
  const good = fixture("text/plain", goodBytes);
  let next = bad.claimed;
  let source = bad.source;
  let failed: { code: string; retryable: boolean } | null = null;
  const dependencies: ResearchIngestionWorkerDependencies = {
    claim: async () => next,
    load: async () => source,
    readObject: async () => source === bad.source ? badBytes : goodBytes,
    checkpoint: async (input) => ({ state: "running", checkpointVersion: input.expectedCheckpointVersion + 1 }),
    persistBlocks: async (input) => new Map(input.parsed.blocks.map((block) => [block.ordinal, block.ordinal + 1])),
    persistChunks: async () => undefined,
    complete: async () => true,
    fail: async (input) => {
      failed = { code: input.errorCode, retryable: input.retryable };
      return "failed";
    }
  };
  assert.equal(await runOneResearchIngestionJob({ owner: "worker", dependencies }), "failed");
  assert.deepEqual(failed, { code: "damaged_pdf", retryable: false });
  next = good.claimed;
  source = good.source;
  assert.equal(await runOneResearchIngestionJob({ owner: "worker", dependencies }), "completed", "一个坏文件不能阻塞队列后续文件");
});

test("pause/cancel 检查点不会被误报为失败或完成", async () => {
  const bytes = Buffer.from("待暂停文本", "utf8");
  const { claimed, source } = fixture("text/plain", bytes);
  let failed = false;
  let completed = false;
  const dependencies: ResearchIngestionWorkerDependencies = {
    claim: async () => claimed,
    load: async () => source,
    readObject: async () => bytes,
    checkpoint: async () => ({ state: "paused", checkpointVersion: 1 }),
    persistBlocks: async () => new Map(), persistChunks: async () => undefined,
    complete: async () => { completed = true; return true; },
    fail: async () => { failed = true; return "failed"; }
  };
  assert.equal(await runOneResearchIngestionJob({ owner: "worker", dependencies }), "paused_or_cancelled");
  assert.equal(failed, false);
  assert.equal(completed, false);
});

test("失败分类区分可重试 I/O 与不可重试契约错误，心跳原子落盘", async (t) => {
  assert.equal(classifyResearchIngestionFailure(Object.assign(new Error("missing"), { code: "ENOENT" })).retryable, true);
  assert.equal(classifyResearchIngestionFailure(new Error("INGESTION_INPUT_HASH_MISMATCH")).retryable, false);
  const directory = await mkdtemp(resolve(tmpdir(), "research-heartbeat-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = resolve(directory, "worker.json");
  await writeResearchIngestionHeartbeat(path, {
    schemaVersion: 1, owner: "worker-a", pid: 123, status: "idle", lastResult: "idle", updatedAt: new Date(0).toISOString()
  });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    schemaVersion: 1, owner: "worker-a", pid: 123, status: "idle", lastResult: "idle", updatedAt: "1970-01-01T00:00:00.000Z"
  });
});
