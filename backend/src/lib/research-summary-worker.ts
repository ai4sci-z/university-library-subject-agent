import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { pool } from "../db/client.js";
import {
  materializeResearchSummary,
  type ResearchSummaryInputChunk
} from "./research-summary-contract.js";
import {
  generateResearchSummary,
  ResearchSummaryModelError,
  type GeneratedResearchSummary
} from "./research-summary-model.js";
import {
  checkpointResearchSummary,
  claimNextResearchSummaryJob,
  completeResearchSummaryJob,
  failResearchSummaryJob,
  findResearchSummaryNode,
  loadResearchSummaryJobInput,
  persistResearchSummaryNode,
  renewResearchSummaryLease,
  RESEARCH_SUMMARY_SKILL_VERSION,
  type ClaimedResearchSummary,
  type PersistedResearchSummaryAnchor,
  type PersistedResearchSummaryInput,
  type ResearchSummaryCheckpoint,
  type ResearchSummaryJobInput,
  type ResearchSummaryNodeRow,
  type ResearchSummarySourceChunk
} from "./research-summary-store.js";
import { estimateResearchTokens } from "./research-token-budget.js";

interface RuntimeAnchor extends PersistedResearchSummaryAnchor {
  quote: string;
}

interface RuntimeNode {
  id: number;
  nodeKey: string;
  outputHash: string;
  summaryText: string;
  anchors: RuntimeAnchor[];
  leafChunkIds: number[];
}

export interface ResearchSummaryWorkerDependencies {
  claim(owner: string, leaseMs: number): Promise<ClaimedResearchSummary | null>;
  load(job: ClaimedResearchSummary["job"]): Promise<ResearchSummaryJobInput>;
  findNode(jobId: number, nodeKey: string): ReturnType<typeof findResearchSummaryNode>;
  persistNode(input: Parameters<typeof persistResearchSummaryNode>[0]): ReturnType<typeof persistResearchSummaryNode>;
  checkpoint(input: Parameters<typeof checkpointResearchSummary>[0]): ReturnType<typeof checkpointResearchSummary>;
  complete(input: Parameters<typeof completeResearchSummaryJob>[0]): ReturnType<typeof completeResearchSummaryJob>;
  renew(jobId: number, owner: string, leaseMs: number): Promise<boolean>;
  fail(input: Parameters<typeof failResearchSummaryJob>[0]): ReturnType<typeof failResearchSummaryJob>;
  generate(input: Parameters<typeof generateResearchSummary>[0]): Promise<GeneratedResearchSummary>;
}

