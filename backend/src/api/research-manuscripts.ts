import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, manuscriptRevisions, manuscriptSections, projectMembers, researchManuscripts, researchProjects } from "../db/schema.js";
import { buildAuditRecord } from "../lib/audit.js";
import { serializeManuscriptRevision } from "../lib/manuscript-export.js";
import {
  manuscriptContentHash,
  manuscriptSectionInputSchema,
  normalizeManuscriptSections
} from "../lib/manuscript-sections.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import { authedProcedure, router } from "../trpc.js";

const projectInput = z.object({ projectId: z.number().int().positive() });
const manuscriptInput = projectInput.extend({ manuscriptId: z.number().int().positive() });
function conflict() {
  return new TRPCError({ code: "CONFLICT", message: "服务器已有新版本；你的草稿仍保留，请刷新比较后再提交" });
}

function manuscriptNotFound() {
  return new TRPCError({ code: "NOT_FOUND", message: "文稿不存在" });
}

async function lockManuscriptWriter(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0], projectId: number, userId: number
) {
  // Serialize with membership changes before locking a manuscript or checking revision FKs.
  const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
    .where(eq(researchProjects.id, projectId)).for("update").limit(1);
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
  const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
    .for("update").limit(1);
  if (!member || !["owner", "editor", "reviewer", "viewer"].includes(member.role)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
  }
  if (member.role !== "owner" && member.role !== "editor") {
    throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权执行此操作" });
  }
  if (project.status === "archived") {
    throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
  }
}

async function currentManuscript(manuscriptId: number, projectId: number) {
  const [manuscript] = await db.select().from(researchManuscripts).where(and(
    eq(researchManuscripts.id, manuscriptId),
    eq(researchManuscripts.projectId, projectId),
    isNull(researchManuscripts.archivedAt)
  )).limit(1);
  return manuscript;
}

