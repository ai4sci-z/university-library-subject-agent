import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  agentRunResearchBindings,
  agentRuns,
  auditLogs,
  manuscriptProposalSections,
  manuscriptProposals,
  manuscriptRevisions,
  manuscriptSections,
  projectMembers,
  researchProjects,
  researchManuscripts
} from "../db/schema.js";
import { buildAuditRecord } from "../lib/audit.js";
import {
  manuscriptContentHash,
  manuscriptDiff,
  manuscriptSectionInputSchema,
  normalizeManuscriptSections,
  sha256
} from "../lib/manuscript-sections.js";
import { authedProcedure, router } from "../trpc.js";

const keySchema = z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/);
const projectInput = z.strictObject({ projectId: z.number().int().positive() });
const manuscriptInput = projectInput.extend({ manuscriptId: z.number().int().positive() });
const proposalInput = manuscriptInput.extend({ proposalId: z.number().int().positive() });
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function conflict(message = "待审建议所基于的文稿已变化；建议仍然保留，请比较后重新生成") {
  return new TRPCError({ code: "CONFLICT", message });
}

function manuscriptNotFound() {
  return new TRPCError({ code: "NOT_FOUND", message: "文稿不存在" });
}

function duplicateCode(error: unknown) {
  return typeof error === "object" && error && "code" in error ? String(error.code) === "ER_DUP_ENTRY" : false;
}

function proposalDto(proposal: typeof manuscriptProposals.$inferSelect) {
  return {
    id: proposal.id,
    baseRevisionId: proposal.baseRevisionId,
    sourceRevisionId: proposal.sourceRevisionId,
    proposalKind: proposal.proposalKind,
    status: proposal.status,
    version: proposal.version,
    contentHash: proposal.contentHash,
    title: proposal.title,
    summary: proposal.summary,
    reviewNote: proposal.reviewNote,
    acceptedRevisionId: proposal.acceptedRevisionId,
    resolvedAt: proposal.resolvedAt,
    createdAt: proposal.createdAt,
    updatedAt: proposal.updatedAt
  };
}

function proposalSectionDto(section: typeof manuscriptProposalSections.$inferSelect) {
  return {
    sectionKey: section.sectionKey,
    heading: section.heading,
    level: section.level,
    sortOrder: section.sortOrder,
    content: section.content,
    contentHash: section.contentHash
  };
}

function revisionDto(revision: typeof manuscriptRevisions.$inferSelect) {
  return {
    id: revision.id,
    parentRevisionId: revision.parentRevisionId,
    revisionNo: revision.revisionNo,
    contentHash: revision.contentHash,
    changeSummary: revision.changeSummary,
    createdAt: revision.createdAt
  };
}

async function lockProjectAccess(
  tx: Transaction,
  projectId: number,
  userId: number,
  capability: "read" | "write"
) {
  const [row] = await tx.select({ status: researchProjects.status, role: projectMembers.role })
    .from(researchProjects)
    .innerJoin(projectMembers, and(
      eq(projectMembers.projectId, researchProjects.id),
      eq(projectMembers.userId, userId)
    ))
    .where(eq(researchProjects.id, projectId))
    .for("update")
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
  if (capability === "write" && row.role !== "owner" && row.role !== "editor") {
    throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权执行此操作" });
  }
  if (capability === "write" && row.status !== "active") {
    throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
  }
  return row;
}