function defaultDependencies(): ResearchSummaryWorkerDependencies {
  return {
    claim: claimNextResearchSummaryJob,
    load: loadResearchSummaryJobInput,
    findNode: findResearchSummaryNode,
    persistNode: persistResearchSummaryNode,
    checkpoint: checkpointResearchSummary,
    complete: completeResearchSummaryJob,
    renew: renewResearchSummaryLease,
    fail: failResearchSummaryJob,
    generate: (input) => generateResearchSummary(input)
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function boundedFanout(environment: NodeJS.ProcessEnv = process.env): number {
  const raw = environment.RESEARCH_SUMMARY_REDUCE_FANOUT?.trim();
  if (!raw) return 64;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 2 || value > 128) throw new Error("SUMMARY_REDUCE_FANOUT_INVALID");
  return value;
}

function reduceCharacterBudget(environment: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(environment.RESEARCH_SUMMARY_MAX_INPUT_CHARACTERS ?? 120_000);
  if (!Number.isInteger(configured) || configured < 1_000 || configured > 1_000_000) {
    throw new Error("SUMMARY_INPUT_CHARACTER_BUDGET_INVALID");
  }
  // 给 JSON 字段、边界标签和固定提示保留至少 20%，避免“正文刚好等于上限”后
  // 被安全包装推过模型层硬预算。
  return Math.max(1_000, Math.floor(configured * 0.75));
}

function reduceBatches(children: RuntimeNode[], fanout: number, characterBudget: number): RuntimeNode[][] {
  const batches: RuntimeNode[][] = [];
  let current: RuntimeNode[] = [];
  let characters = 0;
  for (const child of children) {
    const cost = child.summaryText.length + child.nodeKey.length + 128;
    if (current.length > 0 && (current.length >= fanout || characters + cost > characterBudget)) {
      batches.push(current);
      current = [];
      characters = 0;
    }
    current.push(child);
    characters += cost;
  }
  if (current.length) batches.push(current);
  return batches;
}

function sectionIdentity(sectionPath: unknown): { key: string; title?: string; path: unknown } {
  const path = Array.isArray(sectionPath)
    ? sectionPath.filter((value): value is string => typeof value === "string" && value.trim().length > 0).map((value) => value.trim())
    : [];
  const canonical = path.length ? path : ["__unsectioned__"];
  return {
    key: sha256(stableJson(canonical)),
    ...(path.length ? { title: path.at(-1) } : {}),
    path
  };
}

function nodeKey(value: unknown): string {
  return sha256(stableJson({ schemaVersion: 1, ...value as Record<string, unknown> }));
}

function anchorKey(nodeIdentity: string, anchor: Pick<RuntimeAnchor, "chunkId" | "quoteStart" | "quoteEnd" | "quoteHash">): string {
  return sha256(stableJson({
    nodeIdentity,
    chunkId: anchor.chunkId,
    quoteStart: anchor.quoteStart,
    quoteEnd: anchor.quoteEnd,
    quoteHash: anchor.quoteHash
  }));
}

function uniqueAnchors(nodeIdentity: string, anchors: RuntimeAnchor[]): RuntimeAnchor[] {
  const seen = new Set<string>();
  return anchors.flatMap((anchor) => {
    const identity = `${anchor.chunkId}:${anchor.quoteStart}:${anchor.quoteEnd}:${anchor.quoteHash}`;
    if (seen.has(identity)) return [];
    seen.add(identity);
    return [{ ...anchor, anchorKey: anchorKey(nodeIdentity, anchor), ordinal: 0 }];
  }).sort((left, right) => left.chunkId - right.chunkId
    || left.quoteStart - right.quoteStart
    || left.quoteEnd - right.quoteEnd)
    .map((anchor, ordinal) => ({ ...anchor, ordinal }));
}

function outputHash(input: {
  summary: string;
  keyPoints: string[];
  limitations: string[];
  disagreements: string[];
  anchors: RuntimeAnchor[];
}): string {
  return sha256(stableJson({
    schemaVersion: 1,
    summary: input.summary,
    keyPoints: input.keyPoints,
    limitations: input.limitations,
    disagreements: input.disagreements,
    anchors: input.anchors.map((anchor) => ({
      chunkId: anchor.chunkId,
      quoteStart: anchor.quoteStart,
      quoteEnd: anchor.quoteEnd,
      quoteHash: anchor.quoteHash,
      claimHint: anchor.claimHint
    }))
  }));
}

function runtimeFromPersisted(value: Awaited<ReturnType<typeof findResearchSummaryNode>>, chunksById: Map<number, ResearchSummarySourceChunk>): RuntimeNode | null {
  if (!value?.row.outputHash || !value.row.summaryText || value.row.status !== "building") return null;
  const anchors = value.anchors.flatMap((anchor) => {
    const chunk = chunksById.get(anchor.chunkId);
    if (!chunk) return [];
    const quote = chunk.content.slice(anchor.quoteStart, anchor.quoteEnd);
    if (sha256(quote) !== anchor.quoteHash) return [];
    return [{
      chunkId: anchor.chunkId,
      anchorKey: anchor.anchorKey,
      ordinal: anchor.ordinal,
      quoteStart: anchor.quoteStart,
      quoteEnd: anchor.quoteEnd,
      quoteHash: anchor.quoteHash,
      ...(anchor.claimHint ? { claimHint: anchor.claimHint } : {}),
      quote
    }];
  });
  if (!anchors.length) return null;
  return {
    id: value.row.id,
    nodeKey: value.row.nodeKey,
    outputHash: value.row.outputHash,
    summaryText: value.row.summaryText,
    anchors,
    leafChunkIds: [...new Set(anchors.map((anchor) => anchor.chunkId))].sort((left, right) => left - right)
  };
}

function failure(error: unknown): { code: string; message: string; retryable: boolean } {
  if (error instanceof ResearchSummaryModelError) {
    return { code: error.category, message: error.message, retryable: error.retryable };
  }
  const message = String((error as Error)?.message ?? error ?? "未知摘要错误").slice(0, 4_000);
  if (message === "SUMMARY_LEASE_LOST") return { code: "lease_lost", message, retryable: false };
  if (message.includes("APPROVAL") || message.includes("POLICY") || message.includes("SOURCE_GENERATION")) {
    const safeCode = /^[A-Z0-9_]{1,80}$/.test(message) ? message.toLowerCase() : "summary_policy_invalid";
    return { code: safeCode, message: "研究摘要授权策略或来源解析代已经失效", retryable: false };
  }
  // 数据库/运行时错误可能携带 SQL params、来源正文或环境值；持久化和心跳
  // 只记录固定分类，不把任意 error.message 带进日志、DTO 或运维探针。
  return { code: "internal_error", message: "研究摘要 worker 内部处理失败", retryable: true };
}

async function withLeaseHeartbeat<T>(input: {
  jobId: number;
  owner: string;
  leaseMs: number;
  renew: ResearchSummaryWorkerDependencies["renew"];
  task: () => Promise<T>;
}): Promise<T> {
  let leaseLost = false;
  let renewing = false;
  const interval = setInterval(() => {
    if (renewing || leaseLost) return;
    renewing = true;
    void input.renew(input.jobId, input.owner, input.leaseMs)
      .then((renewed) => { if (!renewed) leaseLost = true; })
      .catch(() => { leaseLost = true; })
      .finally(() => { renewing = false; });
  }, Math.max(1_000, Math.floor(input.leaseMs / 3)));
  interval.unref();
  try {
    const result = await input.task();
    if (leaseLost) throw new Error("SUMMARY_LEASE_LOST");
    return result;
  } finally {
    clearInterval(interval);
  }
}

export async function runOneResearchSummaryJob(input: {
  owner: string;
  leaseMs?: number;
  dependencies?: ResearchSummaryWorkerDependencies;
  reduceFanout?: number;
}): Promise<"idle" | "completed" | "failed" | "lease_lost"> {
  const dependencies = input.dependencies ?? defaultDependencies();
  const leaseMs = input.leaseMs ?? 45_000;
  const claimed = await dependencies.claim(input.owner, leaseMs);
  if (!claimed) return "idle";
  const job = claimed.job;
  let checkpointVersion = job.checkpointVersion;
  let checkpoint: ResearchSummaryCheckpoint = claimed.checkpoint;
  try {
    return await withLeaseHeartbeat<"completed">({
      jobId: job.id,
      owner: input.owner,
      leaseMs,
      renew: dependencies.renew,
      task: async () => {
        const loaded = await dependencies.load(job);
        if (loaded.checkpoint.externalApproval.modelAlias !== job.modelAlias) {
          throw new Error("SUMMARY_EXTERNAL_APPROVAL_STALE");
        }
        const chunksById = new Map(loaded.chunks.map((chunk) => [chunk.id, chunk]));
        const chunksByKey = new Map(loaded.chunks.map((chunk) => [chunk.chunkKey, chunk]));
        const expectedNodeKeys: string[] = [];
        let ordinal = 0;
        const fanout = input.reduceFanout ?? boundedFanout();
        const characterBudget = reduceCharacterBudget();

        const checkpointAfterNode = async (phase: ClaimedResearchSummary["job"]["phase"], key: string) => {
          checkpoint = {
            ...checkpoint,
            completedNodeCount: expectedNodeKeys.length,
            lastNodeKey: key
          };
          const result = await dependencies.checkpoint({
            jobId: job.id,
            owner: input.owner,
            expectedCheckpointVersion: checkpointVersion,
            phase,
            checkpoint,
            leaseMs
          });
          if (result.state !== "running") throw new Error(result.state === "cancelled" ? "SUMMARY_CANCELLED" : "SUMMARY_LEASE_LOST");
          checkpointVersion = result.checkpointVersion;
        };

        const buildNode = async (spec: {
          level: "chunk" | "section" | "document";
          key: string;
          sectionPath?: unknown;
          modelChunks: ResearchSummaryInputChunk[];
          inputs: PersistedResearchSummaryInput[];
          rawChunk?: ResearchSummarySourceChunk;
          children?: RuntimeNode[];
        }): Promise<RuntimeNode> => {
          expectedNodeKeys.push(spec.key);
          const currentOrdinal = ordinal++;
          const persisted = runtimeFromPersisted(await dependencies.findNode(job.id, spec.key), chunksById);
          if (persisted) return persisted;
          // 每次外呼前重新确认 lease。来源/对象撤权会在同一事务取消 job，成员
          // 降权也会让 store 续租失败，避免长文 reduce 循环继续发起新的模型请求。
          if (!await dependencies.renew(job.id, input.owner, leaseMs)) {
            throw new Error("SUMMARY_LEASE_LOST");
          }
          const generated = await dependencies.generate({
            userId: checkpoint.externalApproval.confirmedBy,
            kind: "generic",
            chunks: spec.modelChunks
          });
          const materialized = materializeResearchSummary(spec.modelChunks, generated.output);
          let anchors: RuntimeAnchor[];
          let leafChunkIds: number[];
          if (spec.rawChunk) {
            anchors = materialized.output.anchors.map((anchor) => {
              const chunk = chunksByKey.get(anchor.chunkKey);
              if (!chunk || chunk.id !== spec.rawChunk!.id) throw new Error("SUMMARY_ANCHOR_LINEAGE_INVALID");
              return {
                chunkId: chunk.id,
                anchorKey: "",
                ordinal: 0,
                quoteStart: anchor.startOffset,
                quoteEnd: anchor.endOffset,
                quoteHash: anchor.quoteHash,
                ...(anchor.claimHint ? { claimHint: anchor.claimHint } : {}),
                quote: anchor.quote
              };
            });
            leafChunkIds = [spec.rawChunk.id];
          } else {
            const children = new Map((spec.children ?? []).map((child) => [child.nodeKey, child]));
            anchors = materialized.output.anchors.flatMap((selected) => {
              const child = children.get(selected.chunkKey);
              if (!child) throw new Error("SUMMARY_CHILD_ANCHOR_LINEAGE_INVALID");
              return child.anchors.map((anchor) => ({
                ...anchor,
                ...(selected.claimHint ? { claimHint: selected.claimHint } : {})
              }));
            });
            leafChunkIds = [...new Set((spec.children ?? []).flatMap((child) => child.leafChunkIds))]
              .sort((left, right) => left - right);
          }
          anchors = uniqueAnchors(spec.key, anchors);
          if (!anchors.length) throw new Error("SUMMARY_LEAF_EVIDENCE_MISSING");
          const coveredChunkIds = new Set(anchors.map((anchor) => anchor.chunkId));
          const coverage = leafChunkIds.length ? coveredChunkIds.size / leafChunkIds.length : 0;
          const inputHash = sha256(stableJson({
            schemaVersion: 1,
            modelInputHash: materialized.inputHash,
            inputHashes: spec.inputs.map((item) => item.inputHash),
            promptVersion: job.promptVersion,
            schemaContractVersion: job.schemaContractVersion,
            skillVersion: RESEARCH_SUMMARY_SKILL_VERSION
          }));
          const nodeOutputHash = outputHash({
            summary: materialized.output.summary,
            keyPoints: materialized.output.keyPoints,
            limitations: materialized.output.limitations,
            disagreements: materialized.output.disagreements,
            anchors
          });
          const stored = await dependencies.persistNode({
            jobId: job.id,
            owner: input.owner,
            node: {
              level: spec.level,
              nodeKey: spec.key,
              ordinal: currentOrdinal,
              ...(spec.sectionPath === undefined ? {} : { sectionPath: spec.sectionPath }),
              inputHash,
              outputHash: nodeOutputHash,
              summaryText: materialized.output.summary,
              coverage,
              qualityMetrics: {
                schemaVersion: 1,
                keyPoints: materialized.output.keyPoints,
                limitations: materialized.output.limitations,
                disagreements: materialized.output.disagreements,
                leafChunkIds,
                provenance: generated.provenance
              },
              inputTokenCount: spec.modelChunks.reduce((sum, chunk) => sum + estimateResearchTokens(chunk.text), 0),
              outputTokenCount: estimateResearchTokens(materialized.output.summary)
            },
            inputs: spec.inputs,
            anchors: anchors.map(({ quote: _quote, ...anchor }) => anchor)
          });
          return {
            id: stored.row.id,
            nodeKey: stored.row.nodeKey,
            outputHash: stored.row.outputHash!,
            summaryText: stored.row.summaryText!,
            anchors,
            leafChunkIds
          };
        };

        const chunkNodes: RuntimeNode[] = [];
        for (const chunk of loaded.chunks) {
          const section = sectionIdentity(chunk.sectionPath);
          const key = nodeKey({ level: "chunk", ingestionJobId: job.ingestionJobId, chunkKey: chunk.chunkKey });
          const node = await buildNode({
            level: "chunk",
            key,
            sectionPath: section.path,
            modelChunks: [{
              chunkKey: chunk.chunkKey,
              sectionKey: section.key,
              ...(section.title ? { sectionTitle: section.title } : {}),
              ordinal: chunk.ordinal,
              text: chunk.content
            }],
            inputs: [{ ordinal: 0, inputKind: "chunk", inputChunkId: chunk.id, inputHash: chunk.contentHash }],
            rawChunk: chunk
          });
          chunkNodes.push(node);
          await checkpointAfterNode("chunk", key);
        }

        const reduce = async (spec: {
          level: "section" | "document";
          scopeKey: string;
          sectionPath?: unknown;
          children: RuntimeNode[];
        }): Promise<RuntimeNode> => {
          let children = [...spec.children];
          let round = 0;
          while (true) {
            const reduced: RuntimeNode[] = [];
            for (const batch of reduceBatches(children, fanout, characterBudget)) {
              const key = nodeKey({
                level: spec.level,
                scopeKey: spec.scopeKey,
                round,
                childHashes: batch.map((child) => child.outputHash)
              });
              const modelChunks = batch.map((child, index) => ({
                chunkKey: child.nodeKey,
                sectionKey: spec.scopeKey,
                ordinal: index,
                text: child.summaryText
              }));
              const node = await buildNode({
                level: spec.level,
                key,
                ...(spec.sectionPath === undefined ? {} : { sectionPath: spec.sectionPath }),
                modelChunks,
                inputs: batch.map((child, index) => ({
                  ordinal: index,
                  inputKind: "summary" as const,
                  childSummaryNodeId: child.id,
                  inputHash: child.outputHash
                })),
                children: batch
              });
              reduced.push(node);
              await checkpointAfterNode(spec.level, key);
            }
            if (reduced.length === 1) return reduced[0]!;
            children = reduced;
            round += 1;
          }
        };

        const grouped = new Map<string, { path: unknown; nodes: RuntimeNode[] }>();
        for (let index = 0; index < loaded.chunks.length; index += 1) {
          const identity = sectionIdentity(loaded.chunks[index]!.sectionPath);
          const current = grouped.get(identity.key) ?? { path: identity.path, nodes: [] };
          current.nodes.push(chunkNodes[index]!);
          grouped.set(identity.key, current);
        }
        const sectionNodes: RuntimeNode[] = [];
        // Map 按首个 chunk 出现顺序保留文档章节顺序，不能用 section hash 重排正文。
        for (const [scopeKey, section] of grouped.entries()) {
          sectionNodes.push(await reduce({ level: "section", scopeKey, sectionPath: section.path, children: section.nodes }));
        }
        const documentNode = await reduce({
          level: "document",
          scopeKey: sha256(`document:${job.ingestionJobId}`),
          children: sectionNodes
        });
        const treeHash = sha256(stableJson({
          schemaVersion: 1,
          jobInputHash: job.inputHash,
          rootNodeKey: documentNode.nodeKey,
          rootOutputHash: documentNode.outputHash,
          nodeKeys: [...expectedNodeKeys].sort()
        }));
        const completed = await dependencies.complete({
          jobId: job.id,
          owner: input.owner,
          expectedCheckpointVersion: checkpointVersion,
          expectedNodeKeys,
          treeHash,
          checkpoint: { ...checkpoint, treeHash, completedNodeCount: expectedNodeKeys.length }
        });
        if (!completed) throw new Error("SUMMARY_LEASE_LOST");
        return "completed" as const;
      }
    });
  } catch (error) {
    const classified = failure(error);
    if (classified.code === "lease_lost") return "lease_lost";
    const outcome = await dependencies.fail({
      jobId: job.id,
      owner: input.owner,
      errorCode: classified.code,
      errorMessage: classified.message,
      retryable: classified.retryable
    });
    return outcome === "lease_lost" ? "lease_lost" : "failed";
  }
}

export interface ResearchSummaryWorkerHeartbeat {
  schemaVersion: 1;
  owner: string;
  pid: number;
  status: "starting" | "idle" | "working" | "stopping" | "error";
  lastResult?: string;
  updatedAt: string;
}

export async function writeResearchSummaryHeartbeat(path: string, value: ResearchSummaryWorkerHeartbeat): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, destination);
}

