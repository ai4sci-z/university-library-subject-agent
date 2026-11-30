import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  researchContextPacketItems,
  researchContextPackets,
  researchCorpusSourceHeads,
  researchCorpusSources,
  researchSourceChunks,
  researchSourceObjects,
  researchSources,
  researchSummaryNodes
} from "../db/schema.js";

export interface ReadyResearchContextPacket {
  id: number;
  publicId: string;
  hash: string;
  sourceSnapshotIds: number[];
}

export interface ResearchContextEvidenceItem {
  kind: "chunk" | "summary";
  sourceTitle: string;
  level: "chunk" | "section" | "document";
  content: string;
  contentHash: string;
  estimatedTokens: number;
}

interface SelectedPacketItemRow {
  itemKind: "chunk" | "summary";
  corpusSourceId: number;
  snapshotId: number;
  ingestionJobId: number;
  itemHash: string;
  estimatedTokens: number;
  sourceTitle: string;
  sourceStatus: typeof researchCorpusSources.$inferSelect.status;
  sourceRevokedAt: Date | null;
  objectRevokedAt: Date | null;
  objectDeletedAt: Date | null;
  headSnapshotId: number | null;
  headIngestionJobId: number | null;
  chunkContent: string | null;
  chunkHash: string | null;
  summaryText: string | null;
  summaryHash: string | null;
  summaryStatus: typeof researchSummaryNodes.$inferSelect.status | null;
  summaryLevel: typeof researchSummaryNodes.$inferSelect.level | null;
}

async function selectedPacketRows(projectId: number, packetId: number): Promise<SelectedPacketItemRow[]> {
  return db.select({
    itemKind: researchContextPacketItems.itemKind,
    corpusSourceId: researchContextPacketItems.corpusSourceId,
    snapshotId: researchContextPacketItems.snapshotId,
    ingestionJobId: researchContextPacketItems.ingestionJobId,
    itemHash: researchContextPacketItems.itemHash,
    estimatedTokens: researchContextPacketItems.estimatedTokens,
    sourceTitle: researchSources.title,
    sourceStatus: researchCorpusSources.status,
    sourceRevokedAt: researchCorpusSources.revokedAt,
    objectRevokedAt: researchSourceObjects.revokedAt,
    objectDeletedAt: researchSourceObjects.deletedAt,
    headSnapshotId: researchCorpusSourceHeads.snapshotId,
    headIngestionJobId: researchCorpusSourceHeads.ingestionJobId,
    chunkContent: researchSourceChunks.content,
    chunkHash: researchSourceChunks.contentHash,
    summaryText: researchSummaryNodes.summaryText,
    summaryHash: researchSummaryNodes.outputHash,
    summaryStatus: researchSummaryNodes.status,
    summaryLevel: researchSummaryNodes.level
  }).from(researchContextPacketItems)
    .innerJoin(researchCorpusSources, and(
      eq(researchCorpusSources.projectId, researchContextPacketItems.projectId),
      eq(researchCorpusSources.id, researchContextPacketItems.corpusSourceId)
    ))
    .innerJoin(researchSources, and(
      eq(researchSources.projectId, researchCorpusSources.projectId),
      eq(researchSources.id, researchCorpusSources.sourceId)
    ))
    .innerJoin(researchSourceObjects, and(
      eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
      eq(researchSourceObjects.id, researchCorpusSources.objectId)
    ))
    .leftJoin(researchCorpusSourceHeads, and(
      eq(researchCorpusSourceHeads.projectId, researchContextPacketItems.projectId),
      eq(researchCorpusSourceHeads.corpusSourceId, researchContextPacketItems.corpusSourceId)
    ))
    .leftJoin(researchSourceChunks, and(
      eq(researchSourceChunks.projectId, researchContextPacketItems.projectId),
      eq(researchSourceChunks.id, researchContextPacketItems.chunkId),
      eq(researchSourceChunks.status, "active")
    ))
    .leftJoin(researchSummaryNodes, and(
      eq(researchSummaryNodes.projectId, researchContextPacketItems.projectId),
      eq(researchSummaryNodes.id, researchContextPacketItems.summaryNodeId)
    ))
    .where(and(
      eq(researchContextPacketItems.projectId, projectId),
      eq(researchContextPacketItems.packetId, packetId),
      eq(researchContextPacketItems.decision, "selected")
    )).orderBy(asc(researchContextPacketItems.ordinal));
}