export const researchProposalsRouter = router({
  create: authedProcedure.input(manuscriptInput.extend({
    baseRevisionId: z.number().int().positive(),
    requestKey: keySchema,
    title: z.string().trim().min(1).max(255),
    summary: z.string().trim().max(500).optional(),
    sections: z.array(manuscriptSectionInputSchema).min(1).max(50)
  })).mutation(async ({ input, ctx }) => {
    const sections = normalizeManuscriptSections(input.sections);
    const contentHash = manuscriptContentHash(sections);
    const requestHash = sha256(JSON.stringify({
      baseRevisionId: input.baseRevisionId,
      title: input.title,
      summary: input.summary || null,
      sections
    }));
    try {
      return await db.transaction(async (tx) => {
        await lockProjectAccess(tx, input.projectId, ctx.user.id, "write");
        const [manuscript] = await tx.select().from(researchManuscripts).where(and(
          eq(researchManuscripts.id, input.manuscriptId),
          eq(researchManuscripts.projectId, input.projectId),
          isNull(researchManuscripts.archivedAt)
        )).limit(1).for("update");
        if (!manuscript?.currentRevisionId) throw manuscriptNotFound();

        const [existing] = await tx.select().from(manuscriptProposals).where(and(
          eq(manuscriptProposals.manuscriptId, input.manuscriptId),
          eq(manuscriptProposals.requestKey, input.requestKey)
        )).limit(1);
        if (existing) {
          if (existing.proposalKind !== "manual" || existing.requestHash !== requestHash) {
            throw conflict("同一请求标识不能用于不同的待审内容");
          }
          return { proposal: proposalDto(existing), idempotent: true };
        }
        if (manuscript.currentRevisionId !== input.baseRevisionId) throw conflict();
        const [base] = await tx.select().from(manuscriptRevisions).where(and(
          eq(manuscriptRevisions.id, input.baseRevisionId),
          eq(manuscriptRevisions.projectId, input.projectId),
          eq(manuscriptRevisions.manuscriptId, input.manuscriptId)
        )).limit(1);
        if (!base) throw conflict();
        if (base.contentHash === contentHash) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "待审内容与当前版本相同" });
        }

        const [created] = await tx.insert(manuscriptProposals).values({
          projectId: input.projectId,
          manuscriptId: input.manuscriptId,
          baseRevisionId: input.baseRevisionId,
          proposalKind: "manual",
          contentHash,
          requestKey: input.requestKey,
          requestHash,
          title: input.title,
          summary: input.summary || null,
          createdBy: ctx.user.id
        });
        const proposalId = Number(created.insertId);
        await tx.insert(manuscriptProposalSections).values(sections.map((section) => ({
          ...section,
          projectId: input.projectId,
          manuscriptId: input.manuscriptId,
          proposalId
        })));
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user,
          context: ctx,
          action: "research_proposal.create",
          targetType: "manuscript_proposal",
          targetId: proposalId,
          after: { projectId: input.projectId, manuscriptId: input.manuscriptId, baseRevisionId: base.id, proposalKind: "manual", contentHash, sectionCount: sections.length }
        }));
        const [proposal] = await tx.select().from(manuscriptProposals).where(eq(manuscriptProposals.id, proposalId)).limit(1);
        return { proposal: proposalDto(proposal!), idempotent: false };
      });
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      if (duplicateCode(error)) {
        const [existing] = await db.select().from(manuscriptProposals).where(and(
          eq(manuscriptProposals.manuscriptId, input.manuscriptId),
          eq(manuscriptProposals.requestKey, input.requestKey)
        )).limit(1);
        return db.transaction(async (tx) => {
          await lockProjectAccess(tx, input.projectId, ctx.user.id, "write");
          const [existing] = await tx.select().from(manuscriptProposals).where(and(
            eq(manuscriptProposals.projectId, input.projectId),
            eq(manuscriptProposals.manuscriptId, input.manuscriptId),
            eq(manuscriptProposals.requestKey, input.requestKey)
          )).limit(1);
          if (existing?.proposalKind === "manual" && existing.requestHash === requestHash) {
            return { proposal: proposalDto(existing), idempotent: true };
          }
          throw conflict("请求已由其他操作处理，请刷新后查看");
        });
      }
      throw error;
    }
  }),

  createFromAgentRun: authedProcedure.input(manuscriptInput.extend({
    baseRevisionId: z.number().int().positive(),
    agentRunPublicId: z.string().uuid(),
    targetSectionKey: z.string().trim().min(1).max(64),
    requestKey: keySchema,
    title: z.string().trim().min(1).max(255),
    summary: z.string().trim().max(500).optional()
  })).mutation(async ({ input, ctx }) => {
    const requestHash = sha256(JSON.stringify({
      baseRevisionId: input.baseRevisionId,
      agentRunPublicId: input.agentRunPublicId,
      targetSectionKey: input.targetSectionKey,
      title: input.title,
      summary: input.summary || null
    }));
    try {
      return await db.transaction(async (tx) => {
        await lockProjectAccess(tx, input.projectId, ctx.user.id, "write");
        const [manuscript] = await tx.select().from(researchManuscripts).where(and(
          eq(researchManuscripts.id, input.manuscriptId),
          eq(researchManuscripts.projectId, input.projectId),
          isNull(researchManuscripts.archivedAt)
        )).limit(1).for("update");
        if (!manuscript?.currentRevisionId) throw manuscriptNotFound();

        const [existing] = await tx.select().from(manuscriptProposals).where(and(
          eq(manuscriptProposals.manuscriptId, input.manuscriptId),
          eq(manuscriptProposals.requestKey, input.requestKey)
        )).limit(1);
        if (existing) {
          if (existing.proposalKind !== "agent" || existing.requestHash !== requestHash) {
            throw conflict("同一请求标识不能用于不同的 Agent 待审内容");
          }
          return { proposal: proposalDto(existing), idempotent: true };
        }
        if (manuscript.currentRevisionId !== input.baseRevisionId) throw conflict();
        const [base] = await tx.select().from(manuscriptRevisions).where(and(
          eq(manuscriptRevisions.id, input.baseRevisionId),
          eq(manuscriptRevisions.projectId, input.projectId),
          eq(manuscriptRevisions.manuscriptId, input.manuscriptId)
        )).limit(1);
        if (!base) throw conflict();
        const baseSections = await tx.select().from(manuscriptSections)
          .where(and(
            eq(manuscriptSections.projectId, input.projectId),
            eq(manuscriptSections.manuscriptId, input.manuscriptId),
            eq(manuscriptSections.revisionId, input.baseRevisionId)
          )).orderBy(asc(manuscriptSections.sortOrder));
        if (!baseSections.some((section) => section.sectionKey === input.targetSectionKey)) {
          throw new TRPCError({ code: "NOT_FOUND", message: "目标章节不存在" });
        }

        const [boundRun] = await tx.select({ run: agentRuns, binding: agentRunResearchBindings })
          .from(agentRuns)
          .innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
          .where(and(eq(agentRuns.publicId, input.agentRunPublicId), eq(agentRuns.userId, ctx.user.id)))
          .limit(1).for("update");
        if (!boundRun) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
        }
        if (boundRun.run.status !== "completed" || !boundRun.run.answer ||
            boundRun.binding.projectId !== input.projectId ||
            boundRun.binding.manuscriptId !== input.manuscriptId ||
            boundRun.binding.inputRevisionId !== input.baseRevisionId ||
            boundRun.binding.outputProposalId) {
          throw conflict("Agent 任务未完成、血缘不匹配或已经生成过建议");
        }

        const sections = normalizeManuscriptSections(baseSections.map((section) => ({
          sectionKey: section.sectionKey,
          heading: section.heading,
          level: section.level,
          content: section.sectionKey === input.targetSectionKey ? boundRun.run.answer! : section.content
        })));
        const contentHash = manuscriptContentHash(sections);
        if (contentHash === base.contentHash) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Agent 输出与当前版本相同" });
        }
        const [created] = await tx.insert(manuscriptProposals).values({
          projectId: input.projectId,
          manuscriptId: input.manuscriptId,
          baseRevisionId: input.baseRevisionId,
          agentRunId: boundRun.run.id,
          proposalKind: "agent",
          contentHash,
          requestKey: input.requestKey,
          requestHash,
          title: input.title,
          summary: input.summary || null,
          createdBy: ctx.user.id
        });
        const proposalId = Number(created.insertId);
        await tx.insert(manuscriptProposalSections).values(sections.map((section) => ({
          ...section,
          projectId: input.projectId,
          manuscriptId: input.manuscriptId,
          proposalId
        })));
        const [updated] = await tx.update(agentRunResearchBindings).set({ outputProposalId: proposalId }).where(and(
          eq(agentRunResearchBindings.runId, boundRun.run.id),
          isNull(agentRunResearchBindings.outputProposalId)
        ));
        if (updated.affectedRows !== 1) throw conflict("Agent 建议已由其他请求保存");
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user,
          context: ctx,
          action: "research_proposal.create_from_agent",
          targetType: "manuscript_proposal",
          targetId: proposalId,
          after: {
            projectId: input.projectId,
            manuscriptId: input.manuscriptId,
            baseRevisionId: base.id,
            proposalKind: "agent",
            contentHash,
            sectionCount: sections.length,
            targetSectionKey: input.targetSectionKey
          }
        }));
        const [proposal] = await tx.select().from(manuscriptProposals).where(eq(manuscriptProposals.id, proposalId)).limit(1);
        return { proposal: proposalDto(proposal!), idempotent: false };
      });
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      if (duplicateCode(error)) {
        return db.transaction(async (tx) => {
          await lockProjectAccess(tx, input.projectId, ctx.user.id, "write");
          const [existing] = await tx.select().from(manuscriptProposals).where(and(
            eq(manuscriptProposals.projectId, input.projectId),
            eq(manuscriptProposals.manuscriptId, input.manuscriptId),
            eq(manuscriptProposals.requestKey, input.requestKey)
          )).limit(1);
          if (existing?.proposalKind === "agent" && existing.requestHash === requestHash) {
            return { proposal: proposalDto(existing), idempotent: true };
          }
          throw conflict("请求已由其他操作处理，请刷新后查看");
        });
      }
      throw error;
    }
  }),

  list: authedProcedure.input(manuscriptInput.extend({
    status: z.enum(["pending", "accepted", "rejected"]).optional(),
    limit: z.number().int().min(1).max(100).default(50)
  })).query(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      await lockProjectAccess(tx, input.projectId, ctx.user.id, "read");
      const filters = [
        eq(manuscriptProposals.projectId, input.projectId),
        eq(manuscriptProposals.manuscriptId, input.manuscriptId)
      ];
      if (input.status) filters.push(eq(manuscriptProposals.status, input.status));
      const [manuscript] = await tx.select({ currentRevisionId: researchManuscripts.currentRevisionId })
        .from(researchManuscripts).where(and(
          eq(researchManuscripts.id, input.manuscriptId),
          eq(researchManuscripts.projectId, input.projectId)
        )).limit(1);
      if (!manuscript) return { items: [] };
      const rows = await tx.select().from(manuscriptProposals).where(and(...filters))
        .orderBy(desc(manuscriptProposals.createdAt)).limit(input.limit);
      return {
        items: rows.map((proposal) => ({
          ...proposalDto(proposal),
          stale: proposal.status === "pending" && proposal.baseRevisionId !== manuscript.currentRevisionId
        }))
      };
    });
  }),

  byId: authedProcedure.input(proposalInput).query(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      await lockProjectAccess(tx, input.projectId, ctx.user.id, "read");
      const [proposal] = await tx.select().from(manuscriptProposals).where(and(
        eq(manuscriptProposals.id, input.proposalId),
        eq(manuscriptProposals.projectId, input.projectId),
        eq(manuscriptProposals.manuscriptId, input.manuscriptId)
      )).limit(1);
      if (!proposal) throw new TRPCError({ code: "NOT_FOUND", message: "待审建议不存在" });
      const proposed = await tx.select().from(manuscriptProposalSections)
        .where(eq(manuscriptProposalSections.proposalId, proposal.id))
        .orderBy(asc(manuscriptProposalSections.sortOrder));
      const base = await tx.select().from(manuscriptSections)
        .where(eq(manuscriptSections.revisionId, proposal.baseRevisionId))
        .orderBy(asc(manuscriptSections.sortOrder));
      const [manuscript] = await tx.select({ currentRevisionId: researchManuscripts.currentRevisionId })
        .from(researchManuscripts)
        .where(and(eq(researchManuscripts.id, input.manuscriptId), eq(researchManuscripts.projectId, input.projectId)))
        .limit(1);
      return {
        proposal: proposalDto(proposal),
        proposedSections: proposed.map(proposalSectionDto),
        stale: proposal.status === "pending" && proposal.baseRevisionId !== manuscript?.currentRevisionId,
        diff: manuscriptDiff(base, proposed)
      };
    });
  }),

  accept: authedProcedure.input(proposalInput.extend({
    proposalVersion: z.number().int().positive(),
    manuscriptVersion: z.number().int().positive(),
    decisionKey: keySchema,
    reviewNote: z.string().trim().max(500).optional()
  })).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      await lockProjectAccess(tx, input.projectId, ctx.user.id, "write");
      const [manuscript] = await tx.select().from(researchManuscripts).where(and(
        eq(researchManuscripts.id, input.manuscriptId),
        eq(researchManuscripts.projectId, input.projectId),
        isNull(researchManuscripts.archivedAt)
      )).limit(1).for("update");
      if (!manuscript?.currentRevisionId) throw manuscriptNotFound();
      const [proposal] = await tx.select().from(manuscriptProposals).where(and(
        eq(manuscriptProposals.id, input.proposalId),
        eq(manuscriptProposals.projectId, input.projectId),
        eq(manuscriptProposals.manuscriptId, input.manuscriptId)
      )).limit(1).for("update");
      if (!proposal) throw new TRPCError({ code: "NOT_FOUND", message: "待审建议不存在" });
      if (proposal.status === "accepted" && proposal.decisionKey === input.decisionKey && proposal.acceptedRevisionId) {
        const [accepted] = await tx.select().from(manuscriptRevisions).where(eq(manuscriptRevisions.id, proposal.acceptedRevisionId)).limit(1);
        if (!accepted) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "已接受版本快照不完整" });
        return { proposal: proposalDto(proposal), revision: revisionDto(accepted), version: manuscript.version, idempotent: true };
      }
      if (proposal.status !== "pending" || proposal.version !== input.proposalVersion) throw conflict("待审建议已经处理或版本已变化");
      if (manuscript.version !== input.manuscriptVersion || manuscript.currentRevisionId !== proposal.baseRevisionId) throw conflict();
      const [base] = await tx.select().from(manuscriptRevisions).where(eq(manuscriptRevisions.id, proposal.baseRevisionId)).limit(1);
      if (!base) throw conflict();
      const sections = await tx.select().from(manuscriptProposalSections)
        .where(eq(manuscriptProposalSections.proposalId, proposal.id)).orderBy(asc(manuscriptProposalSections.sortOrder));
      const recomputedHash = manuscriptContentHash(sections);
      if (sections.length === 0 || recomputedHash !== proposal.contentHash) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "待审建议快照校验失败" });
      }
      const [created] = await tx.insert(manuscriptRevisions).values({
        projectId: input.projectId,
        manuscriptId: input.manuscriptId,
        parentRevisionId: base.id,
        revisionNo: base.revisionNo + 1,
        contentHash: proposal.contentHash,
        idempotencyKey: input.decisionKey,
        changeSummary: proposal.summary || proposal.title,
        createdBy: ctx.user.id
      });
      const revisionId = Number(created.insertId);
      await tx.insert(manuscriptSections).values(sections.map(({ sectionKey, heading, level, sortOrder, content, contentHash }) => ({
        projectId: input.projectId,
        manuscriptId: input.manuscriptId,
        revisionId,
        sectionKey,
        heading,
        level,
        sortOrder,
        content,
        contentHash
      })));
      const [moved] = await tx.update(researchManuscripts).set({ currentRevisionId: revisionId, version: manuscript.version + 1 }).where(and(
        eq(researchManuscripts.id, manuscript.id),
        eq(researchManuscripts.version, manuscript.version),
        eq(researchManuscripts.currentRevisionId, base.id)
      ));
      if (moved.affectedRows !== 1) throw conflict();
      const [resolved] = await tx.update(manuscriptProposals).set({
        status: "accepted",
        version: proposal.version + 1,
        decisionKey: input.decisionKey,
        reviewNote: input.reviewNote || null,
        reviewedBy: ctx.user.id,
        acceptedRevisionId: revisionId,
        resolvedAt: new Date()
      }).where(and(
        eq(manuscriptProposals.id, proposal.id),
        eq(manuscriptProposals.status, "pending"),
        eq(manuscriptProposals.version, proposal.version)
      ));
      if (resolved.affectedRows !== 1) throw conflict("待审建议已经由其他操作处理");
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "research_proposal.accept",
        targetType: "manuscript_proposal",
        targetId: proposal.id,
        before: { status: proposal.status, baseRevisionId: base.id, revisionNo: base.revisionNo },
        after: { status: "accepted", acceptedRevisionId: revisionId, revisionNo: base.revisionNo + 1, contentHash: proposal.contentHash, sectionCount: sections.length }
      }));
      const [accepted] = await tx.select().from(manuscriptRevisions).where(eq(manuscriptRevisions.id, revisionId)).limit(1);
      const [acceptedProposal] = await tx.select().from(manuscriptProposals).where(eq(manuscriptProposals.id, proposal.id)).limit(1);
      if (!accepted || !acceptedProposal) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "建议接受结果未能回读" });
      return { proposal: proposalDto(acceptedProposal!), revision: revisionDto(accepted), version: manuscript.version + 1, idempotent: false };
    });
  }),

  reject: authedProcedure.input(proposalInput.extend({
    proposalVersion: z.number().int().positive(),
    decisionKey: keySchema,
    reviewNote: z.string().trim().min(1).max(500)
  })).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      await lockProjectAccess(tx, input.projectId, ctx.user.id, "write");
      const [proposal] = await tx.select().from(manuscriptProposals).where(and(
        eq(manuscriptProposals.id, input.proposalId),
        eq(manuscriptProposals.projectId, input.projectId),
        eq(manuscriptProposals.manuscriptId, input.manuscriptId)
      )).limit(1).for("update");
      if (!proposal) throw new TRPCError({ code: "NOT_FOUND", message: "待审建议不存在" });
      if (proposal.status === "rejected" && proposal.decisionKey === input.decisionKey) {
        return { proposal: proposalDto(proposal), idempotent: true };
      }
      if (proposal.status !== "pending" || proposal.version !== input.proposalVersion) throw conflict("待审建议已经处理或版本已变化");
      await tx.update(manuscriptProposals).set({
        status: "rejected",
        version: proposal.version + 1,
        decisionKey: input.decisionKey,
        reviewNote: input.reviewNote,
        reviewedBy: ctx.user.id,
        resolvedAt: new Date()
      }).where(and(eq(manuscriptProposals.id, proposal.id), eq(manuscriptProposals.status, "pending"), eq(manuscriptProposals.version, proposal.version)));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "research_proposal.reject",
        targetType: "manuscript_proposal",
        targetId: proposal.id,
        before: { status: proposal.status, baseRevisionId: proposal.baseRevisionId },
        after: { status: "rejected", reviewNotePresent: true }
      }));
      const [rejected] = await tx.select().from(manuscriptProposals).where(eq(manuscriptProposals.id, proposal.id)).limit(1);
      return { proposal: proposalDto(rejected!), idempotent: false };
    });
  }),

  restoreAsProposal: authedProcedure.input(manuscriptInput.extend({
    targetRevisionId: z.number().int().positive(),
    requestKey: keySchema,
    title: z.string().trim().min(1).max(255).optional(),
    summary: z.string().trim().max(500).optional()
  })).mutation(async ({ input, ctx }) => {
    const restoreTitle = input.title || null;
    const restoreSummary = input.summary || null;
    const requestHash = sha256(JSON.stringify({ targetRevisionId: input.targetRevisionId, title: restoreTitle, summary: restoreSummary }));
    return db.transaction(async (tx) => {
      await lockProjectAccess(tx, input.projectId, ctx.user.id, "write");
      const [manuscript] = await tx.select().from(researchManuscripts).where(and(
        eq(researchManuscripts.id, input.manuscriptId),
        eq(researchManuscripts.projectId, input.projectId),
        isNull(researchManuscripts.archivedAt)
      )).limit(1).for("update");
      if (!manuscript?.currentRevisionId) throw manuscriptNotFound();
      const [existing] = await tx.select().from(manuscriptProposals).where(and(
        eq(manuscriptProposals.manuscriptId, input.manuscriptId),
        eq(manuscriptProposals.requestKey, input.requestKey)
      )).limit(1);
      if (existing) {
        if (existing.proposalKind !== "restore" || existing.requestHash !== requestHash) {
          throw conflict("同一请求标识不能用于不同的恢复操作");
        }
        return { proposal: proposalDto(existing), idempotent: true };
      }
      if (input.targetRevisionId === manuscript.currentRevisionId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "目标版本已经是当前版本" });
      }
      const [target] = await tx.select().from(manuscriptRevisions).where(and(
        eq(manuscriptRevisions.id, input.targetRevisionId),
        eq(manuscriptRevisions.projectId, input.projectId),
        eq(manuscriptRevisions.manuscriptId, input.manuscriptId)
      )).limit(1);
      const [base] = await tx.select().from(manuscriptRevisions).where(eq(manuscriptRevisions.id, manuscript.currentRevisionId)).limit(1);
      if (!target || !base) throw new TRPCError({ code: "NOT_FOUND", message: "历史版本不存在" });
      const targetSections = await tx.select().from(manuscriptSections).where(eq(manuscriptSections.revisionId, target.id)).orderBy(asc(manuscriptSections.sortOrder));
      if (targetSections.length === 0) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "历史版本快照不完整" });
      const [created] = await tx.insert(manuscriptProposals).values({
        projectId: input.projectId,
        manuscriptId: input.manuscriptId,
        baseRevisionId: base.id,
        sourceRevisionId: target.id,
        proposalKind: "restore",
        contentHash: target.contentHash,
        requestKey: input.requestKey,
        requestHash,
        title: input.title || `恢复到 v${target.revisionNo}`,
        summary: input.summary || `以历史 v${target.revisionNo} 的正文创建待审建议`,
        createdBy: ctx.user.id
      });
      const proposalId = Number(created.insertId);
      await tx.insert(manuscriptProposalSections).values(targetSections.map(({ sectionKey, heading, level, sortOrder, content, contentHash }) => ({
        projectId: input.projectId,
        manuscriptId: input.manuscriptId,
        proposalId,
        sectionKey,
        heading,
        level,
        sortOrder,
        content,
        contentHash
      })));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "research_proposal.restore_create",
        targetType: "manuscript_proposal",
        targetId: proposalId,
        before: { currentRevisionId: base.id, revisionNo: base.revisionNo },
        after: { sourceRevisionId: target.id, sourceRevisionNo: target.revisionNo, contentHash: target.contentHash, sectionCount: targetSections.length }
      }));
      const [proposal] = await tx.select().from(manuscriptProposals).where(eq(manuscriptProposals.id, proposalId)).limit(1);
      return { proposal: proposalDto(proposal!), idempotent: false };
    });
  })
});