export const researchManuscriptsRouter = router({
  create: authedProcedure.input(projectInput.extend({
    title: z.string().trim().min(1).max(255),
    firstHeading: z.string().trim().min(1).max(255).default("引言")
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    return db.transaction(async (tx) => {
      await lockManuscriptWriter(tx, input.projectId, ctx.user.id);
      const [created] = await tx.insert(researchManuscripts).values({
        projectId: input.projectId,
        title: input.title,
        createdBy: ctx.user.id
      });
      const manuscriptId = Number(created.insertId);
      const sections = normalizeManuscriptSections([{ heading: input.firstHeading, level: 1, content: "" }]);
      const contentHash = manuscriptContentHash(sections);
      const [revisionCreated] = await tx.insert(manuscriptRevisions).values({
        projectId: input.projectId,
        manuscriptId,
        revisionNo: 1,
        contentHash,
        idempotencyKey: randomUUID(),
        changeSummary: "创建文稿",
        createdBy: ctx.user.id
      });
      const revisionId = Number(revisionCreated.insertId);
      await tx.insert(manuscriptSections).values(sections.map((section) => ({ ...section, projectId: input.projectId, manuscriptId, revisionId })));
      await tx.update(researchManuscripts).set({ currentRevisionId: revisionId }).where(eq(researchManuscripts.id, manuscriptId));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "research_manuscript.create",
        targetType: "research_manuscript",
        targetId: manuscriptId,
        after: { projectId: input.projectId, revisionId, revisionNo: 1, contentHash, sectionCount: sections.length }
      }));
      return { id: manuscriptId, version: 1, revisionId, revisionNo: 1, contentHash };
    });
  }),

  list: authedProcedure.input(projectInput).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const items = await db.select().from(researchManuscripts).where(and(
      eq(researchManuscripts.projectId, input.projectId),
      isNull(researchManuscripts.archivedAt)
    )).orderBy(desc(researchManuscripts.updatedAt));
    return { items };
  }),

  byId: authedProcedure.input(manuscriptInput).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const manuscript = await currentManuscript(input.manuscriptId, input.projectId);
    if (!manuscript?.currentRevisionId) return null;
    const [revision] = await db.select().from(manuscriptRevisions).where(and(
      eq(manuscriptRevisions.id, manuscript.currentRevisionId),
      eq(manuscriptRevisions.manuscriptId, manuscript.id)
    )).limit(1);
    if (!revision) return null;
    const sections = await db.select().from(manuscriptSections).where(and(
      eq(manuscriptSections.manuscriptId, manuscript.id),
      eq(manuscriptSections.revisionId, revision.id)
    )).orderBy(asc(manuscriptSections.sortOrder));
    return { ...manuscript, currentRevision: revision, sections };
  }),

  history: authedProcedure.input(manuscriptInput).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const manuscript = await currentManuscript(input.manuscriptId, input.projectId);
    if (!manuscript) return { items: [] };
    const items = await db.select().from(manuscriptRevisions)
      .where(eq(manuscriptRevisions.manuscriptId, manuscript.id))
      .orderBy(desc(manuscriptRevisions.revisionNo));
    return { items };
  }),

  revisionById: authedProcedure.input(manuscriptInput.extend({ revisionId: z.number().int().positive() })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const [revision] = await db.select().from(manuscriptRevisions).where(and(
      eq(manuscriptRevisions.id, input.revisionId),
      eq(manuscriptRevisions.manuscriptId, input.manuscriptId),
      eq(manuscriptRevisions.projectId, input.projectId)
    )).limit(1);
    if (!revision) throw new TRPCError({ code: "NOT_FOUND", message: "文稿版本不存在" });
    const sections = await db.select().from(manuscriptSections).where(and(
      eq(manuscriptSections.projectId, input.projectId),
      eq(manuscriptSections.manuscriptId, input.manuscriptId),
      eq(manuscriptSections.revisionId, input.revisionId)
    )).orderBy(asc(manuscriptSections.sortOrder));
    return { revision, sections };
  }),

  exportRevision: authedProcedure.input(manuscriptInput.extend({
    revisionId: z.number().int().positive(),
    format: z.enum(["txt", "json"])
  }).strict()).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    return db.transaction(async (tx) => {
      // Shared locks follow membership writers' project -> member order through audit commit.
      const [project] = await tx.select({ id: researchProjects.id }).from(researchProjects)
        .where(eq(researchProjects.id, input.projectId)).for("share").limit(1);
      if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
      const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
        .where(and(eq(projectMembers.projectId, input.projectId), eq(projectMembers.userId, ctx.user.id)))
        .for("share").limit(1);
      if (!member || !["owner", "editor", "reviewer", "viewer"].includes(member.role)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
      }
      // Match revisionById: members can still read archived projects and manuscripts.
      const [manuscript] = await tx.select().from(researchManuscripts).where(and(
        eq(researchManuscripts.id, input.manuscriptId),
        eq(researchManuscripts.projectId, input.projectId)
      )).for("share").limit(1);
      if (!manuscript) throw manuscriptNotFound();
      const [revision] = await tx.select().from(manuscriptRevisions).where(and(
        eq(manuscriptRevisions.id, input.revisionId),
        eq(manuscriptRevisions.manuscriptId, manuscript.id),
        eq(manuscriptRevisions.projectId, input.projectId)
      )).for("share").limit(1);
      if (!revision) throw new TRPCError({ code: "NOT_FOUND", message: "文稿版本不存在" });
      const sections = await tx.select().from(manuscriptSections).where(and(
        eq(manuscriptSections.projectId, input.projectId),
        eq(manuscriptSections.manuscriptId, manuscript.id),
        eq(manuscriptSections.revisionId, revision.id)
      )).orderBy(asc(manuscriptSections.sortOrder), asc(manuscriptSections.id)).for("share");
      const result = serializeManuscriptRevision({
        projectId: input.projectId, manuscriptId: manuscript.id, title: manuscript.title,
        revisionId: revision.id, revisionNo: revision.revisionNo, contentHash: revision.contentHash,
        sections, format: input.format
      });
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: "research_manuscript.export",
        targetType: "manuscript_revision", targetId: revision.id,
        after: {
          projectId: input.projectId, manuscriptId: manuscript.id, revisionId: revision.id,
          revisionNo: revision.revisionNo, revisionHash: revision.contentHash,
          sectionCount: result.sectionCount, characterCount: result.characterCount, format: input.format
        }
      }));
      return result;
    });
  }),

  commitRevision: authedProcedure.input(manuscriptInput.extend({
    manuscriptVersion: z.number().int().positive(),
    baseRevisionId: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
    changeSummary: z.string().trim().max(500).optional(),
    sections: z.array(manuscriptSectionInputSchema).min(1).max(50)
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const sections = normalizeManuscriptSections(input.sections);
    const contentHash = manuscriptContentHash(sections);
    try {
      return await db.transaction(async (tx) => {
        await lockManuscriptWriter(tx, input.projectId, ctx.user.id);
        const [manuscript] = await tx.select().from(researchManuscripts).where(and(
          eq(researchManuscripts.id, input.manuscriptId),
          eq(researchManuscripts.projectId, input.projectId),
          isNull(researchManuscripts.archivedAt)
        )).limit(1).for("update");
        // 父项目可访问但 child id 被替换时属于对象不存在，不能伪装成版本冲突。
        if (!manuscript) throw manuscriptNotFound();
        const [existing] = await tx.select().from(manuscriptRevisions).where(and(
          eq(manuscriptRevisions.manuscriptId, input.manuscriptId),
          eq(manuscriptRevisions.idempotencyKey, input.idempotencyKey)
        )).limit(1);
        if (existing) return { revisionId: existing.id, revisionNo: existing.revisionNo, contentHash: existing.contentHash, version: manuscript.version, idempotent: true, noChange: false };
        if (manuscript.version !== input.manuscriptVersion || manuscript.currentRevisionId !== input.baseRevisionId) throw conflict();
        const [base] = await tx.select().from(manuscriptRevisions).where(and(
          eq(manuscriptRevisions.id, input.baseRevisionId),
          eq(manuscriptRevisions.manuscriptId, manuscript.id)
        )).limit(1);
        if (!base) throw conflict();
        if (base.contentHash === contentHash) return { revisionId: base.id, revisionNo: base.revisionNo, contentHash, version: manuscript.version, idempotent: false, noChange: true };

        const [created] = await tx.insert(manuscriptRevisions).values({
          projectId: input.projectId,
          manuscriptId: manuscript.id,
          parentRevisionId: base.id,
          revisionNo: base.revisionNo + 1,
          contentHash,
          idempotencyKey: input.idempotencyKey,
          changeSummary: input.changeSummary || null,
          createdBy: ctx.user.id
        });
        const revisionId = Number(created.insertId);
        await tx.insert(manuscriptSections).values(sections.map((section) => ({ ...section, projectId: input.projectId, manuscriptId: manuscript.id, revisionId })));
        const [moved] = await tx.update(researchManuscripts).set({ currentRevisionId: revisionId, version: manuscript.version + 1 })
          .where(and(eq(researchManuscripts.id, manuscript.id), eq(researchManuscripts.version, manuscript.version)));
        if (moved.affectedRows !== 1) throw conflict();
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user,
          context: ctx,
          action: "research_manuscript.commit_revision",
          targetType: "manuscript_revision",
          targetId: revisionId,
          before: { manuscriptId: manuscript.id, revisionId: base.id, revisionNo: base.revisionNo },
          after: { revisionId, revisionNo: base.revisionNo + 1, contentHash, sectionCount: sections.length }
        }));
        return { revisionId, revisionNo: base.revisionNo + 1, contentHash, version: manuscript.version + 1, idempotent: false, noChange: false };
      });
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
      if (code === "ER_DUP_ENTRY") throw conflict();
      throw error;
    }
  })
});