function itemIsCurrent(row: SelectedPacketItemRow): boolean {
  if (row.sourceStatus !== "ready" || row.sourceRevokedAt || row.objectRevokedAt || row.objectDeletedAt
    || row.headSnapshotId !== row.snapshotId
    || row.headIngestionJobId !== row.ingestionJobId) return false;
  if (row.itemKind === "chunk") return row.chunkContent !== null && row.chunkHash === row.itemHash;
  return row.summaryStatus === "ready" && row.summaryText !== null && row.summaryHash === row.itemHash;
}

export async function resolveReadyResearchContextPacket(input: {
  projectId: number;
  packetPublicId: string;
  packetHash: string;
  planId: number;
  planVersionId: number;
  planContentHash: string;
}): Promise<ReadyResearchContextPacket> {
  const [packet] = await db.select().from(researchContextPackets).where(and(
    eq(researchContextPackets.projectId, input.projectId),
    eq(researchContextPackets.publicId, input.packetPublicId),
    eq(researchContextPackets.packetHash, input.packetHash),
    eq(researchContextPackets.planId, input.planId),
    eq(researchContextPackets.planVersionId, input.planVersionId),
    eq(researchContextPackets.planContentHash, input.planContentHash),
    eq(researchContextPackets.status, "ready")
  )).limit(1);
  if (!packet || !packet.packetHash) {
    throw new TRPCError({ code: "NOT_FOUND", message: "科研上下文包不存在或已失效" });
  }
  const rows = await selectedPacketRows(input.projectId, packet.id);
  if (!rows.length || rows.length !== packet.selectedCount || rows.some((row) => !itemIsCurrent(row))) {
    throw new TRPCError({ code: "CONFLICT", message: "科研上下文包引用的解析代或摘要已经变化，请重新构建" });
  }
  return {
    id: packet.id,
    publicId: packet.publicId,
    hash: packet.packetHash,
    sourceSnapshotIds: [...new Set(rows.map((row) => row.snapshotId))].sort((left, right) => left - right)
  };
}

export async function loadReadyResearchContextEvidence(input: {
  projectId: number;
  packetId: number;
  packetHash: string;
}): Promise<ResearchContextEvidenceItem[] | null> {
  const [packet] = await db.select({ selectedCount: researchContextPackets.selectedCount })
    .from(researchContextPackets).where(and(
      eq(researchContextPackets.projectId, input.projectId),
      eq(researchContextPackets.id, input.packetId),
      eq(researchContextPackets.packetHash, input.packetHash),
      eq(researchContextPackets.status, "ready")
    )).limit(1);
  if (!packet) return null;
  const rows = await selectedPacketRows(input.projectId, input.packetId);
  if (!rows.length || rows.length !== packet.selectedCount || rows.some((row) => !itemIsCurrent(row))) return null;
  return rows.map((row) => ({
    kind: row.itemKind,
    sourceTitle: row.sourceTitle,
    level: row.itemKind === "chunk" ? "chunk" : row.summaryLevel ?? "section",
    content: row.itemKind === "chunk" ? row.chunkContent! : row.summaryText!,
    contentHash: row.itemHash,
    estimatedTokens: row.estimatedTokens
  }));
}

export async function packetIdsDependingOnSources(input: { projectId: number; corpusSourceIds: number[] }): Promise<number[]> {
  if (!input.corpusSourceIds.length) return [];
  const rows = await db.select({ id: researchContextPackets.id }).from(researchContextPackets)
    .innerJoin(researchContextPacketItems, and(
      eq(researchContextPacketItems.projectId, researchContextPackets.projectId),
      eq(researchContextPacketItems.packetId, researchContextPackets.id)
    )).where(and(
      eq(researchContextPackets.projectId, input.projectId),
      inArray(researchContextPacketItems.corpusSourceId, input.corpusSourceIds)
    ));
  return [...new Set(rows.map((row) => row.id))];
}
