import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { GeneratedResearchSummary } from "../src/lib/research-summary-model.ts";
import type {
  ResearchSummaryCheckpoint,
  ResearchSummaryJobInput,
  ResearchSummaryJobRow,
  ResearchSummaryNodeRow
} from "../src/lib/research-summary-store.ts";
import {
  runOneResearchSummaryJob,
  type ResearchSummaryWorkerDependencies
} from "../src/lib/research-summary-worker.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function jobFixture(): ResearchSummaryJobRow {
  return {
    id: 91,
    publicId: "00000000-0000-4000-8000-000000000091",
    projectId: 1,
    corpusId: 2,
    corpusSourceId: 3,
    snapshotId: 4,
    ingestionJobId: 5,
    parserVersionId: 6,
    requestKey: "00000000-0000-4000-8000-000000000092",
    inputHash: hash("job-input"),
    status: "running",
    phase: "chunk",
    version: 2,
    attempt: 1,
    maxAttempts: 3,
    checkpointVersion: 0,
    checkpoint: null,
    leaseOwner: "worker-test",
    leaseExpiresAt: new Date(Date.now() + 45_000),
    heartbeatAt: new Date(),
    nextAttemptAt: null,
    modelAlias: "deepseek-v4-flash",
    modelMode: "model",
    promptVersion: "research-summary-model-json-v1",
    schemaContractVersion: "research-summary-v1",
    skillVersion: "research-summary-worker-v1",
    errorCode: null,
    errorMessage: null,
    createdBy: 121212,
    startedAt: new Date(),
    completedAt: null,
    createdAt: new Date(),
    updatedAt: new Date()
  };
}

const checkpoint: ResearchSummaryCheckpoint = {
  schemaVersion: 1,
  externalApproval: {
    policy: "require_confirmation",
    confirmationVersion: "summary-outbound-v1",
    confirmedBy: 121212,
    confirmedAt: new Date().toISOString(),
    modelAlias: "deepseek-v4-flash"
  }
};

function inputFixture(job: ResearchSummaryJobRow): ResearchSummaryJobInput {
  return {
    job,
    checkpoint,
    chunks: [
      { id: 11, chunkKey: hash("chunk-a"), ordinal: 0, sectionPath: ["第一节"], content: "第一节的唯一原文 A。", contentHash: hash("第一节的唯一原文 A。") },
      { id: 12, chunkKey: hash("chunk-b"), ordinal: 1, sectionPath: ["第一节"], content: "第一节的唯一原文 B。", contentHash: hash("第一节的唯一原文 B。") },
      { id: 13, chunkKey: hash("chunk-c"), ordinal: 2, sectionPath: ["第二节"], content: "第二节的唯一原文 C。", contentHash: hash("第二节的唯一原文 C。") }
    ]
  };
}

function generated(first: { chunkKey: string; text: string }): GeneratedResearchSummary {
  return {
    output: {
      summary: `摘要 ${first.chunkKey.slice(0, 8)}：${first.text}`,
      keyPoints: ["仅依据逐字锚点"],
      limitations: [],
      disagreements: [],
      anchors: [{ chunkKey: first.chunkKey, quote: first.text }]
    },
    provenance: {
      source: "model",
      modelAlias: "deepseek-v4-flash",
      modelMode: "json",
      promptVersion: "research-summary-model-json-v1",
      schemaContractVersion: "research-summary-v1",
      attemptCount: 1,
      inputCharacters: first.text.length,
      sourceCount: 1
    }
  };
}

