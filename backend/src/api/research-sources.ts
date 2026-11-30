import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, researchSources, sourceSnapshots } from "../db/schema.js";
import { buildAuditRecord } from "../lib/audit.js";
import { lockProjectWriter, requireProjectAccess } from "../lib/research-project-access.js";
import { fetchCrossrefWork } from "../lib/scholarly-source.js";
import { authedProcedure, router } from "../trpc.js";

const projectInput = z.object({ projectId: z.number().int().positive() });

export const researchSourcesRouter = router({
  list: authedProcedure.input(projectInput).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const items = await db.select({
      id: researchSources.id,
      title: researchSources.title,
      sourceType: researchSources.sourceType,
      provider: researchSources.provider,
      doi: researchSources.doi,
      url: researchSources.url,
      authors: researchSources.authors,
      publicationYear: researchSources.publicationYear,
      license: researchSources.license,
      createdAt: researchSources.createdAt,
      updatedAt: researchSources.updatedAt
    }).from(researchSources).where(and(
      eq(researchSources.projectId, input.projectId),
      isNull(researchSources.archivedAt)
    )).orderBy(desc(researchSources.updatedAt));
    return { items };
  }),

  byId: authedProcedure.input(projectInput.extend({ sourceId: z.number().int().positive() })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const [source] = await db.select().from(researchSources).where(and(
      eq(researchSources.id, input.sourceId),
      eq(researchSources.projectId, input.projectId),
      isNull(researchSources.archivedAt)
    )).limit(1);
    if (!source) return null;
    const snapshots = await db.select({
      id: sourceSnapshots.id,
      contentHash: sourceSnapshots.contentHash,
      provider: sourceSnapshots.provider,
      sourceUrl: sourceSnapshots.sourceUrl,
      license: sourceSnapshots.license,
      retrievedAt: sourceSnapshots.retrievedAt,
      parserVersion: sourceSnapshots.parserVersion
    }).from(sourceSnapshots).where(eq(sourceSnapshots.sourceId, source.id)).orderBy(desc(sourceSnapshots.retrievedAt));
    return { ...source, snapshots };
  }),

  snapshot: authedProcedure.input(projectInput.extend({ snapshotId: z.number().int().positive() })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const [row] = await db.select({ snapshot: sourceSnapshots, sourceProjectId: researchSources.projectId })
      .from(sourceSnapshots)
      .innerJoin(researchSources, eq(researchSources.id, sourceSnapshots.sourceId))
      .where(and(eq(sourceSnapshots.id, input.snapshotId), eq(researchSources.projectId, input.projectId)))
      .limit(1);
    return row?.snapshot ?? null;
  }),

  importDoi: authedProcedure.input(projectInput.extend({ doi: z.string().trim().min(6).max(240) }))
    .mutation(async ({ input, ctx }) => {
      await requireProjectAccess(input.projectId, ctx.user.id, "write");
      const record = await fetchCrossrefWork(input.doi);
      const result = await db.transaction(async (tx) => {
        await lockProjectWriter(tx, input.projectId, ctx.user.id);
        await tx.insert(researchSources).values({
          projectId: input.projectId,
          canonicalType: record.canonicalType,
          canonicalKey: record.canonicalKey,
          title: record.title,
          sourceType: record.sourceType,
          provider: record.provider,
          externalId: record.externalId,
          doi: record.doi,
          url: record.url,
          authors: record.authors,
          publicationYear: record.publicationYear,
          license: record.license,
          metadata: record.metadata,
          createdBy: ctx.user.id
        }).onDuplicateKeyUpdate({ set: { canonicalKey: record.canonicalKey } });
        const [source] = await tx.select().from(researchSources).where(and(
          eq(researchSources.projectId, input.projectId),
          eq(researchSources.canonicalKey, record.canonicalKey)
        )).limit(1);
        if (!source) throw new Error("来源记录写入失败");
        const [beforeSnapshot] = await tx.select({ id: sourceSnapshots.id }).from(sourceSnapshots).where(and(
          eq(sourceSnapshots.sourceId, source.id),
          eq(sourceSnapshots.contentHash, record.snapshot.contentHash)
        )).limit(1);
        await tx.insert(sourceSnapshots).values({
          projectId: input.projectId,
          sourceId: source.id,
          contentHash: record.snapshot.contentHash,
          provider: record.snapshot.provider,
          sourceUrl: record.snapshot.sourceUrl,
          license: record.snapshot.license,
          rawPayload: record.snapshot.payload,
          retrievedAt: new Date(),
          parserVersion: record.snapshot.parserVersion
        }).onDuplicateKeyUpdate({ set: { contentHash: record.snapshot.contentHash } });
        const [snapshot] = await tx.select({ id: sourceSnapshots.id }).from(sourceSnapshots).where(and(
          eq(sourceSnapshots.sourceId, source.id),
          eq(sourceSnapshots.contentHash, record.snapshot.contentHash)
        )).limit(1);
        if (!snapshot) throw new Error("来源快照写入失败");
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user,
          context: ctx,
          action: "research_source.import_doi",
          targetType: "research_source",
          targetId: source.id,
          after: {
            projectId: input.projectId,
            provider: record.provider,
            canonicalKey: record.canonicalKey,
            snapshotId: snapshot.id,
            contentHash: record.snapshot.contentHash,
            snapshotCreated: !beforeSnapshot
          }
        }));
        return { sourceId: source.id, snapshotId: snapshot.id, snapshotCreated: !beforeSnapshot };
      });
      return { ...result, title: record.title, provider: record.provider, contentHash: record.snapshot.contentHash };
    })
});
