import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  researchChunkEmbeddings,
  researchCorpusSourceHeads,
  researchCorpusSources,
  researchIngestionJobs,
  researchProjects,
  researchSourceObjects,
  researchSourceChunks
} from "../db/schema.js";

const SILICONFLOW_DEFAULT_BASE = "https://api.siliconflow.cn/v1";
const SILICONFLOW_DEFAULT_MODEL = "BAAI/bge-m3";
const DEFAULT_BATCH_SIZE = 32;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const VECTOR_SCAN_BATCH = 2_000;
const MAX_EMBEDDING_DIMENSIONS = 65_536;

export type ResearchEmbeddingErrorCategory =
  | "not_configured"
  | "rate_limit"
  | "server_error"
  | "timeout"
  | "network"
  | "auth"
  | "quota"
  | "bad_request"
  | "bad_response";

const SAFE_ERROR_MESSAGES: Record<ResearchEmbeddingErrorCategory, string> = {
  not_configured: "科研语料向量服务尚未配置",
  rate_limit: "科研语料向量服务暂时限流",
  server_error: "科研语料向量服务暂时不可用",
  timeout: "科研语料向量请求超时",
  network: "科研语料向量服务网络不可达",
  auth: "科研语料向量服务认证失败",
  quota: "科研语料向量服务额度不足",
  bad_request: "科研语料向量请求不符合服务约束",
  bad_response: "科研语料向量服务返回了无效响应"
};

export class ResearchEmbeddingError extends Error {
  constructor(
    public readonly category: ResearchEmbeddingErrorCategory,
    public readonly retryable: boolean,
    public readonly status?: number,
    public readonly retryAfterMs?: number
  ) {
    super(SAFE_ERROR_MESSAGES[category]);
    this.name = "ResearchEmbeddingError";
  }
}

export interface ResearchEmbeddingConfig {
  provider: "siliconflow" | "openai-compatible";
  baseUrl: string;
  apiKey: string;
  model: string;
  modelVersion: string;
  batchSize: number;
  timeoutMs: number;
  maxAttempts: number;
}

function configuredValue(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  if (!normalized || normalized.startsWith("<") || /^(changeme|placeholder|none|null)$/i.test(normalized)) return undefined;
  return normalized;
}

function boundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function normalizedBaseUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) return null;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** 显式向量通道不借用其他通道凭据；未选择时保留 SiliconFlow / LLM_* 优先级。 */
export function resolveResearchEmbeddingConfig(environment: NodeJS.ProcessEnv = process.env): ResearchEmbeddingConfig | null {
  const dedicated = Boolean(environment.RESEARCH_EMBED_BASE_URL?.trim() || environment.RESEARCH_EMBED_API_KEY?.trim());
  const siliconflowKey = configuredValue(environment.SILICONFLOW_API_KEY);
  const fallbackKey = configuredValue(environment.LLM_API_KEY);
  const apiKey = dedicated ? configuredValue(environment.RESEARCH_EMBED_API_KEY) : siliconflowKey ?? fallbackKey;
  if (!apiKey) return null;
  const provider = !dedicated && siliconflowKey ? "siliconflow" as const : "openai-compatible" as const;
  const rawBase = dedicated ? configuredValue(environment.RESEARCH_EMBED_BASE_URL) : siliconflowKey
    ? configuredValue(environment.SILICONFLOW_BASE_URL) ?? SILICONFLOW_DEFAULT_BASE
    : configuredValue(environment.LLM_BASE_URL);
  const model = dedicated
    ? configuredValue(environment.RESEARCH_EMBED_MODEL)
    : configuredValue(environment.RESEARCH_EMBED_MODEL)
      ?? configuredValue(environment.LLM_EMBED_MODEL)
      ?? (siliconflowKey ? SILICONFLOW_DEFAULT_MODEL : undefined);
  if (!rawBase || !model) return null;
  const baseUrl = normalizedBaseUrl(rawBase);
  if (!baseUrl) return null;
  return {
    provider,
    baseUrl,
    apiKey,
    model,
    modelVersion: configuredValue(environment.RESEARCH_EMBED_MODEL_VERSION) ?? model,
    batchSize: boundedInteger(environment.RESEARCH_EMBED_BATCH_SIZE, DEFAULT_BATCH_SIZE, 1, 128),
    timeoutMs: boundedInteger(environment.RESEARCH_EMBED_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 1_000, 180_000),
    maxAttempts: boundedInteger(environment.RESEARCH_EMBED_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS, 1, 5)
  };
}

export function researchEmbeddingSpaceHash(config: ResearchEmbeddingConfig): string {
  const baseUrl = normalizedBaseUrl(config.baseUrl);
  if (!baseUrl) throw new ResearchEmbeddingError("bad_request", false);
  return createHash("sha256").update(JSON.stringify([
    config.provider, baseUrl, config.model, config.modelVersion
  ])).digest("hex");
}

export interface ResearchEmbeddingDependencies {
  fetch?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
}

