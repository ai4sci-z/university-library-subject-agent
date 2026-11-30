import { createHash, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  auditLogs,
  claimEvidence,
  evidenceRegions,
  manuscriptRevisions,
  manuscriptSections,
  researchClaims,
  researchCorpusSources,
  researchIngestionJobs,
  researchManuscripts,
  researchSourceChunks,
  researchSourceObjects,
  researchSources,
  sourceSnapshots
} from "../db/schema.js";
import { buildAuditRecord } from "../lib/audit.js";
import { lockProjectWriter, requireProjectAccess } from "../lib/research-project-access.js";
import { authedProcedure, router } from "../trpc.js";

const projectInput = z.object({ projectId: z.number().int().positive() });
const manuscriptInput = projectInput.extend({ manuscriptId: z.number().int().positive() });

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeText(value: string) {
  return value.trim().replace(/\s+/g, " ");
}

function sectionLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

function canonicalChunkLocator(chunk: {
  ordinal: number;
  pageStart: number | null;
  pageEnd: number | null;
  startOffset: number | null;
  endOffset: number | null;
  sectionPath: unknown;
}) {
  const parts = [`chunk ${chunk.ordinal + 1}`];
  if (chunk.pageStart !== null) parts.push(chunk.pageEnd !== null && chunk.pageEnd !== chunk.pageStart
    ? `pp. ${chunk.pageStart}-${chunk.pageEnd}`
    : `p. ${chunk.pageStart}`);
  const sections = sectionLabels(chunk.sectionPath);
  if (sections.length) parts.push(`§ ${sections.join(" › ")}`);
  if (chunk.startOffset !== null && chunk.endOffset !== null) parts.push(`chars ${chunk.startOffset}-${chunk.endOffset}`);
  return parts.join(" · ");
}

function claimStatus(supportTypes: string[]) {
  const kinds = new Set(supportTypes);
  return kinds.has("contradicts") ? "contested" : kinds.has("supports") ? "supported" : "unsupported";
}

async function manuscriptInProject(manuscriptId: number, projectId: number) {
  const [row] = await db.select({ id: researchManuscripts.id }).from(researchManuscripts).where(and(
    eq(researchManuscripts.id, manuscriptId),
    eq(researchManuscripts.projectId, projectId),
    isNull(researchManuscripts.archivedAt)
  )).limit(1);
  return row;
}

async function lockActiveClaim(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], projectId: number, claimId: number) {
  const [claim] = await tx.select({ id: researchClaims.id }).from(researchClaims)
    .innerJoin(researchManuscripts, and(
      eq(researchManuscripts.projectId, researchClaims.projectId),
      eq(researchManuscripts.id, researchClaims.manuscriptId)
    )).where(and(
      eq(researchClaims.id, claimId),
      eq(researchClaims.projectId, projectId),
      isNull(researchClaims.archivedAt),
      isNull(researchManuscripts.archivedAt)
    )).limit(1).for("update");
  if (!claim) throw new TRPCError({ code: "NOT_FOUND", message: "主张不存在" });
  return claim;
}

