import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import {
  RESEARCH_INGESTION_CHECKPOINT_SCHEMA,
  researchContractSource,
  runResearchIngestionContract,
  type ResearchIngestionContractSource
} from "../src/lib/research-ingestion-contract.ts";

const sources = () => [
  researchContractSource({ id: "source-1", text: "# 第一章\n\n第一条可定位证据。", mimeType: "text/markdown" }),
  researchContractSource({ id: "source-2", text: "第二条证据。".repeat(80) }),
  researchContractSource({ id: "source-3", text: "第三条证据。".repeat(120) })
];

function binarySource(id: string, bytes: Buffer, mimeType: ResearchIngestionContractSource["mimeType"]): ResearchIngestionContractSource {
  return { id, bytes, mimeType, sha256: createHash("sha256").update(bytes).digest("hex") };
}

test("暂停 checkpoint 不会自行前进，显式恢复后由新 worker 接管", () => {
  const input = sources();
  const paused = runResearchIngestionContract({
    sources: input,
    workerId: "worker-a",
    maxVisitedSources: 1,
    stopMode: "pause"
  });
  assert.equal(paused.schemaVersion, RESEARCH_INGESTION_CHECKPOINT_SCHEMA);
  assert.equal(paused.state, "paused");
  assert.equal(paused.nextSourceIndex, 1);

  const notResumed = runResearchIngestionContract({ sources: input, checkpoint: paused, workerId: "worker-b" });
  assert.deepEqual(notResumed, paused, "paused checkpoint 必须等待显式 resume");

  const completed = runResearchIngestionContract({
    sources: input,
    checkpoint: paused,
    workerId: "worker-b",
    resumePaused: true
  });
  assert.equal(completed.state, "completed");
  assert.equal(completed.successfulSourceCount, 3);
  assert.equal(completed.visitedSourceCount, 3);
  assert.equal(completed.takeoverCount, 1);
  assert.equal(completed.leaseGeneration, 2);
  assert.deepEqual(completed.transitions, ["claim", "pause", "resume", "claim", "complete"]);
});

test("进程重启从可序列化 checkpoint 接管且不产生重复副作用", () => {
  const input = sources();
  const uninterrupted = runResearchIngestionContract({ sources: input, workerId: "worker-straight" });
  const yielded = runResearchIngestionContract({
    sources: input,
    workerId: "worker-before-crash",
    maxVisitedSources: 2,
    stopMode: "yield"
  });
  assert.equal(yielded.state, "queued");
  const persisted = JSON.parse(JSON.stringify(yielded));
  const resumed = runResearchIngestionContract({
    sources: input,
    checkpoint: persisted,
    workerId: "worker-after-restart"
  });
  assert.equal(resumed.state, "completed");
  assert.equal(resumed.visitedSourceCount, input.length);
  assert.equal(resumed.successfulSourceCount, input.length);
  assert.equal(resumed.outputHash, uninterrupted.outputHash);
  assert.equal(resumed.chunkCount, uninterrupted.chunkCount);
  assert.equal(resumed.processedChars, uninterrupted.processedChars);
  assert.equal(resumed.takeoverCount, 1);
});

test("重复输入按 SHA-256 去重，坏文件隔离后仍继续处理后续来源", () => {
  const first = researchContractSource({ id: "good-1", text: "有效来源甲。".repeat(40) });
  const duplicate = { ...first, id: "good-1-mirror", bytes: Buffer.from(first.bytes) };
  const pdf = binarySource("bad-pdf", Buffer.from("%PDF-1.7\nsynthetic bad fixture\n%%EOF"), "application/pdf");
  const last = researchContractSource({ id: "good-2", text: "有效来源乙。".repeat(40) });
  const result = runResearchIngestionContract({ sources: [first, duplicate, pdf, last], workerId: "worker" });
  assert.equal(result.state, "completed");
  assert.equal(result.visitedSourceCount, 4);
  assert.equal(result.successfulSourceCount, 2);
  assert.equal(result.deduplicatedSourceCount, 1);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]?.sourceId, "bad-pdf");
  assert.equal(result.failures[0]?.category, "unsupported_format");
  assert.ok(result.processedChars > 0);
});

test("取消是幂等终态，后续 worker 不能继续消费 checkpoint", () => {
  const input = sources();
  const cancelled = runResearchIngestionContract({
    sources: input,
    workerId: "worker-a",
    maxVisitedSources: 1,
    stopMode: "cancel"
  });
  assert.equal(cancelled.state, "cancelled");
  const retried = runResearchIngestionContract({ sources: input, checkpoint: cancelled, workerId: "worker-b", resumePaused: true });
  assert.deepEqual(retried, cancelled);
  assert.equal(retried.nextSourceIndex, 1);
});

test("checkpoint 不能套用到不同来源清单", () => {
  const input = sources();
  const checkpoint = runResearchIngestionContract({
    sources: input,
    workerId: "worker-a",
    maxVisitedSources: 1,
    stopMode: "yield"
  });
  assert.throws(
    () => runResearchIngestionContract({ sources: [...input].reverse(), checkpoint, workerId: "worker-b" }),
    /来源清单不匹配/
  );
});
