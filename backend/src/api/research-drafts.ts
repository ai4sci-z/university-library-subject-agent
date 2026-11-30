import { TRPCError } from "@trpc/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  auditLogs,
  manuscriptDraftSections,
  manuscriptDrafts,
  manuscriptRevisions,
  researchManuscripts
} from "../db/schema.js";
import { buildAuditRecord } from "../lib/audit.js";
import {
  manuscriptContentHash,
  manuscriptSectionInputSchema,
  normalizeManuscriptSections,
  sha256
} from "../lib/manuscript-sections.js";
import { lockProjectWriter, requireProjectAccess } from "../lib/research-project-access.js";
import { authedProcedure, router } from "../trpc.js";

const manuscriptInput = z.object({
  projectId: z.number().int().positive(),
  manuscriptId: z.number().int().positive()
});

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function requestHash(baseRevisionId: number, sections: ReturnType<typeof normalizeManuscriptSections>) {
  return sha256(JSON.stringify({
    baseRevisionId,
    sections: sections.map(({ sectionKey, heading, level, sortOrder, content }) => ({
      sectionKey,
      heading,
      level,
      sortOrder,
      content
    }))
  }));
}

async function draftView(projectId: number, manuscriptId: number, userId: number) {
  const [manuscript] = await db.select({ currentRevisionId: researchManuscripts.currentRevisionId })
    .from(researchManuscripts)
    .where(and(eq(researchManuscripts.id, manuscriptId), eq(researchManuscripts.projectId, projectId)))
    .limit(1);
  if (!manuscript?.currentRevisionId) throw new TRPCError({ code: "NOT_FOUND", message: "文稿不存在" });
  const [draft] = await db.select().from(manuscriptDrafts).where(and(
    eq(manuscriptDrafts.projectId, projectId),
    eq(manuscriptDrafts.manuscriptId, manuscriptId),
    eq(manuscriptDrafts.userId, userId)
  )).limit(1);
  if (!draft) return { draft: null, sections: [], currentRevisionId: manuscript.currentRevisionId, stale: false };
  const sections = await db.select({
    sectionKey: manuscriptDraftSections.sectionKey,
    heading: manuscriptDraftSections.heading,
    level: manuscriptDraftSections.level,
    sortOrder: manuscriptDraftSections.sortOrder,
    content: manuscriptDraftSections.content,
    contentHash: manuscriptDraftSections.contentHash
  }).from(manuscriptDraftSections)
    .where(eq(manuscriptDraftSections.draftId, draft.id))
    .orderBy(asc(manuscriptDraftSections.sortOrder));
  return {
    draft: {
      id: draft.id,
      baseRevisionId: draft.baseRevisionId,
      version: draft.version,
      contentHash: draft.contentHash,
      createdAt: draft.createdAt,
      updatedAt: draft.updatedAt
    },
    sections,
    currentRevisionId: manuscript.currentRevisionId,
    stale: draft.baseRevisionId !== manuscript.currentRevisionId
  };
}