export interface ResearchEmbeddingResult {
  vectors: number[][];
  dimensions: number;
  provider: ResearchEmbeddingConfig["provider"];
  model: string;
  modelVersion: string;
  attempts: number;
}

function endpoint(config: ResearchEmbeddingConfig): string {
  return config.baseUrl.endsWith("/embeddings") ? config.baseUrl : `${config.baseUrl}/embeddings`;
}

function httpError(response: Response): ResearchEmbeddingError {
  const status = response.status;
  const retryAfterSeconds = Number(response.headers.get("retry-after"));
  const retryAfterMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
    ? Math.min(30_000, retryAfterSeconds * 1_000)
    : undefined;
  if (status === 429) return new ResearchEmbeddingError("rate_limit", true, status, retryAfterMs);
  if (status >= 500) return new ResearchEmbeddingError("server_error", true, status, retryAfterMs);
  if (status === 408) return new ResearchEmbeddingError("timeout", true, status, retryAfterMs);
  if (status === 401 || status === 403) return new ResearchEmbeddingError("auth", false, status);
  if (status === 402) return new ResearchEmbeddingError("quota", false, status);
  return new ResearchEmbeddingError("bad_request", false, status);
}

function thrownError(error: unknown): ResearchEmbeddingError {
  if (error instanceof ResearchEmbeddingError) return error;
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : "";
  if (name === "AbortError" || /timeout|timed out/i.test(message)) return new ResearchEmbeddingError("timeout", true);
  return new ResearchEmbeddingError("network", true);
}

export function isValidResearchEmbedding(value: unknown, dimensions?: number): value is number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_EMBEDDING_DIMENSIONS
    || (dimensions !== undefined && value.length !== dimensions)) return false;
  let nonzero = false;
  for (const component of value) {
    if (typeof component !== "number" || !Number.isFinite(component)) return false;
    if (component !== 0) nonzero = true;
  }
  return nonzero;
}

function validateEmbeddingPayload(payload: unknown, expectedCount: number, expectedDimension?: number): { vectors: number[][]; dimension: number } {
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { data?: unknown }).data)) {
    throw new ResearchEmbeddingError("bad_response", false);
  }
  const data = (payload as { data: unknown[] }).data;
  if (data.length !== expectedCount) throw new ResearchEmbeddingError("bad_response", false);
  const byIndex = new Map<number, number[]>();
  let dimension = expectedDimension;
  for (const raw of data) {
    if (!raw || typeof raw !== "object") throw new ResearchEmbeddingError("bad_response", false);
    const index = (raw as { index?: unknown }).index;
    const embedding = (raw as { embedding?: unknown }).embedding;
    if (!Number.isInteger(index) || Number(index) < 0 || Number(index) >= expectedCount || byIndex.has(Number(index))) {
      throw new ResearchEmbeddingError("bad_response", false);
    }
    if (!isValidResearchEmbedding(embedding, dimension)) {
      throw new ResearchEmbeddingError("bad_response", false);
    }
    dimension = embedding.length;
    byIndex.set(Number(index), embedding);
  }
  const vectors = Array.from({ length: expectedCount }, (_, index) => byIndex.get(index));
  if (vectors.some((item) => !item)) throw new ResearchEmbeddingError("bad_response", false);
  return { vectors: vectors as number[][], dimension: vectors[0]!.length };
}

