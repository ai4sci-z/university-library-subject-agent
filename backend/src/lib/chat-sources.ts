import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { chatMessages, knowledgeChunks, knowledgeDocuments } from "../db/schema.js";
import { isSafePublicUrl, type HarnessCitation } from "./harness-output.js";
import { loadPlatformSources } from "./graph-sources.js";
import { citationSourceSchema, sourceId, type CitationSource } from "./source-contract.js";

export type StoredCitation = HarnessCitation & { sourceId?: string };
export type PublicCitation = { title: string; sourceId?: string; url?: string; unavailable?: boolean };

export function sealCitations(citations: HarnessCitation[]): StoredCitation[] {
  return citations.map((citation) => ({ ...citation, ...(citation.source ? { sourceId: sourceId(citation.source) } : {}) }));
}

/** Old title/documentId-only rows cannot prove which passage was cited. Never guess by title. */
export function publicChatCitations(value: unknown): PublicCitation[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap<PublicCitation>((item) => {
    if (!item || typeof item.title !== "string") return [];
    const source = citationSourceSchema.safeParse(item.source);
    if (source.success && item.sourceId === sourceId(source.data)) return [{ title: item.title, sourceId: item.sourceId }];
    if (item.source || item.documentId) return [{ title: item.title, unavailable: true }];
    if (typeof item.url === "string" && isSafePublicUrl(item.url)) return [{ title: item.title, url: item.url }];
    return [{ title: item.title, unavailable: true }];
  });
}

export interface ChatSourceDetail {
  kind: "knowledge" | "platform"; title: string; excerpt: string;
  locator?: string; license?: string | null; detailUrl?: string;
}
export interface ChatSourceReader {
  savedCitations(userId: number, id: string): Promise<unknown>;
  knowledge(source: Extract<CitationSource, { kind: "knowledge" }>): Promise<ChatSourceDetail | null>;
  platform(source: Extract<CitationSource, { kind: "platform" }>): Promise<ChatSourceDetail | null>;
}

const reader: ChatSourceReader = {
  async savedCitations(userId, id) {
    const [message] = await db.select({ citations: chatMessages.citations }).from(chatMessages).where(and(
      eq(chatMessages.userId, userId), eq(chatMessages.role, "assistant"), eq(chatMessages.deliveryStatus, "completed"),
      sql`JSON_SEARCH(${chatMessages.citations}, 'one', ${id}, NULL, '$[*].sourceId') IS NOT NULL`
    )).limit(1);
    return message?.citations;
  },
  async knowledge(source) {
    const [row] = await db.select({ title: knowledgeDocuments.title, license: knowledgeDocuments.license, content: knowledgeChunks.content, chunkIndex: knowledgeChunks.chunkIndex })
      .from(knowledgeChunks).innerJoin(knowledgeDocuments, eq(knowledgeDocuments.id, knowledgeChunks.documentId)).where(and(
        eq(knowledgeDocuments.id, source.documentId), eq(knowledgeDocuments.ingestStatus, "ready"),
        sql`SHA2(${knowledgeChunks.content}, 256) = ${source.digest}`
      )).limit(1);
    return row ? { kind: "knowledge", title: row.title, excerpt: row.content.slice(0, 500), locator: `知识库文档 ${source.documentId} · 段落 ${row.chunkIndex + 1}`, license: row.license } : null;
  },
  async platform(source) {
    const item = (await loadPlatformSources([`${source.nodeType}:${source.entityId}`])).get(`${source.nodeType}:${source.entityId}`);
    return item ? { kind: "platform", title: item.title, excerpt: [item.subject, item.summary].filter(Boolean).join(" · "), detailUrl: item.detailUrl } : null;
  }
};

export async function resolveChatSource(userId: number, id: string, store: ChatSourceReader = reader): Promise<ChatSourceDetail> {
  const unavailable = () => new TRPCError({ code: "NOT_FOUND", message: "来源已撤回、无权访问或已失效" });
  const saved = await store.savedCitations(userId, id);
  if (!Array.isArray(saved)) throw unavailable();
  const citation = saved.find((item) => item?.sourceId === id);
  const parsed = citationSourceSchema.safeParse(citation?.source);
  if (!parsed.success || sourceId(parsed.data) !== id) throw unavailable();
  const result = parsed.data.kind === "knowledge" ? await store.knowledge(parsed.data) : await store.platform(parsed.data);
  if (!result) throw unavailable();
  return result;
}
