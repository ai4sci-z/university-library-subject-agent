import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { knowledgeChunks, knowledgeDocuments } from "../db/schema.js";

// 向量检索存储层（可插拔）：
//   · 默认后端 = MySQL：向量存在 knowledge_chunks.embedding，分批扫描计算余弦相似度。
//     适用规模约 5 万分块以内（分批读取，不会一次性占满内存）。
//   · 专业后端 = Qdrant：设置 VECTOR_DB_URL 后自动启用，十万级以上分块仍是毫秒级检索。
// 两条路径对上层完全一致，切换只需增删一个环境变量，知识库数据无需重灌（重跑 kb:import 即可同步）。

export interface VectorHit {
  documentId: number;
  chunkId: number;
  score: number;
}

const QDRANT_URL = () => process.env.VECTOR_DB_URL?.trim().replace(/\/+$/, "");
const QDRANT_COLLECTION = () => process.env.VECTOR_DB_COLLECTION?.trim() || "knowledge_chunks";
const SCAN_BATCH = 2000;

export function isVectorDbConfigured(): boolean {
  return Boolean(QDRANT_URL());
}

function qdrantHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const key = process.env.VECTOR_DB_API_KEY?.trim();
  if (key) headers["api-key"] = key;
  return headers;
}

/** 确保集合存在（幂等）；向量维度由首批数据决定。 */
export async function ensureCollection(dimension: number): Promise<void> {
  const base = QDRANT_URL();
  if (!base) return;
  const name = QDRANT_COLLECTION();
  const existing = await fetch(`${base}/collections/${name}`, { headers: qdrantHeaders() });
  if (existing.ok) return;
  const created = await fetch(`${base}/collections/${name}`, {
    method: "PUT",
    headers: qdrantHeaders(),
    body: JSON.stringify({ vectors: { size: dimension, distance: "Cosine" } })
  });
  if (!created.ok) {
    throw new Error(`向量库集合创建失败：${created.status} ${(await created.text()).slice(0, 160)}`);
  }
}

/** 写入/更新分块向量（按 chunkId 幂等覆盖）。 */
export async function upsertVectors(
  points: { chunkId: number; documentId: number; subject?: string | null; vector: number[] }[]
): Promise<void> {
  const base = QDRANT_URL();
  if (!base || points.length === 0) return;
  await ensureCollection(points[0].vector.length);
  const response = await fetch(`${base}/collections/${QDRANT_COLLECTION()}/points?wait=true`, {
    method: "PUT",
    headers: qdrantHeaders(),
    body: JSON.stringify({
      points: points.map((point) => ({
        id: point.chunkId,
        vector: point.vector,
        payload: { documentId: point.documentId, subject: point.subject ?? null }
      }))
    })
  });
  if (!response.ok) {
    throw new Error(`向量写入失败：${response.status} ${(await response.text()).slice(0, 160)}`);
  }
}

/** 相似度检索：优先专业向量库，未配置时回落 MySQL 分批扫描。 */
export async function searchVectors(
  queryVector: number[],
  documentIds: number[],
  subject: string | undefined,
  limit: number
): Promise<VectorHit[] | null> {
  const base = QDRANT_URL();
  if (base) return searchByQdrant(base, queryVector, subject, limit);
  return searchByMysql(queryVector, documentIds, limit);
}

async function searchByQdrant(
  base: string,
  queryVector: number[],
  subject: string | undefined,
  limit: number
): Promise<VectorHit[] | null> {
  const response = await fetch(`${base}/collections/${QDRANT_COLLECTION()}/points/search`, {
    method: "POST",
    headers: qdrantHeaders(),
    body: JSON.stringify({
      vector: queryVector,
      limit,
      with_payload: true,
      filter: subject ? { must: [{ key: "subject", match: { value: subject } }] } : undefined
    })
  });
  if (!response.ok) throw new Error(`向量检索失败：${response.status}`);
  const payload = await response.json() as { result?: { id: number; score: number; payload?: { documentId?: number } }[] };
  const result = payload.result ?? [];
  if (result.length === 0) return null;
  return result.map((item) => ({
    chunkId: Number(item.id),
    documentId: Number(item.payload?.documentId ?? 0),
    score: item.score
  }));
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA && normB ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
}

/** MySQL 后端：分批读取避免一次性载入全部向量，仅保留 Top-N 结果。 */
async function searchByMysql(queryVector: number[], documentIds: number[], limit: number): Promise<VectorHit[] | null> {
  if (documentIds.length === 0) return [];
  const best: VectorHit[] = [];
  let offset = 0;
  let sawVector = false;
  for (;;) {
    const rows = await db
      .select({ id: knowledgeChunks.id, documentId: knowledgeChunks.documentId, embedding: knowledgeChunks.embedding })
      .from(knowledgeChunks)
      .where(inArray(knowledgeChunks.documentId, documentIds))
      .limit(SCAN_BATCH)
      .offset(offset);
    if (rows.length === 0) break;
    for (const row of rows) {
      if (!Array.isArray(row.embedding)) continue;
      sawVector = true;
      const score = cosineSimilarity(queryVector, row.embedding as number[]);
      if (best.length < limit) {
        best.push({ chunkId: row.id, documentId: row.documentId, score });
        best.sort((a, b) => b.score - a.score);
      } else if (score > best[best.length - 1].score) {
        best[best.length - 1] = { chunkId: row.id, documentId: row.documentId, score };
        best.sort((a, b) => b.score - a.score);
      }
    }
    if (rows.length < SCAN_BATCH) break;
    offset += SCAN_BATCH;
  }
  if (!sawVector) return null;
  return best;
}

/** 按分块 ID 取回正文与所属文档标题（两种后端共用）。 */
export async function loadChunkContents(chunkIds: number[]): Promise<Map<number, { content: string; documentId: number; title: string }>> {
  if (chunkIds.length === 0) return new Map();
  const rows = await db
    .select({
      id: knowledgeChunks.id,
      content: knowledgeChunks.content,
      documentId: knowledgeChunks.documentId,
      title: knowledgeDocuments.title
    })
    .from(knowledgeChunks)
    .innerJoin(knowledgeDocuments, eq(knowledgeDocuments.id, knowledgeChunks.documentId))
    .where(and(inArray(knowledgeChunks.id, chunkIds), eq(knowledgeDocuments.ingestStatus, "ready")));
  return new Map(rows.map((row) => [row.id, { content: row.content, documentId: row.documentId, title: row.title }]));
}