async function embedBatch(
  texts: string[],
  config: ResearchEmbeddingConfig,
  expectedDimension: number | undefined,
  dependencies: ResearchEmbeddingDependencies,
  beforeAttempt?: () => Promise<void>
): Promise<{ vectors: number[][]; dimension: number; attempts: number }> {
  const fetchImpl = dependencies.fetch ?? fetch;
  const sleep = dependencies.sleep ?? ((milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const random = dependencies.random ?? Math.random;
  let lastError = new ResearchEmbeddingError("network", true);
  for (let attempt = 1; attempt <= config.maxAttempts; attempt += 1) {
    // Control rejection is not a provider failure, including when it happens after backoff.
    await beforeAttempt?.();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    try {
      const response = await fetchImpl(endpoint(config), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({ model: config.model, input: texts }),
        signal: controller.signal
      });
      if (!response.ok) throw httpError(response);
      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        // Reading the body can time out or lose the connection after HTTP 200.
        if (controller.signal.aborted) throw new ResearchEmbeddingError("timeout", true);
        if (error instanceof SyntaxError) throw new ResearchEmbeddingError("bad_response", false);
        throw error;
      }
      const validated = validateEmbeddingPayload(payload, texts.length, expectedDimension);
      return { ...validated, attempts: attempt };
    } catch (error) {
      lastError = thrownError(error);
      if (!lastError.retryable || attempt >= config.maxAttempts) throw lastError;
      const ceiling = Math.min(8_000, 250 * 2 ** (attempt - 1));
      await sleep(lastError.retryAfterMs ?? Math.floor(random() * ceiling));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

export async function embedResearchTexts(
  texts: string[],
  options: {
    config?: ResearchEmbeddingConfig | null;
    dependencies?: ResearchEmbeddingDependencies;
    beforeAttempt?: () => Promise<void>;
  } = {}
): Promise<ResearchEmbeddingResult> {
  if (texts.length === 0) throw new ResearchEmbeddingError("bad_request", false);
  if (texts.length > 10_000 || texts.some((item) => typeof item !== "string" || item.length === 0 || item.length > 200_000)) {
    throw new ResearchEmbeddingError("bad_request", false);
  }
  const config = options.config === undefined ? resolveResearchEmbeddingConfig() : options.config;
  if (!config) throw new ResearchEmbeddingError("not_configured", false);
  const vectors: number[][] = [];
  let dimensions: number | undefined;
  let attempts = 0;
  for (let offset = 0; offset < texts.length; offset += config.batchSize) {
    const result = await embedBatch(
      texts.slice(offset, offset + config.batchSize), config, dimensions, options.dependencies ?? {}, options.beforeAttempt
    );
    dimensions = result.dimension;
    attempts += result.attempts;
    vectors.push(...result.vectors);
  }
  return {
    vectors,
    dimensions: dimensions!,
    provider: config.provider,
    model: config.model,
    modelVersion: config.modelVersion,
    attempts
  };
}

function sectionLabels(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
}

function embeddingInput(row: { content: string; sectionPath: unknown }): string {
  const sections = sectionLabels(row.sectionPath);
  return sections.length ? `${sections.join(" > ")}\n${row.content}` : row.content;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeFailure(error: unknown): ResearchEmbeddingError {
  return error instanceof ResearchEmbeddingError ? error : thrownError(error);
}

async function lockCurrentEmbeddingChunks(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  projectId: number,
  chunkIds: number[]
): Promise<void> {
  // Match the durable index/revocation paths before taking any source or chunk locks.
  const [project] = await tx.select({ id: researchProjects.id }).from(researchProjects)
    .where(eq(researchProjects.id, projectId)).for("update");
  if (!project) throw new Error("科研语料来源状态已变化，向量写入已取消");
  // Lock the source/head with its chunks until commit so withdrawal cannot race the write.
  const current = await tx.select({ id: researchSourceChunks.id }).from(researchSourceChunks)
    .innerJoin(researchCorpusSources, and(
      eq(researchCorpusSources.projectId, researchSourceChunks.projectId),
      eq(researchCorpusSources.id, researchSourceChunks.corpusSourceId)
    ))
    .innerJoin(researchIngestionJobs, and(
      eq(researchIngestionJobs.projectId, researchSourceChunks.projectId),
      eq(researchIngestionJobs.corpusSourceId, researchSourceChunks.corpusSourceId),
      eq(researchIngestionJobs.snapshotId, researchSourceChunks.snapshotId),
      eq(researchIngestionJobs.id, researchSourceChunks.ingestionJobId)
    ))
    .innerJoin(researchCorpusSourceHeads, and(
      eq(researchCorpusSourceHeads.projectId, researchSourceChunks.projectId),
      eq(researchCorpusSourceHeads.corpusSourceId, researchSourceChunks.corpusSourceId),
      eq(researchCorpusSourceHeads.snapshotId, researchSourceChunks.snapshotId),
      eq(researchCorpusSourceHeads.ingestionJobId, researchSourceChunks.ingestionJobId)
    ))
    .where(and(chunkFilter(projectId), inArray(researchSourceChunks.id, chunkIds)))
    .orderBy(asc(researchSourceChunks.id)).for("update");
  if (current.length !== chunkIds.length) throw new Error("科研语料来源状态已变化，向量写入已取消");
}

export async function embedAndPersistResearchChunks(input: {
  projectId: number;
  corpusId?: number;
  ingestionJobId?: number;
  chunkIds?: number[];
  limit?: number;
  config?: ResearchEmbeddingConfig | null;
  dependencies?: ResearchEmbeddingDependencies;
  beforeBatch?: () => Promise<void>;
  beforePersist?: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<void>;
}): Promise<{
  status: "completed" | "partial" | "not_configured";
  selected: number;
  embedded: number;
  skipped: number;
  failed: number;
  dimensions: number | null;
  errorCategory?: ResearchEmbeddingErrorCategory;
}> {
  const config = input.config === undefined ? resolveResearchEmbeddingConfig() : input.config;
  if (!config) return { status: "not_configured", selected: 0, embedded: 0, skipped: 0, failed: 0, dimensions: null };
  const spaceHash = researchEmbeddingSpaceHash(config);
  const chunkIds = [...new Set(input.chunkIds ?? [])].filter((item) => Number.isSafeInteger(item) && item > 0).slice(0, 50_000);
  const limit = Math.max(1, Math.min(50_000, input.limit ?? 50_000));
  const rows = await db.select({
    id: researchSourceChunks.id,
    projectId: researchSourceChunks.projectId,
    corpusSourceId: researchSourceChunks.corpusSourceId,
    snapshotId: researchSourceChunks.snapshotId,
    ingestionJobId: researchSourceChunks.ingestionJobId,
    content: researchSourceChunks.content,
    sectionPath: researchSourceChunks.sectionPath
  }).from(researchSourceChunks)
    .innerJoin(researchCorpusSources, and(
      eq(researchCorpusSources.projectId, researchSourceChunks.projectId),
      eq(researchCorpusSources.id, researchSourceChunks.corpusSourceId)
    ))
    .innerJoin(researchIngestionJobs, and(
      eq(researchIngestionJobs.projectId, researchSourceChunks.projectId),
      eq(researchIngestionJobs.corpusSourceId, researchSourceChunks.corpusSourceId),
      eq(researchIngestionJobs.snapshotId, researchSourceChunks.snapshotId),
      eq(researchIngestionJobs.id, researchSourceChunks.ingestionJobId)
    ))
    .innerJoin(researchCorpusSourceHeads, and(
      eq(researchCorpusSourceHeads.projectId, researchSourceChunks.projectId),
      eq(researchCorpusSourceHeads.corpusSourceId, researchSourceChunks.corpusSourceId),
      eq(researchCorpusSourceHeads.snapshotId, researchSourceChunks.snapshotId),
      eq(researchCorpusSourceHeads.ingestionJobId, researchSourceChunks.ingestionJobId)
    ))
    .where(and(
      eq(researchSourceChunks.projectId, input.projectId),
      input.corpusId === undefined ? undefined : eq(researchCorpusSources.corpusId, input.corpusId),
      input.ingestionJobId === undefined ? undefined : eq(researchIngestionJobs.id, input.ingestionJobId),
      chunkIds.length ? inArray(researchSourceChunks.id, chunkIds) : undefined,
      eq(researchCorpusSources.status, "ready"),
      eq(researchIngestionJobs.status, "completed"),
      eq(researchSourceChunks.status, "active")
    ))
    .orderBy(asc(researchSourceChunks.id))
    .limit(limit);
  if (!rows.length) return { status: "completed", selected: 0, embedded: 0, skipped: 0, failed: 0, dimensions: null };

  const existing = await db.select().from(researchChunkEmbeddings).where(and(
    inArray(researchChunkEmbeddings.chunkId, rows.map((row) => row.id)),
    eq(researchChunkEmbeddings.provider, config.provider),
    eq(researchChunkEmbeddings.model, config.model),
    eq(researchChunkEmbeddings.modelVersion, config.modelVersion),
    eq(researchChunkEmbeddings.spaceHash, spaceHash)
  ));
  const existingByChunk = new Map(existing.map((row) => [row.chunkId, row]));
  const pending = rows.map((row) => {
    const text = embeddingInput(row);
    return { row, text, inputHash: sha256(text) };
  }).filter((item) => {
    const stored = existingByChunk.get(item.row.id);
    return !(stored?.status === "ready" && stored.inputHash === item.inputHash
      && isValidResearchEmbedding(stored.embedding, stored.dimensions));
  });
  let embedded = 0;
  let failed = 0;
  let dimensions: number | null = null;
  let errorCategory: ResearchEmbeddingErrorCategory | undefined;
  for (let offset = 0; offset < pending.length; offset += config.batchSize) {
    const batch = pending.slice(offset, offset + config.batchSize);
    let controlRejected = false;
    let result: ResearchEmbeddingResult;
    try {
      result = await embedResearchTexts(batch.map((item) => item.text), {
        config: { ...config, batchSize: batch.length },
        dependencies: input.dependencies,
        beforeAttempt: async () => {
          try { await input.beforeBatch?.(); }
          catch (error) { controlRejected = true; throw error; }
        }
      });
    } catch (error) {
      if (controlRejected) throw error;
      const failure = safeFailure(error);
      errorCategory = failure.category;
      const remaining = pending.slice(offset);
      await db.transaction(async (tx) => {
        await input.beforePersist?.(tx);
        await lockCurrentEmbeddingChunks(tx, input.projectId, remaining.map((item) => item.row.id));
        for (const item of remaining) {
          await tx.insert(researchChunkEmbeddings).values({
            publicId: randomUUID(),
            projectId: item.row.projectId,
            corpusSourceId: item.row.corpusSourceId,
            snapshotId: item.row.snapshotId,
            ingestionJobId: item.row.ingestionJobId,
            chunkId: item.row.id,
            provider: config.provider,
            model: config.model,
            modelVersion: config.modelVersion,
            spaceHash,
            dimensions: 0,
            inputHash: item.inputHash,
            embedding: null,
            status: "failed",
            errorCode: failure.category,
            errorMessage: failure.message
          }).onDuplicateKeyUpdate({ set: {
            spaceHash,
            dimensions: 0,
            inputHash: item.inputHash,
            embedding: null,
            status: "failed",
            errorCode: failure.category,
            errorMessage: failure.message
          } });
        }
      });
      failed += remaining.length;
      break;
    }
    // Only provider calls are classified above; fence and database errors must propagate unchanged.
    dimensions = result.dimensions;
    await db.transaction(async (tx) => {
      await input.beforePersist?.(tx);
      await lockCurrentEmbeddingChunks(tx, input.projectId, batch.map((item) => item.row.id));
      for (let index = 0; index < batch.length; index += 1) {
        const item = batch[index]!;
        await tx.insert(researchChunkEmbeddings).values({
          publicId: randomUUID(),
          projectId: item.row.projectId,
          corpusSourceId: item.row.corpusSourceId,
          snapshotId: item.row.snapshotId,
          ingestionJobId: item.row.ingestionJobId,
          chunkId: item.row.id,
          provider: config.provider,
          model: config.model,
          modelVersion: config.modelVersion,
          spaceHash,
          dimensions: result.dimensions,
          inputHash: item.inputHash,
          embedding: result.vectors[index]!,
          status: "ready"
        }).onDuplicateKeyUpdate({ set: {
          spaceHash,
          dimensions: result.dimensions,
          inputHash: item.inputHash,
          embedding: result.vectors[index]!,
          status: "ready",
          errorCode: null,
          errorMessage: null,
          invalidatedAt: null
        } });
      }
    });
    embedded += batch.length;
  }
  return {
    status: failed ? "partial" : "completed",
    selected: rows.length,
    embedded,
    skipped: rows.length - pending.length,
    failed,
    dimensions,
    ...(errorCategory ? { errorCategory } : {})
  };
}

export interface RankedChunkId {
  chunkId: number;
  score: number;
  keywordRank: number | null;
  vectorRank: number | null;
}

export function reciprocalRankFusion(input: {
  keywordChunkIds: number[];
  vectorChunkIds: number[];
  k?: number;
}): RankedChunkId[] {
  const k = Math.max(1, Math.min(1_000, input.k ?? 60));
  const result = new Map<number, RankedChunkId>();
  const add = (ids: number[], channel: "keywordRank" | "vectorRank") => {
    const seen = new Set<number>();
    ids.forEach((chunkId, index) => {
      if (!Number.isSafeInteger(chunkId) || chunkId <= 0 || seen.has(chunkId)) return;
      seen.add(chunkId);
      const rank = index + 1;
      const current = result.get(chunkId) ?? { chunkId, score: 0, keywordRank: null, vectorRank: null };
      current.score += 1 / (k + rank);
      current[channel] = rank;
      result.set(chunkId, current);
    });
  };
  add(input.keywordChunkIds, "keywordRank");
  add(input.vectorChunkIds, "vectorRank");
  return [...result.values()].sort((a, b) =>
    b.score - a.score
    || Number(Boolean(b.keywordRank && b.vectorRank)) - Number(Boolean(a.keywordRank && a.vectorRank))
    || Math.min(a.keywordRank ?? Infinity, a.vectorRank ?? Infinity) - Math.min(b.keywordRank ?? Infinity, b.vectorRank ?? Infinity)
    || a.chunkId - b.chunkId
  );
}

export function researchKeywordTerms(query: string): string[] {
  const normalized = query.normalize("NFKC").toLowerCase().replace(/[\s，。？！、,.?!:：；;“”‘’（）()\[\]【】]+/g, " ");
  const terms = new Set<string>();
  for (const token of normalized.split(" ").filter(Boolean)) {
    if (/^[\x00-\x7f]+$/.test(token)) {
      if (token.length >= 2) terms.add(token);
    } else {
      if (token.length <= 2) terms.add(token);
      else for (let index = 0; index + 2 <= token.length && terms.size < 16; index += 1) terms.add(token.slice(index, index + 2));
    }
    if (terms.size >= 16) break;
  }
  return [...terms];
}

interface SearchChunkRow {
  id: number;
  snapshotId: number;
  ordinal: number;
  sectionPath: unknown;
  pageStart: number | null;
  pageEnd: number | null;
  startOffset: number | null;
  endOffset: number | null;
  content: string;
  contentHash: string;
}

function keywordScore(row: SearchChunkRow, query: string, terms: string[]): number {
  const content = row.content.normalize("NFKC").toLowerCase();
  const section = sectionLabels(row.sectionPath).join(" ").normalize("NFKC").toLowerCase();
  const exact = query.normalize("NFKC").toLowerCase();
  let score = exact && content.includes(exact) ? 8 : 0;
  for (const term of terms) {
    const contentMatches = Math.min(3, content.split(term).length - 1);
    score += contentMatches * 2 + (section.includes(term) ? 1 : 0);
  }
  return score;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (!isValidResearchEmbedding(a) || !isValidResearchEmbedding(b, a.length)) return Number.NEGATIVE_INFINITY;
  // Scaling first avoids overflow/underflow for otherwise valid finite vectors.
  const scaleA = a.reduce((largest, value) => Math.max(largest, Math.abs(value)), 0);
  const scaleB = b.reduce((largest, value) => Math.max(largest, Math.abs(value)), 0);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const componentA = a[index]! / scaleA;
    const componentB = b[index]! / scaleB;
    dot += componentA * componentB;
    normA += componentA * componentA;
    normB += componentB * componentB;
  }
  return Math.max(-1, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

function chunkFilter(projectId: number, corpusId?: number) {
  return and(
    eq(researchSourceChunks.projectId, projectId),
    corpusId === undefined ? undefined : eq(researchCorpusSources.corpusId, corpusId),
    eq(researchCorpusSources.status, "ready"),
    isNull(researchCorpusSources.revokedAt),
    eq(researchIngestionJobs.status, "completed"),
    eq(researchSourceChunks.status, "active")
  );
}

export async function searchResearchCorpus(input: {
  projectId: number;
  corpusId?: number;
  query?: string;
  /** 用当前有效 chunk 作为语义查询锚点，范围仍受 project/corpus 约束。 */
  queryChunkId?: number;
  limit?: number;
  rrfK?: number;
  config?: ResearchEmbeddingConfig | null;
  dependencies?: ResearchEmbeddingDependencies;
}): Promise<{
  mode: "hybrid" | "keyword_fallback";
  degradedReason?: ResearchEmbeddingErrorCategory | "no_ready_embeddings";
  items: Array<{
    snapshotId: number;
    chunkId: number;
    section: unknown;
    locator: { ordinal: number; pageStart: number | null; pageEnd: number | null; startOffset: number | null; endOffset: number | null };
    contentHash: string;
    excerpt: string;
    score: number;
    keywordRank: number | null;
    vectorRank: number | null;
  }>;
}> {
  let query = input.query?.trim() ?? "";
  const limit = Math.max(1, Math.min(50, input.limit ?? 10));
  if (input.queryChunkId !== undefined) {
    const [queryChunk] = await db.select({ content: researchSourceChunks.content }).from(researchSourceChunks)
      .innerJoin(researchCorpusSources, and(
        eq(researchCorpusSources.projectId, researchSourceChunks.projectId),
        eq(researchCorpusSources.id, researchSourceChunks.corpusSourceId)
      ))
      .innerJoin(researchSourceObjects, and(
        eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
        eq(researchSourceObjects.id, researchCorpusSources.objectId)
      ))
      .innerJoin(researchIngestionJobs, and(
        eq(researchIngestionJobs.projectId, researchSourceChunks.projectId),
        eq(researchIngestionJobs.corpusSourceId, researchSourceChunks.corpusSourceId),
        eq(researchIngestionJobs.snapshotId, researchSourceChunks.snapshotId),
        eq(researchIngestionJobs.id, researchSourceChunks.ingestionJobId)
      ))
      .innerJoin(researchCorpusSourceHeads, and(
        eq(researchCorpusSourceHeads.projectId, researchSourceChunks.projectId),
        eq(researchCorpusSourceHeads.corpusSourceId, researchSourceChunks.corpusSourceId),
        eq(researchCorpusSourceHeads.snapshotId, researchSourceChunks.snapshotId),
        eq(researchCorpusSourceHeads.ingestionJobId, researchSourceChunks.ingestionJobId)
      ))
      .where(and(
        chunkFilter(input.projectId, input.corpusId),
        eq(researchSourceChunks.id, input.queryChunkId),
        isNull(researchSourceObjects.revokedAt),
        isNull(researchSourceObjects.deletedAt)
      )).limit(1);
    // Withdrawn, deleted and cross-project chunks intentionally behave as no match.
    if (!queryChunk) return { mode: "keyword_fallback", items: [] };
    query = queryChunk.content.slice(0, 20_000).trim();
  }
  if (!query) return { mode: "keyword_fallback", items: [] };
  const terms = researchKeywordTerms(query);
  const keywordRows = terms.length ? await db.select({
    id: researchSourceChunks.id,
    snapshotId: researchSourceChunks.snapshotId,
    ordinal: researchSourceChunks.ordinal,
    sectionPath: researchSourceChunks.sectionPath,
    pageStart: researchSourceChunks.pageStart,
    pageEnd: researchSourceChunks.pageEnd,
    startOffset: researchSourceChunks.startOffset,
    endOffset: researchSourceChunks.endOffset,
    content: researchSourceChunks.content,
    contentHash: researchSourceChunks.contentHash
  }).from(researchSourceChunks)
    .innerJoin(researchCorpusSources, and(
      eq(researchCorpusSources.projectId, researchSourceChunks.projectId),
      eq(researchCorpusSources.id, researchSourceChunks.corpusSourceId)
    ))
    .innerJoin(researchSourceObjects, and(
      eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
      eq(researchSourceObjects.id, researchCorpusSources.objectId)
    ))
    .innerJoin(researchIngestionJobs, and(
      eq(researchIngestionJobs.projectId, researchSourceChunks.projectId),
      eq(researchIngestionJobs.corpusSourceId, researchSourceChunks.corpusSourceId),
      eq(researchIngestionJobs.snapshotId, researchSourceChunks.snapshotId),
      eq(researchIngestionJobs.id, researchSourceChunks.ingestionJobId)
    ))
    .innerJoin(researchCorpusSourceHeads, and(
      eq(researchCorpusSourceHeads.projectId, researchSourceChunks.projectId),
      eq(researchCorpusSourceHeads.corpusSourceId, researchSourceChunks.corpusSourceId),
      eq(researchCorpusSourceHeads.snapshotId, researchSourceChunks.snapshotId),
      eq(researchCorpusSourceHeads.ingestionJobId, researchSourceChunks.ingestionJobId)
    ))
    .where(and(
      chunkFilter(input.projectId, input.corpusId),
      input.queryChunkId === undefined ? undefined : sql`${researchSourceChunks.id} <> ${input.queryChunkId}`,
      isNull(researchSourceObjects.revokedAt),
      isNull(researchSourceObjects.deletedAt),
      or(...terms.map((term) => sql`locate(${term}, lower(${researchSourceChunks.content})) > 0`))
    ))
    .orderBy(asc(researchSourceChunks.id))
    .limit(Math.max(200, limit * 20)) as SearchChunkRow[] : [];
  // Prefer complete phrase evidence when it exists. This prevents a long
  // Chinese query from returning every row that happens to share one broad
  // bigram, while preserving broad recall when no exact phrase is present.
  const normalizedQuery = query.normalize("NFKC").toLowerCase();
  const exactRows = normalizedQuery.length > 1
    ? keywordRows.filter((row) => row.content.normalize("NFKC").toLowerCase().includes(normalizedQuery))
    : [];
  const keywordCandidates = exactRows.length ? exactRows : keywordRows;
  const keywordRanked = keywordCandidates.map((row) => ({ row, score: keywordScore(row, query, terms) }))
    .sort((a, b) => b.score - a.score || a.row.id - b.row.id)
    .slice(0, Math.max(20, limit * 5));
  const metadata = new Map(keywordRows.map((row) => [row.id, row]));
  const keywordOnly = (reason?: ResearchEmbeddingErrorCategory | "no_ready_embeddings") => {
    const ranks = reciprocalRankFusion({ keywordChunkIds: keywordRanked.map((item) => item.row.id), vectorChunkIds: [], k: input.rrfK });
    return {
      mode: "keyword_fallback" as const,
      ...(reason ? { degradedReason: reason } : {}),
      items: ranks.slice(0, limit).flatMap((rank) => {
        const row = metadata.get(rank.chunkId);
        return row ? [{
          snapshotId: row.snapshotId,
          section: row.sectionPath,
          locator: { ordinal: row.ordinal, pageStart: row.pageStart, pageEnd: row.pageEnd, startOffset: row.startOffset, endOffset: row.endOffset },
          contentHash: row.contentHash,
          excerpt: row.content.length > 2_000 ? `${row.content.slice(0, 2_000)}…` : row.content,
          ...rank
        }] : [];
      })
    };
  };

  const config = input.config === undefined ? resolveResearchEmbeddingConfig() : input.config;
  if (!config) return keywordOnly("not_configured");
  const spaceHash = researchEmbeddingSpaceHash(config);
  const [readyVector] = await db.select({ id: researchChunkEmbeddings.id }).from(researchChunkEmbeddings)
    .innerJoin(researchSourceChunks, and(
      eq(researchSourceChunks.projectId, researchChunkEmbeddings.projectId),
      eq(researchSourceChunks.id, researchChunkEmbeddings.chunkId)
    ))
    .innerJoin(researchCorpusSources, and(
      eq(researchCorpusSources.projectId, researchSourceChunks.projectId),
      eq(researchCorpusSources.id, researchSourceChunks.corpusSourceId)
    ))
    .innerJoin(researchSourceObjects, and(
      eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
      eq(researchSourceObjects.id, researchCorpusSources.objectId)
    ))
    .innerJoin(researchIngestionJobs, and(
      eq(researchIngestionJobs.projectId, researchSourceChunks.projectId),
      eq(researchIngestionJobs.corpusSourceId, researchSourceChunks.corpusSourceId),
      eq(researchIngestionJobs.snapshotId, researchSourceChunks.snapshotId),
      eq(researchIngestionJobs.id, researchSourceChunks.ingestionJobId)
    ))
    .innerJoin(researchCorpusSourceHeads, and(
      eq(researchCorpusSourceHeads.projectId, researchSourceChunks.projectId),
      eq(researchCorpusSourceHeads.corpusSourceId, researchSourceChunks.corpusSourceId),
      eq(researchCorpusSourceHeads.snapshotId, researchSourceChunks.snapshotId),
      eq(researchCorpusSourceHeads.ingestionJobId, researchSourceChunks.ingestionJobId)
    ))
    .where(and(
      chunkFilter(input.projectId, input.corpusId),
      input.queryChunkId === undefined ? undefined : sql`${researchSourceChunks.id} <> ${input.queryChunkId}`,
      isNull(researchSourceObjects.revokedAt),
      isNull(researchSourceObjects.deletedAt),
      eq(researchChunkEmbeddings.provider, config.provider),
      eq(researchChunkEmbeddings.model, config.model),
      eq(researchChunkEmbeddings.modelVersion, config.modelVersion),
      eq(researchChunkEmbeddings.spaceHash, spaceHash),
      eq(researchChunkEmbeddings.status, "ready")
    )).limit(1);
  if (!readyVector) return keywordOnly("no_ready_embeddings");

  let queryVector: number[];
  try {
    queryVector = (await embedResearchTexts([query], { config, dependencies: input.dependencies })).vectors[0]!;
  } catch (error) {
    return keywordOnly(safeFailure(error).category);
  }

  const vectorRows: Array<SearchChunkRow & { embedding: unknown }> = [];
  for (let offset = 0; ; offset += VECTOR_SCAN_BATCH) {
    const rows = await db.select({
      id: researchSourceChunks.id,
      snapshotId: researchSourceChunks.snapshotId,
      ordinal: researchSourceChunks.ordinal,
      sectionPath: researchSourceChunks.sectionPath,
      pageStart: researchSourceChunks.pageStart,
      pageEnd: researchSourceChunks.pageEnd,
      startOffset: researchSourceChunks.startOffset,
      endOffset: researchSourceChunks.endOffset,
      content: researchSourceChunks.content,
      contentHash: researchSourceChunks.contentHash,
      embedding: researchChunkEmbeddings.embedding
    }).from(researchChunkEmbeddings)
      .innerJoin(researchSourceChunks, and(
        eq(researchSourceChunks.projectId, researchChunkEmbeddings.projectId),
        eq(researchSourceChunks.id, researchChunkEmbeddings.chunkId)
      ))
    .innerJoin(researchCorpusSources, and(
      eq(researchCorpusSources.projectId, researchSourceChunks.projectId),
      eq(researchCorpusSources.id, researchSourceChunks.corpusSourceId)
    ))
      .innerJoin(researchSourceObjects, and(
        eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
        eq(researchSourceObjects.id, researchCorpusSources.objectId)
      ))
    .innerJoin(researchIngestionJobs, and(
        eq(researchIngestionJobs.projectId, researchSourceChunks.projectId),
        eq(researchIngestionJobs.corpusSourceId, researchSourceChunks.corpusSourceId),
        eq(researchIngestionJobs.snapshotId, researchSourceChunks.snapshotId),
        eq(researchIngestionJobs.id, researchSourceChunks.ingestionJobId)
      ))
      .innerJoin(researchCorpusSourceHeads, and(
        eq(researchCorpusSourceHeads.projectId, researchSourceChunks.projectId),
        eq(researchCorpusSourceHeads.corpusSourceId, researchSourceChunks.corpusSourceId),
        eq(researchCorpusSourceHeads.snapshotId, researchSourceChunks.snapshotId),
        eq(researchCorpusSourceHeads.ingestionJobId, researchSourceChunks.ingestionJobId)
      ))
      .where(and(
        chunkFilter(input.projectId, input.corpusId),
        input.queryChunkId === undefined ? undefined : sql`${researchSourceChunks.id} <> ${input.queryChunkId}`,
        isNull(researchSourceObjects.revokedAt),
        isNull(researchSourceObjects.deletedAt),
        eq(researchChunkEmbeddings.provider, config.provider),
        eq(researchChunkEmbeddings.model, config.model),
        eq(researchChunkEmbeddings.modelVersion, config.modelVersion),
        eq(researchChunkEmbeddings.spaceHash, spaceHash),
        eq(researchChunkEmbeddings.status, "ready"),
        eq(researchChunkEmbeddings.dimensions, queryVector.length)
      )).orderBy(asc(researchSourceChunks.id)).limit(VECTOR_SCAN_BATCH).offset(offset);
    vectorRows.push(...rows);
    if (rows.length < VECTOR_SCAN_BATCH) break;
  }
  const vectorRanked = vectorRows.flatMap((row) => {
    if (!isValidResearchEmbedding(row.embedding, queryVector.length)) return [];
    const score = cosineSimilarity(queryVector, row.embedding);
    return Number.isFinite(score) ? [{ row, score }] : [];
  }).sort((a, b) => b.score - a.score || a.row.id - b.row.id).slice(0, Math.max(20, limit * 5));
  if (!vectorRanked.length) return keywordOnly("no_ready_embeddings");
  for (const item of vectorRanked) metadata.set(item.row.id, item.row);
  const ranks = reciprocalRankFusion({
    keywordChunkIds: keywordRanked.map((item) => item.row.id),
    vectorChunkIds: vectorRanked.map((item) => item.row.id),
    k: input.rrfK
  });
  return {
    mode: "hybrid",
    items: ranks.slice(0, limit).flatMap((rank) => {
      const row = metadata.get(rank.chunkId);
      return row ? [{
        snapshotId: row.snapshotId,
        section: row.sectionPath,
        locator: { ordinal: row.ordinal, pageStart: row.pageStart, pageEnd: row.pageEnd, startOffset: row.startOffset, endOffset: row.endOffset },
        contentHash: row.contentHash,
        excerpt: row.content.length > 2_000 ? `${row.content.slice(0, 2_000)}…` : row.content,
        ...rank
      }] : [];
    })
  };
}