export const researchClaimsRouter = router({
  list: authedProcedure.input(manuscriptInput.extend({ revisionId: z.number().int().positive().optional() })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    if (!await manuscriptInProject(input.manuscriptId, input.projectId)) return { items: [] };
    const claims = await db.select({
      id: researchClaims.id,
      manuscriptId: researchClaims.manuscriptId,
      revisionId: researchClaims.revisionId,
      sectionId: researchClaims.sectionId,
      claimText: researchClaims.claimText,
      status: researchClaims.status,
      createdAt: researchClaims.createdAt
    }).from(researchClaims).where(and(
      eq(researchClaims.projectId, input.projectId),
      eq(researchClaims.manuscriptId, input.manuscriptId),
      input.revisionId ? eq(researchClaims.revisionId, input.revisionId) : undefined,
      isNull(researchClaims.archivedAt)
    )).orderBy(desc(researchClaims.createdAt));
    if (!claims.length) return { items: [] };
    const evidence = await db.select({
      id: claimEvidence.id,
      claimId: claimEvidence.claimId,
      evidenceRegionId: claimEvidence.evidenceRegionId,
      evidenceKind: claimEvidence.evidenceKind,
      supportType: claimEvidence.supportType,
      locator: claimEvidence.locator,
      excerpt: claimEvidence.excerpt,
      createdAt: claimEvidence.createdAt,
      sourceId: researchSources.id,
      sourceTitle: researchSources.title,
      provider: researchSources.provider,
      doi: researchSources.doi,
      snapshotType: sourceSnapshots.snapshotType,
      snapshotContentHash: sourceSnapshots.contentHash,
      regionPublicId: evidenceRegions.publicId,
      regionContentHash: evidenceRegions.contentHash,
      locatorHash: evidenceRegions.locatorHash,
      chunkOrdinal: evidenceRegions.chunkOrdinal,
      pageStart: evidenceRegions.pageStart,
      pageEnd: evidenceRegions.pageEnd,
      startOffset: evidenceRegions.startOffset,
      endOffset: evidenceRegions.endOffset,
      sectionPath: evidenceRegions.sectionPath,
      originChunkId: evidenceRegions.originChunkId,
      corpusSourceStatus: researchCorpusSources.status,
      corpusSourceRevokedAt: researchCorpusSources.revokedAt,
      objectRevokedAt: researchSourceObjects.revokedAt,
      objectDeletedAt: researchSourceObjects.deletedAt
    }).from(claimEvidence)
      .innerJoin(sourceSnapshots, eq(sourceSnapshots.id, claimEvidence.sourceSnapshotId))
      .innerJoin(researchSources, eq(researchSources.id, sourceSnapshots.sourceId))
      .leftJoin(evidenceRegions, eq(evidenceRegions.id, claimEvidence.evidenceRegionId))
      .leftJoin(researchCorpusSources, eq(researchCorpusSources.id, evidenceRegions.corpusSourceId))
      .leftJoin(researchSourceObjects, eq(researchSourceObjects.id, researchCorpusSources.objectId))
      .where(inArray(claimEvidence.claimId, claims.map((claim) => claim.id)))
      .orderBy(desc(claimEvidence.createdAt));
    const safeEvidence = evidence.map((item) => {
      const fulltextAvailable = item.evidenceKind !== "fulltext" || (
        item.originChunkId !== null
        && item.corpusSourceStatus === "ready"
        && item.corpusSourceRevokedAt === null
        && item.objectRevokedAt === null
        && item.objectDeletedAt === null
      );
      const { originChunkId: _originChunkId, corpusSourceStatus: _corpusSourceStatus, corpusSourceRevokedAt: _corpusSourceRevokedAt,
        objectRevokedAt: _objectRevokedAt, objectDeletedAt: _objectDeletedAt, ...publicItem } = item;
      return {
        ...publicItem,
        excerpt: item.evidenceKind === "fulltext" ? null : item.excerpt,
        availability: fulltextAvailable ? "available" as const : item.corpusSourceStatus === "revoked" || item.corpusSourceRevokedAt
          ? "revoked" as const
          : "derived_missing" as const
      };
    });
    const byClaim = new Map<number, typeof safeEvidence>();
    for (const item of safeEvidence) byClaim.set(item.claimId, [...(byClaim.get(item.claimId) ?? []), item]);
    return { items: claims.map((claim) => ({ ...claim, evidence: byClaim.get(claim.id) ?? [] })) };
  }),

  create: authedProcedure.input(manuscriptInput.extend({
    revisionId: z.number().int().positive(),
    sectionId: z.number().int().positive(),
    claimText: z.string().trim().min(1).max(5_000)
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const claimText = normalizeText(input.claimText);
    const claimHash = sha256(claimText);
    return db.transaction(async (tx) => {
      await lockProjectWriter(tx, input.projectId, ctx.user.id);
      const [target] = await tx.select({ revisionId: manuscriptRevisions.id, sectionId: manuscriptSections.id })
        .from(manuscriptRevisions)
        .innerJoin(researchManuscripts, eq(researchManuscripts.id, manuscriptRevisions.manuscriptId))
        .innerJoin(manuscriptSections, and(
          eq(manuscriptSections.revisionId, manuscriptRevisions.id),
          eq(manuscriptSections.manuscriptId, researchManuscripts.id)
        ))
        .where(and(
          eq(researchManuscripts.id, input.manuscriptId),
          eq(researchManuscripts.projectId, input.projectId),
          eq(manuscriptRevisions.id, input.revisionId),
          eq(manuscriptSections.id, input.sectionId),
          isNull(researchManuscripts.archivedAt)
        )).limit(1).for("update");
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "文稿版本不存在" });
      const [before] = await tx.select({ id: researchClaims.id }).from(researchClaims).where(and(
        eq(researchClaims.revisionId, input.revisionId),
        eq(researchClaims.claimHash, claimHash)
      )).limit(1).for("update");
      await tx.insert(researchClaims).values({
        projectId: input.projectId,
        manuscriptId: input.manuscriptId,
        revisionId: input.revisionId,
        sectionId: input.sectionId,
        claimText,
        claimHash,
        createdBy: ctx.user.id
      }).onDuplicateKeyUpdate({ set: { claimHash } });
      const [claim] = await tx.select().from(researchClaims).where(and(
        eq(researchClaims.revisionId, input.revisionId),
        eq(researchClaims.claimHash, claimHash)
      )).limit(1).for("update");
      if (!claim) throw new Error("主张写入失败");
      if (!before) await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "research_claim.create",
        targetType: "research_claim",
        targetId: claim.id,
        after: { projectId: input.projectId, manuscriptId: input.manuscriptId, revisionId: input.revisionId, sectionId: input.sectionId, claimHash }
      }));
      return { id: claim.id, status: claim.status, created: !before };
    });
  }),

  attachEvidence: authedProcedure.input(projectInput.extend({
    claimId: z.number().int().positive(),
    sourceSnapshotId: z.number().int().positive(),
    evidenceKind: z.enum(["fulltext", "abstract", "metadata", "search_snippet", "inference"]),
    supportType: z.enum(["supports", "contradicts", "context"]),
    locator: z.string().trim().min(1).max(500),
    excerpt: z.string().trim().max(5_000).optional()
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    if (input.evidenceKind === "fulltext") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "全文证据必须从已解析的真实文献分片关联" });
    }
    const locator = input.locator.trim();
    const excerpt = input.excerpt?.trim() || null;
    return db.transaction(async (tx) => {
      await lockProjectWriter(tx, input.projectId, ctx.user.id);
      const claim = await lockActiveClaim(tx, input.projectId, input.claimId);
      // DOI imports write source -> snapshot. The unlocked identity only locates
      // the source; both ownership and snapshot lineage are checked under locks.
      const [identity] = await tx.select({ sourceId: sourceSnapshots.sourceId }).from(sourceSnapshots)
        .where(and(eq(sourceSnapshots.id, input.sourceSnapshotId), eq(sourceSnapshots.projectId, input.projectId)))
        .limit(1);
      if (!identity) throw new TRPCError({ code: "NOT_FOUND", message: "来源快照不存在" });
      const [source] = await tx.select({ id: researchSources.id }).from(researchSources).where(and(
        eq(researchSources.id, identity.sourceId),
        eq(researchSources.projectId, input.projectId),
        isNull(researchSources.archivedAt)
      )).limit(1).for("update");
      if (!source) throw new TRPCError({ code: "NOT_FOUND", message: "来源快照不存在" });
      const [snapshot] = await tx.select({ id: sourceSnapshots.id, snapshotType: sourceSnapshots.snapshotType })
        .from(sourceSnapshots)
        .where(and(
          eq(sourceSnapshots.id, input.sourceSnapshotId),
          eq(sourceSnapshots.projectId, input.projectId),
          eq(sourceSnapshots.sourceId, source.id)
        )).limit(1).for("update");
      if (!snapshot) throw new TRPCError({ code: "NOT_FOUND", message: "来源快照不存在" });
      if (snapshot.snapshotType === "metadata" && input.evidenceKind !== "metadata") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "元数据快照不能冒充摘要或全文证据" });
      }
      const evidenceKey = sha256(JSON.stringify({ sourceSnapshotId: snapshot.id, evidenceKind: input.evidenceKind, supportType: input.supportType, locator, excerpt }));
      const [before] = await tx.select({ id: claimEvidence.id }).from(claimEvidence).where(and(
        eq(claimEvidence.claimId, claim.id),
        eq(claimEvidence.evidenceKey, evidenceKey)
      )).limit(1).for("update");
      await tx.insert(claimEvidence).values({
        projectId: input.projectId,
        claimId: claim.id,
        sourceSnapshotId: snapshot.id,
        evidenceRegionId: null,
        evidenceKey,
        evidenceKind: input.evidenceKind,
        supportType: input.supportType,
        locator,
        excerpt,
        createdBy: ctx.user.id
      }).onDuplicateKeyUpdate({ set: { evidenceKey } });
      const supportRows = await tx.select({
        supportType: claimEvidence.supportType,
        evidenceKind: claimEvidence.evidenceKind,
        originChunkId: evidenceRegions.originChunkId
      }).from(claimEvidence).leftJoin(evidenceRegions, eq(evidenceRegions.id, claimEvidence.evidenceRegionId))
        .where(eq(claimEvidence.claimId, claim.id)).for("update");
      const status = claimStatus(supportRows
        .filter((item) => item.evidenceKind !== "fulltext" || item.originChunkId !== null)
        .map((item) => item.supportType));
      await tx.update(researchClaims).set({ status }).where(eq(researchClaims.id, claim.id));
      const [evidence] = await tx.select().from(claimEvidence).where(and(
        eq(claimEvidence.claimId, claim.id),
        eq(claimEvidence.evidenceKey, evidenceKey)
      )).limit(1).for("update");
      if (!evidence) throw new Error("证据写入失败");
      if (!before) await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "research_claim.attach_evidence",
        targetType: "claim_evidence",
        targetId: evidence.id,
        after: { claimId: claim.id, sourceSnapshotId: snapshot.id, evidenceKind: input.evidenceKind, supportType: input.supportType, evidenceKey }
      }));
      return { id: evidence.id, claimStatus: status, created: !before };
    });
  }),

  attachChunkEvidence: authedProcedure.input(projectInput.extend({
    claimId: z.number().int().positive(),
    chunkId: z.number().int().positive(),
    supportType: z.enum(["supports", "contradicts", "context"])
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const [chunkIdentity] = await db.select({
      corpusSourceId: researchSourceChunks.corpusSourceId,
      ingestionJobId: researchSourceChunks.ingestionJobId
    })
      .from(researchSourceChunks)
      .where(and(eq(researchSourceChunks.projectId, input.projectId), eq(researchSourceChunks.id, input.chunkId)))
      .limit(1);
    if (!chunkIdentity) throw new TRPCError({ code: "NOT_FOUND", message: "全文分片不存在" });

    return db.transaction(async (tx) => {
      // Corpus revocation also owns project -> member before touching sources or claims.
      await lockProjectWriter(tx, input.projectId, ctx.user.id);
      const claim = await lockActiveClaim(tx, input.projectId, input.claimId);
      // Completion workers lock job -> source. Lock the candidate job first, then
      // recheck the chunk's exact lineage below instead of reversing that order.
      const [job] = await tx.select({ id: researchIngestionJobs.id, status: researchIngestionJobs.status })
        .from(researchIngestionJobs).where(and(
          eq(researchIngestionJobs.projectId, input.projectId),
          eq(researchIngestionJobs.id, chunkIdentity.ingestionJobId),
          eq(researchIngestionJobs.corpusSourceId, chunkIdentity.corpusSourceId)
        )).limit(1).for("update");
      if (!job || job.status !== "completed") throw new TRPCError({ code: "NOT_FOUND", message: "全文分片不存在" });
      const [corpusSource] = await tx.select().from(researchCorpusSources).where(and(
        eq(researchCorpusSources.projectId, input.projectId),
        eq(researchCorpusSources.id, chunkIdentity.corpusSourceId)
      )).for("update").limit(1);
      if (!corpusSource || corpusSource.status !== "ready" || corpusSource.revokedAt !== null) {
        throw new TRPCError({ code: "NOT_FOUND", message: "全文分片不存在" });
      }
      const [source] = await tx.select({ id: researchSources.id }).from(researchSources).where(and(
        eq(researchSources.id, corpusSource.sourceId),
        eq(researchSources.projectId, input.projectId),
        isNull(researchSources.archivedAt)
      )).limit(1).for("update");
      if (!source) throw new TRPCError({ code: "NOT_FOUND", message: "全文分片不存在" });

      const [chunk] = await tx.select({
        id: researchSourceChunks.id,
        publicId: researchSourceChunks.publicId,
        projectId: researchSourceChunks.projectId,
        corpusSourceId: researchSourceChunks.corpusSourceId,
        snapshotId: researchSourceChunks.snapshotId,
        ingestionJobId: researchSourceChunks.ingestionJobId,
        parserVersionId: researchSourceChunks.parserVersionId,
        chunkKey: researchSourceChunks.chunkKey,
        ordinal: researchSourceChunks.ordinal,
        pageStart: researchSourceChunks.pageStart,
        pageEnd: researchSourceChunks.pageEnd,
        startOffset: researchSourceChunks.startOffset,
        endOffset: researchSourceChunks.endOffset,
        sectionPath: researchSourceChunks.sectionPath,
        contentHash: researchSourceChunks.contentHash
      }).from(researchSourceChunks)
        .innerJoin(sourceSnapshots, and(
          eq(sourceSnapshots.projectId, researchSourceChunks.projectId),
          eq(sourceSnapshots.id, researchSourceChunks.snapshotId),
          eq(sourceSnapshots.sourceId, corpusSource.sourceId)
        ))
        .innerJoin(researchSources, and(
          eq(researchSources.projectId, sourceSnapshots.projectId),
          eq(researchSources.id, sourceSnapshots.sourceId),
          isNull(researchSources.archivedAt)
        ))
        .innerJoin(researchIngestionJobs, and(
          eq(researchIngestionJobs.projectId, researchSourceChunks.projectId),
          eq(researchIngestionJobs.id, researchSourceChunks.ingestionJobId),
          eq(researchIngestionJobs.status, "completed")
        ))
        .innerJoin(researchSourceObjects, and(
          eq(researchSourceObjects.projectId, researchSourceChunks.projectId),
          eq(researchSourceObjects.id, corpusSource.objectId),
          isNull(researchSourceObjects.revokedAt),
          isNull(researchSourceObjects.deletedAt)
        ))
        .where(and(
          eq(researchSourceChunks.projectId, input.projectId),
          eq(researchSourceChunks.id, input.chunkId),
          eq(researchSourceChunks.ingestionJobId, job.id),
          eq(researchSourceChunks.corpusSourceId, corpusSource.id),
          eq(researchSourceChunks.snapshotId, corpusSource.snapshotId),
          eq(researchSourceChunks.status, "active")
        )).limit(1).for("update");
      if (!chunk) throw new TRPCError({ code: "NOT_FOUND", message: "全文分片不存在" });

      const locator = canonicalChunkLocator(chunk);
      const locatorHash = sha256(locator);
      const regionKey = sha256(JSON.stringify({
        originChunkPublicId: chunk.publicId,
        chunkKey: chunk.chunkKey,
        contentHash: chunk.contentHash,
        locatorHash
      }));
      await tx.insert(evidenceRegions).values({
        publicId: randomUUID(),
        projectId: input.projectId,
        sourceSnapshotId: chunk.snapshotId,
        corpusSourceId: chunk.corpusSourceId,
        parserVersionId: chunk.parserVersionId,
        originChunkPublicId: chunk.publicId,
        chunkKey: chunk.chunkKey,
        regionKey,
        chunkOrdinal: chunk.ordinal,
        pageStart: chunk.pageStart,
        pageEnd: chunk.pageEnd,
        startOffset: chunk.startOffset,
        endOffset: chunk.endOffset,
        sectionPath: chunk.sectionPath,
        contentHash: chunk.contentHash,
        locatorHash,
        originProjectId: chunk.projectId,
        originCorpusSourceId: chunk.corpusSourceId,
        originSnapshotId: chunk.snapshotId,
        originIngestionJobId: chunk.ingestionJobId,
        originChunkId: chunk.id,
        createdBy: ctx.user.id
      }).onDuplicateKeyUpdate({ set: { regionKey } });
      const [region] = await tx.select().from(evidenceRegions).where(and(
        eq(evidenceRegions.projectId, input.projectId),
        eq(evidenceRegions.regionKey, regionKey)
      )).limit(1).for("update");
      if (!region) throw new Error("证据区域写入失败");

      const evidenceKey = sha256(JSON.stringify({ regionKey, supportType: input.supportType }));
      const [before] = await tx.select({ id: claimEvidence.id }).from(claimEvidence).where(and(
        eq(claimEvidence.claimId, claim.id),
        eq(claimEvidence.evidenceKey, evidenceKey)
      )).limit(1).for("update");
      await tx.insert(claimEvidence).values({
        projectId: input.projectId,
        claimId: claim.id,
        sourceSnapshotId: chunk.snapshotId,
        evidenceRegionId: region.id,
        evidenceKey,
        evidenceKind: "fulltext",
        supportType: input.supportType,
        locator,
        excerpt: null,
        createdBy: ctx.user.id
      }).onDuplicateKeyUpdate({ set: { evidenceKey } });
      const supportRows = await tx.select({
        supportType: claimEvidence.supportType,
        evidenceKind: claimEvidence.evidenceKind,
        originChunkId: evidenceRegions.originChunkId
      }).from(claimEvidence).leftJoin(evidenceRegions, eq(evidenceRegions.id, claimEvidence.evidenceRegionId))
        .where(eq(claimEvidence.claimId, claim.id)).for("update");
      const status = claimStatus(supportRows.filter((item) => item.evidenceKind !== "fulltext" || item.originChunkId !== null).map((item) => item.supportType));
      await tx.update(researchClaims).set({ status }).where(eq(researchClaims.id, claim.id));
      const [evidence] = await tx.select({ id: claimEvidence.id }).from(claimEvidence).where(and(
        eq(claimEvidence.claimId, claim.id),
        eq(claimEvidence.evidenceKey, evidenceKey)
      )).limit(1).for("update");
      if (!evidence) throw new Error("全文证据写入失败");
      if (!before) await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "research_claim.attach_chunk_evidence",
        targetType: "claim_evidence",
        targetId: evidence.id,
        after: { claimId: claim.id, regionPublicId: region.publicId, supportType: input.supportType, regionKey }
      }));
      return { id: evidence.id, regionPublicId: region.publicId, claimStatus: status, created: !before };
    });
  }),

  evidenceById: authedProcedure.input(projectInput.extend({
    evidenceId: z.number().int().positive()
  })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    const [record] = await db.select({
      evidenceId: claimEvidence.id,
      evidenceKind: claimEvidence.evidenceKind,
      supportType: claimEvidence.supportType,
      locator: claimEvidence.locator,
      regionPublicId: evidenceRegions.publicId,
      sourceTitle: researchSources.title,
      doi: researchSources.doi,
      provider: researchSources.provider,
      contentHash: evidenceRegions.contentHash,
      locatorHash: evidenceRegions.locatorHash,
      chunkOrdinal: evidenceRegions.chunkOrdinal,
      pageStart: evidenceRegions.pageStart,
      pageEnd: evidenceRegions.pageEnd,
      startOffset: evidenceRegions.startOffset,
      endOffset: evidenceRegions.endOffset,
      sectionPath: evidenceRegions.sectionPath,
      originChunkPublicId: evidenceRegions.originChunkPublicId,
      originChunkId: evidenceRegions.originChunkId,
      corpusSourceStatus: researchCorpusSources.status,
      corpusSourceRevokedAt: researchCorpusSources.revokedAt,
      objectRevokedAt: researchSourceObjects.revokedAt,
      objectDeletedAt: researchSourceObjects.deletedAt
    }).from(claimEvidence)
      .innerJoin(evidenceRegions, and(
        eq(evidenceRegions.projectId, claimEvidence.projectId),
        eq(evidenceRegions.id, claimEvidence.evidenceRegionId)
      ))
      .innerJoin(sourceSnapshots, and(
        eq(sourceSnapshots.projectId, evidenceRegions.projectId),
        eq(sourceSnapshots.id, evidenceRegions.sourceSnapshotId)
      ))
      .innerJoin(researchSources, and(
        eq(researchSources.projectId, sourceSnapshots.projectId),
        eq(researchSources.id, sourceSnapshots.sourceId)
      ))
      .innerJoin(researchCorpusSources, and(
        eq(researchCorpusSources.projectId, evidenceRegions.projectId),
        eq(researchCorpusSources.id, evidenceRegions.corpusSourceId)
      ))
      .innerJoin(researchSourceObjects, and(
        eq(researchSourceObjects.projectId, evidenceRegions.projectId),
        eq(researchSourceObjects.id, researchCorpusSources.objectId)
      ))
      .where(and(
        eq(claimEvidence.projectId, input.projectId),
        eq(claimEvidence.id, input.evidenceId),
        eq(claimEvidence.evidenceKind, "fulltext")
      )).limit(1);
    if (!record) throw new TRPCError({ code: "NOT_FOUND", message: "全文证据不存在" });

    const unavailable = record.originChunkId === null
      || record.corpusSourceStatus !== "ready"
      || record.corpusSourceRevokedAt !== null
      || record.objectRevokedAt !== null
      || record.objectDeletedAt !== null;
    const base = {
      evidenceId: record.evidenceId,
      evidenceKind: record.evidenceKind,
      supportType: record.supportType,
      locator: record.locator,
      regionPublicId: record.regionPublicId,
      sourceTitle: record.sourceTitle,
      doi: record.doi,
      provider: record.provider,
      contentHash: record.contentHash,
      locatorHash: record.locatorHash,
      chunkOrdinal: record.chunkOrdinal,
      pageStart: record.pageStart,
      pageEnd: record.pageEnd,
      startOffset: record.startOffset,
      endOffset: record.endOffset,
      sectionPath: record.sectionPath
    };
    if (unavailable) return { ...base, availability: "revoked" as const, content: null };

    const [chunk] = await db.select({ content: researchSourceChunks.content, contentHash: researchSourceChunks.contentHash })
      .from(researchSourceChunks)
      .innerJoin(researchIngestionJobs, and(
        eq(researchIngestionJobs.projectId, researchSourceChunks.projectId),
        eq(researchIngestionJobs.id, researchSourceChunks.ingestionJobId),
        eq(researchIngestionJobs.status, "completed")
      ))
      .where(and(
        eq(researchSourceChunks.projectId, input.projectId),
        eq(researchSourceChunks.id, record.originChunkId!),
        eq(researchSourceChunks.publicId, record.originChunkPublicId),
        eq(researchSourceChunks.contentHash, record.contentHash),
        eq(researchSourceChunks.status, "active")
      )).limit(1);
    if (!chunk) return { ...base, availability: "derived_missing" as const, content: null };
    return { ...base, availability: "available" as const, content: chunk.content };
  })
});