export async function runResearchSummaryWorker(options: {
  signal?: AbortSignal;
  owner?: string;
  pollMs?: number;
  leaseMs?: number;
  heartbeatPath?: string;
  dependencies?: ResearchSummaryWorkerDependencies;
  reduceFanout?: number;
} = {}): Promise<void> {
  const owner = options.owner ?? `${hostname()}:${process.pid}:${randomUUID()}`;
  const configuredPollMs = Number(process.env.RESEARCH_SUMMARY_POLL_MS);
  const pollMs = Math.max(100, options.pollMs ?? (Number.isFinite(configuredPollMs) && configuredPollMs > 0 ? configuredPollMs : 1_000));
  const heartbeatPath = options.heartbeatPath
    ?? process.env.RESEARCH_SUMMARY_HEARTBEAT_FILE
    ?? "/tmp/research-summary-worker-heartbeat.json";
  const heartbeat = async (status: ResearchSummaryWorkerHeartbeat["status"], lastResult?: string) => {
    await writeResearchSummaryHeartbeat(heartbeatPath, {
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
      const result = await runOneResearchSummaryJob({
        owner,
        leaseMs: options.leaseMs,
        dependencies: options.dependencies,
        reduceFanout: options.reduceFanout
      });
      await heartbeat(result === "idle" ? "idle" : "working", result);
      if (result === "idle") {
        await new Promise<void>((resolvePromise) => {
          const timeout = setTimeout(resolvePromise, pollMs);
          options.signal?.addEventListener("abort", () => { clearTimeout(timeout); resolvePromise(); }, { once: true });
        });
      }
    } catch (error) {
      await heartbeat("error", "worker_error");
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
    await runResearchSummaryWorker({ signal: controller.signal });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("research summary worker failed");
    process.exitCode = 1;
  });
}