export const researchDraftsRouter = router({
  get: authedProcedure.input(manuscriptInput).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    return draftView(input.projectId, input.manuscriptId, ctx.user.id);
  }),

  save: authedProcedure.input(manuscriptInput.extend({
    baseRevisionId: z.number().int().positive(),
    expectedVersion: z.number().int().min(0).default(0),
    requestKey: z.string().uuid(),
    sections: z.array(manuscriptSectionInputSchema).min(1).max(50)
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const sections = normalizeManuscriptSections(input.sections);
    const contentHash = manuscriptContentHash(sections);
    const currentRequestHash = requestHash(input.baseRevisionId, sections);
    const result = await db.transaction(async (tx) => {
      await lockProjectWriter(tx, input.projectId, ctx.user.id);
      await tx.execute(sql`select id from research_manuscripts where id = ${input.manuscriptId} and project_id = ${input.projectId} for update`);
      const [manuscript] = await tx.select({ currentRevisionId: researchManuscripts.currentRevisionId })
        .from(researchManuscripts)
        .where(and(eq(researchManuscripts.id, input.manuscriptId), eq(researchManuscripts.projectId, input.projectId)))
        .limit(1);
      if (!manuscript?.currentRevisionId) throw new TRPCError({ code: "NOT_FOUND", message: "文稿不存在" });
      const [baseRevision] = await tx.select({ id: manuscriptRevisions.id }).from(manuscriptRevisions).where(and(
        eq(manuscriptRevisions.id, input.baseRevisionId),
        eq(manuscriptRevisions.projectId, input.projectId),
        eq(manuscriptRevisions.manuscriptId, input.manuscriptId)
      )).limit(1);
      if (!baseRevision) throw new TRPCError({ code: "BAD_REQUEST", message: "草稿基线不属于当前文稿" });

      await tx.execute(sql`select id from manuscript_drafts where manuscript_id = ${input.manuscriptId} and user_id = ${ctx.user.id} for update`);
      const [existing] = await tx.select().from(manuscriptDrafts).where(and(
        eq(manuscriptDrafts.manuscriptId, input.manuscriptId),
        eq(manuscriptDrafts.userId, ctx.user.id)
      )).limit(1);
      if (existing?.lastRequestKey === input.requestKey) {
        if (existing.lastRequestHash !== currentRequestHash) {
          throw new TRPCError({ code: "CONFLICT", message: "同一自动保存请求不能用于不同草稿内容" });
        }
        return { draftId: existing.id, version: existing.version, created: false, idempotent: true, currentRevisionId: manuscript.currentRevisionId };
      }

      let draftId: number;
      let version: number;
      let created = false;
      if (existing) {
        if (existing.version !== input.expectedVersion) {
          throw new TRPCError({ code: "CONFLICT", message: `草稿已在其他页面保存为 v${existing.version}，当前编辑内容仍保留，请刷新草稿状态后重试` });
        }
        if (existing.baseRevisionId !== input.baseRevisionId) {
          throw new TRPCError({ code: "CONFLICT", message: "草稿基线已经变化，系统不会自动合并或覆盖，请先处理版本差异" });
        }
        const [updated] = await tx.update(manuscriptDrafts).set({
          version: sql`${manuscriptDrafts.version} + 1`,
          contentHash,
          lastRequestKey: input.requestKey,
          lastRequestHash: currentRequestHash
        }).where(and(eq(manuscriptDrafts.id, existing.id), eq(manuscriptDrafts.version, input.expectedVersion)));
        if (affectedRows(updated) !== 1) throw new TRPCError({ code: "CONFLICT", message: "草稿发生并发修改，请重试" });
        draftId = existing.id;
        version = existing.version + 1;
        await tx.delete(manuscriptDraftSections).where(eq(manuscriptDraftSections.draftId, draftId));
      } else {
        if (input.expectedVersion !== 0) throw new TRPCError({ code: "CONFLICT", message: "草稿状态已经变化，请刷新后重试" });
        if (input.baseRevisionId !== manuscript.currentRevisionId) {
          throw new TRPCError({ code: "CONFLICT", message: "不能从过期版本新建自动草稿，请先刷新文稿" });
        }
        const [inserted] = await tx.insert(manuscriptDrafts).values({
          projectId: input.projectId,
          manuscriptId: input.manuscriptId,
          userId: ctx.user.id,
          baseRevisionId: input.baseRevisionId,
          contentHash,
          lastRequestKey: input.requestKey,
          lastRequestHash: currentRequestHash
        });
        draftId = Number(inserted.insertId);
        version = 1;
        created = true;
      }
      await tx.insert(manuscriptDraftSections).values(sections.map((section) => ({
        projectId: input.projectId,
        manuscriptId: input.manuscriptId,
        draftId,
        ...section
      })));
      if (created) {
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user,
          context: ctx,
          action: "manuscript_draft.create",
          targetType: "manuscript_draft",
          targetId: draftId,
          after: {
            projectId: input.projectId,
            manuscriptId: input.manuscriptId,
            baseRevisionId: input.baseRevisionId,
            contentHash,
            sectionCount: sections.length
          }
        }));
      }
      return { draftId, version, created, idempotent: false, currentRevisionId: manuscript.currentRevisionId };
    });
    return {
      ...result,
      contentHash,
      stale: input.baseRevisionId !== result.currentRevisionId
    };
  }),

  discard: authedProcedure.input(manuscriptInput.extend({
    expectedVersion: z.number().int().positive()
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    return db.transaction(async (tx) => {
      await lockProjectWriter(tx, input.projectId, ctx.user.id);
      await tx.execute(sql`select id from manuscript_drafts where manuscript_id = ${input.manuscriptId} and user_id = ${ctx.user.id} for update`);
      const [draft] = await tx.select().from(manuscriptDrafts).where(and(
        eq(manuscriptDrafts.projectId, input.projectId),
        eq(manuscriptDrafts.manuscriptId, input.manuscriptId),
        eq(manuscriptDrafts.userId, ctx.user.id)
      )).limit(1);
      if (!draft) return { discarded: false, idempotent: true };
      if (draft.version !== input.expectedVersion) {
        throw new TRPCError({ code: "CONFLICT", message: "草稿已在其他页面更新，未执行放弃操作" });
      }
      await tx.delete(manuscriptDraftSections).where(eq(manuscriptDraftSections.draftId, draft.id));
      const deleted = await tx.delete(manuscriptDrafts).where(and(
        eq(manuscriptDrafts.id, draft.id),
        eq(manuscriptDrafts.version, input.expectedVersion)
      ));
      if (affectedRows(deleted) !== 1) throw new TRPCError({ code: "CONFLICT", message: "草稿发生并发修改，未执行放弃操作" });
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "manuscript_draft.discard",
        targetType: "manuscript_draft",
        targetId: draft.id,
        before: {
          projectId: input.projectId,
          manuscriptId: input.manuscriptId,
          baseRevisionId: draft.baseRevisionId,
          contentHash: draft.contentHash,
          version: draft.version
        }
      }));
      return { discarded: true, idempotent: false };
    });
  })
});