test("摘要 worker 持久化 chunk→section→document building 树并只在末尾一次性 ready", async () => {
  const job = jobFixture();
  const source = inputFixture(job);
  const nodes = new Map<string, { row: ResearchSummaryNodeRow; anchors: any[] }>();
  let nextNodeId = 100;
  let checkpointVersion = 0;
  let completed = false;
  let claimCount = 0;
  const dependencies: ResearchSummaryWorkerDependencies = {
    claim: async () => claimCount++ === 0 ? { job, checkpoint } : null,
    load: async () => source,
    findNode: async (_jobId, key) => nodes.get(key) ?? null,
    persistNode: async (value) => {
      assert.equal(completed, false, "finalize 前节点必须保持 building");
      assert.ok(value.anchors.length >= 1);
      assert.ok(value.inputs.length >= 1);
      const row = {
        id: nextNodeId++,
        publicId: `00000000-0000-4000-8000-${String(nextNodeId).padStart(12, "0")}`,
        projectId: job.projectId,
        corpusSourceId: job.corpusSourceId,
        snapshotId: job.snapshotId,
        ingestionJobId: job.ingestionJobId,
        summaryJobId: job.id,
        level: value.node.level,
        nodeKey: value.node.nodeKey,
        ordinal: value.node.ordinal,
        sectionPath: value.node.sectionPath ?? null,
        inputHash: value.node.inputHash,
        outputHash: value.node.outputHash,
        summaryText: value.node.summaryText,
        status: "building" as const,
        coverage: value.node.coverage.toFixed(5),
        qualityMetrics: value.node.qualityMetrics,
        inputTokenCount: value.node.inputTokenCount,
        outputTokenCount: value.node.outputTokenCount,
        reusedFromNodeId: null,
        invalidatedAt: null,
        invalidationReason: null,
        createdAt: new Date()
      } satisfies ResearchSummaryNodeRow;
      const anchors = value.anchors.map((anchor, index) => ({
        id: index + 1,
        projectId: job.projectId,
        corpusSourceId: job.corpusSourceId,
        snapshotId: job.snapshotId,
        ingestionJobId: job.ingestionJobId,
        summaryNodeId: row.id,
        chunkId: anchor.chunkId,
        anchorKey: anchor.anchorKey,
        ordinal: anchor.ordinal,
        quoteStart: anchor.quoteStart,
        quoteEnd: anchor.quoteEnd,
        quoteHash: anchor.quoteHash,
        claimHint: anchor.claimHint ?? null,
        createdAt: new Date()
      }));
      const stored = { row, anchors };
      nodes.set(row.nodeKey, stored);
      return stored;
    },
    checkpoint: async (value) => {
      assert.equal(value.expectedCheckpointVersion, checkpointVersion);
      checkpointVersion += 1;
      return { state: "running", checkpointVersion };
    },
    complete: async (value) => {
      assert.equal(value.expectedCheckpointVersion, checkpointVersion);
      assert.equal(new Set(value.expectedNodeKeys).size, nodes.size);
      assert.ok([...nodes.values()].some((node) => node.row.level === "chunk"));
      assert.ok([...nodes.values()].some((node) => node.row.level === "section"));
      assert.equal([...nodes.values()].filter((node) => node.row.level === "document").length, 1);
      completed = true;
      return true;
    },
    renew: async () => true,
    fail: async () => { throw new Error("成功路径不得失败"); },
    generate: async (value) => generated(value.chunks[0]!)
  };

  assert.equal(await runOneResearchSummaryJob({ owner: "worker-test", dependencies, reduceFanout: 2 }), "completed");
  assert.equal(completed, true);
  assert.ok(nodes.size > source.chunks.length, "三层树不能只保存 chunk 节点");
});

test("模型失败不 finalize 半树并由 store 失败路径负责清理", async () => {
  const job = jobFixture();
  let finalized = false;
  let failed = false;
  const dependencies: ResearchSummaryWorkerDependencies = {
    claim: async () => ({ job, checkpoint }),
    load: async () => inputFixture(job),
    findNode: async () => null,
    persistNode: async () => { throw new Error("模型失败前不应持久化节点"); },
    checkpoint: async () => ({ state: "running", checkpointVersion: 1 }),
    complete: async () => { finalized = true; return true; },
    renew: async () => true,
    fail: async (value) => {
      failed = true;
      assert.equal(value.retryable, true);
      return "retry_scheduled";
    },
    generate: async () => {
      throw new (await import("../src/lib/research-summary-model.ts")).ResearchSummaryModelError(
        "server_error", true, "摘要上游暂时不可用", 2
      );
    }
  };
  assert.equal(await runOneResearchSummaryJob({ owner: "worker-test", dependencies }), "failed");
  assert.equal(finalized, false);
  assert.equal(failed, true);
});

test("未知运行时错误不得把来源正文、密钥或 provider body 持久化到失败记录", async () => {
  const job = jobFixture();
  const sensitiveError = "PRIVATE_SOURCE_TEXT sk-live-not-a-real-key provider_raw_body";
  let failCount = 0;
  const dependencies: ResearchSummaryWorkerDependencies = {
    claim: async () => ({ job, checkpoint }),
    load: async () => { throw new Error(sensitiveError); },
    findNode: async () => null,
    persistNode: async () => { throw new Error("不可达"); },
    checkpoint: async () => ({ state: "running", checkpointVersion: 1 }),
    complete: async () => { throw new Error("不可达"); },
    renew: async () => true,
    fail: async (value) => {
      failCount += 1;
      assert.equal(value.errorCode, "internal_error");
      assert.equal(value.errorMessage, "研究摘要 worker 内部处理失败");
      assert.equal(value.retryable, true);
      assert.doesNotMatch(JSON.stringify(value), /PRIVATE_SOURCE_TEXT|sk-live|provider_raw_body/);
      return "retry_scheduled";
    },
    generate: async () => { throw new Error("不可达"); }
  };

  assert.equal(await runOneResearchSummaryJob({ owner: "worker-test", dependencies }), "failed");
  assert.equal(failCount, 1);
});

test("每次模型外呼前续租失败必须停止且不得调用 provider", async () => {
  const job = jobFixture();
  let generateCount = 0;
  const dependencies: ResearchSummaryWorkerDependencies = {
    claim: async () => ({ job, checkpoint }),
    load: async () => inputFixture(job),
    findNode: async () => null,
    persistNode: async () => { throw new Error("不可达"); },
    checkpoint: async () => ({ state: "lease_lost", checkpointVersion: 0 }),
    complete: async () => false,
    renew: async () => false,
    fail: async () => { throw new Error("lease 丢失不得写失败正文"); },
    generate: async () => { generateCount += 1; return generated({ chunkKey: "x", text: "x" }); }
  };
  assert.equal(await runOneResearchSummaryJob({ owner: "worker-test", dependencies }), "lease_lost");
  assert.equal(generateCount, 0);
});
