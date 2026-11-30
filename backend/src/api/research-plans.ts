import { createHash, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNull, max, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  auditLogs,
  projectMembers,
  researchManuscripts,
  researchPlans,
  researchPlanVersions,
  researchProjects,
  sourceSnapshots
} from "../db/schema.js";
import { buildAuditRecord } from "../lib/audit.js";
import { kickAgentRun } from "../lib/agent-loop.js";
import { getResearchExecutionPreview, startAgentRun, toAgentRunView } from "../lib/agent-run-store.js";
import { resolveReadyResearchContextPacket } from "../lib/research-context-packet-store.js";
import {
  buildDefaultResearchPlan,
  generateResearchPlan,
  plannerProvenanceSummary,
  type ResearchPlannerProvenance
} from "../lib/research-model-planner.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import { assertGeneratedPlanContentVisible, generatedPlanContentVisible } from "../lib/research-generated-plan-visibility.js";
import { applyResearchPlanApprovalPolicy, researchApprovalNodeKeysSchema, validateResearchPlan } from "../lib/research-plan-contract.js";
import { authedProcedure, router } from "../trpc.js";

const uuid = z.string().uuid();
const planIdentity = z.object({ projectId: z.number().int().positive(), planId: uuid });
const editablePlan = z.object({
  title: z.string().trim().min(1).max(255),
  objective: z.string().trim().min(1).max(4_000),
  constraints: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  sourceRequirements: z.array(z.string().trim().min(1).max(500)).max(20).default([])
}).strict();
const startRunInput = planIdentity.extend({
  planVersionId: uuid,
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  requestKey: uuid,
  sessionId: z.string().min(1).max(120).refine((value) => !value.startsWith("expert-"), { message: "非法的会话标识" }),
  subject: z.string().trim().min(1).max(60).optional(),
  sourceSnapshotIds: z.array(z.number().int().positive()).max(50).default([]),
  executionConfirmation: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  contextPacketId: uuid.optional(),
  contextPacketHash: z.string().regex(/^[a-f0-9]{64}$/).optional()
}).strict().superRefine((value, ctx) => {
  if ((value.contextPacketId === undefined) !== (value.contextPacketHash === undefined)) {
    ctx.addIssue({ code: "custom", message: "上下文包 ID 与 hash 必须同时提供" });
  }
  if (value.contextPacketId && value.sourceSnapshotIds.length) {
    ctx.addIssue({ code: "custom", message: "使用上下文包时不能同时手工指定来源快照" });
  }
});

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stableValue(item)]));
  return value;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex");
}

export { buildDefaultResearchPlan };

function plannerChangeSummary(base: string, provenance: ResearchPlannerProvenance): string {
  if (provenance.source !== "deterministic_fallback") return base;
  return `${base}；${plannerProvenanceSummary(provenance)}`.slice(0, 500);
}

function affectedRows(result: unknown): number {
  return Number((result as { affectedRows?: number })?.affectedRows ?? 0);
}

function isDuplicateEntry(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const record = current as { code?: unknown; cause?: unknown };
    if (record.code === "ER_DUP_ENTRY") return true;
    current = record.cause;
  }
  return false;
}

async function publicPlanView(plan: typeof researchPlans.$inferSelect, version: typeof researchPlanVersions.$inferSelect,
  database: Pick<Parameters<Parameters<typeof db.transaction>[0]>[0], "select"> = db) {
  await assertGeneratedPlanContentVisible(database, plan.projectId, version.id);
  return {
    execution: getResearchExecutionPreview(),
    id: plan.publicId,
    projectId: plan.projectId,
    manuscriptId: plan.manuscriptId,
    inputRevisionId: plan.inputRevisionId,
    title: plan.title,
    objective: plan.objective,
    constraints: plan.constraints,
    status: plan.status,
    version: plan.version,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    currentVersion: {
      id: version.publicId,
      versionNo: version.versionNo,
      status: version.status,
      contentHash: version.contentHash,
      plan: version.planJson,
      topologicalOrder: version.topologicalOrder,
      modelAlias: version.modelAlias,
      modelMode: version.modelMode,
      promptVersion: version.promptVersion,
      schemaContractVersion: version.schemaContractVersion,
      plannerSource: version.promptVersion === "research-plan-deterministic-fallback-v1"
        ? "deterministic_fallback"
        : version.modelAlias === "deterministic-v1" ? "deterministic" : "model",
      changeSummary: version.changeSummary,
      decidedAt: version.decidedAt,
      createdAt: version.createdAt
    }
  };
}

async function getPlanOrThrow(projectId: number, publicId: string) {
  const [row] = await db.select({ plan: researchPlans, version: researchPlanVersions })
    .from(researchPlans).innerJoin(researchPlanVersions, eq(researchPlanVersions.id, researchPlans.currentVersionId))
    .where(and(eq(researchPlans.projectId, projectId), eq(researchPlans.publicId, publicId))).limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "研究计划不存在" });
  return row;
}

async function assertFrozenManuscript(input: { projectId: number; manuscriptId: number; manuscriptVersion: number; inputRevisionId: number }) {
  const [row] = await db.select({ version: researchManuscripts.version, currentRevisionId: researchManuscripts.currentRevisionId })
    .from(researchManuscripts).where(and(
      eq(researchManuscripts.id, input.manuscriptId),
      eq(researchManuscripts.projectId, input.projectId),
      isNull(researchManuscripts.archivedAt)
    )).limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "文稿不存在" });
  if (row.version !== input.manuscriptVersion || row.currentRevisionId !== input.inputRevisionId) {
    throw new TRPCError({ code: "CONFLICT", message: "文稿已经变化，请刷新后基于最新 revision 重新生成计划" });
  }
}

export const researchPlansRouter = router({
  create: authedProcedure.input(editablePlan.extend({
    projectId: z.number().int().positive(), manuscriptId: z.number().int().positive(),
    manuscriptVersion: z.number().int().positive(), inputRevisionId: z.number().int().positive(), requestKey: uuid
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    await assertFrozenManuscript(input);
    const requestHash = sha256({ ...input, requestKey: undefined });
    const [existing] = await db.select().from(researchPlans).where(and(
      eq(researchPlans.createdBy, ctx.user.id), eq(researchPlans.requestKey, input.requestKey)
    )).limit(1);
    if (existing) {
      if (existing.requestHash !== requestHash) throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同的研究计划" });
      const row = await getPlanOrThrow(existing.projectId, existing.publicId);
      return { plan: await publicPlanView(row.plan, row.version), created: false };
    }
    // 模型规划发生在数据库事务之前。失败时不会产生 plan/version 半成品；
    // 显式 fallback 也会带独立 promptVersion 和 changeSummary，不能冒充模型计划。
    const generated = await generateResearchPlan({
      title: input.title, objective: input.objective, constraints: input.constraints,
      sourceRequirements: input.sourceRequirements, userId: ctx.user.id
    });
    const { built, provenance } = generated;
    const planPublicId = randomUUID();
    let created = true;
    let persistedPublicId: string = planPublicId;
    try {
      await db.transaction(async (tx) => {
        // Planner 在事务外调用以避免长事务，但任何授权与冻结输入都可能在等待模型时变化。
        // 落库前按 project -> member -> manuscript 顺序重新加锁并校验，撤权、归档或修订
        // 一旦先提交，本次模型结果必须整体丢弃，不能留下计划/版本/审计半成品。
        const [liveProject] = await tx.select({ status: researchProjects.status }).from(researchProjects)
          .where(eq(researchProjects.id, input.projectId)).for("update").limit(1);
        const [liveMember] = await tx.select({ role: projectMembers.role }).from(projectMembers)
          .where(and(eq(projectMembers.projectId, input.projectId), eq(projectMembers.userId, ctx.user.id)))
          .for("update").limit(1);
        if (!liveProject || !liveMember) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
        if (liveMember.role !== "owner" && liveMember.role !== "editor") {
          throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权执行此操作" });
        }
        if (liveProject.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
        const [liveManuscript] = await tx.select({
          version: researchManuscripts.version,
          currentRevisionId: researchManuscripts.currentRevisionId,
          archivedAt: researchManuscripts.archivedAt
        }).from(researchManuscripts).where(and(
          eq(researchManuscripts.id, input.manuscriptId), eq(researchManuscripts.projectId, input.projectId)
        )).for("update").limit(1);
        if (!liveManuscript || liveManuscript.archivedAt) throw new TRPCError({ code: "NOT_FOUND", message: "文稿不存在" });
        if (liveManuscript.version !== input.manuscriptVersion || liveManuscript.currentRevisionId !== input.inputRevisionId) {
          throw new TRPCError({ code: "CONFLICT", message: "文稿已经变化，请刷新后基于最新 revision 重新生成计划" });
        }
        const [createdPlan] = await tx.insert(researchPlans).values({
          publicId: planPublicId, projectId: input.projectId, manuscriptId: input.manuscriptId,
          inputRevisionId: input.inputRevisionId, title: input.title, objective: input.objective,
          constraints: built.plan.constraints, requestedDeliverable: built.plan.deliverables,
          requestKey: input.requestKey, requestHash, createdBy: ctx.user.id
        });
        const planId = Number(createdPlan.insertId);
        const [createdVersion] = await tx.insert(researchPlanVersions).values({
          publicId: randomUUID(), projectId: input.projectId, planId, versionNo: 1,
          contentHash: built.contentHash, planJson: built.plan, topologicalOrder: built.topologicalOrder,
          modelAlias: provenance.modelAlias, modelMode: provenance.modelMode, promptVersion: provenance.promptVersion,
          schemaContractVersion: provenance.schemaContractVersion, requestKey: input.requestKey, requestHash,
          changeSummary: plannerChangeSummary("初始研究计划", provenance), createdBy: ctx.user.id
        });
        const versionId = Number(createdVersion.insertId);
        await tx.update(researchPlans).set({ currentVersionId: versionId }).where(eq(researchPlans.id, planId));
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user, context: ctx, action: "research_plan.create", targetType: "research_plan", targetId: planPublicId,
          after: {
            projectId: input.projectId, manuscriptId: input.manuscriptId, inputRevisionId: input.inputRevisionId,
            versionNo: 1, contentHash: built.contentHash, plannerSource: provenance.source,
            modelAlias: provenance.modelAlias, modelMode: provenance.modelMode,
            promptVersion: provenance.promptVersion, schemaContractVersion: provenance.schemaContractVersion,
            attemptCount: provenance.attemptCount, attemptedModelAlias: provenance.attemptedModelAlias,
            failureCategory: provenance.failureCategory
          }
        }));
      });
    } catch (error) {
      // 只允许唯一键竞争走幂等赢家读取。授权撤销、文稿变化、外键失败等错误
      // 必须原样中止，不能因为碰巧存在同 requestKey 的记录而被伪装成成功重放。
      if (!isDuplicateEntry(error)) throw error;
      let winner: typeof researchPlans.$inferSelect | undefined;
      for (let attempt = 0; attempt < 5 && !winner; attempt += 1) {
        [winner] = await db.select().from(researchPlans).where(and(
          eq(researchPlans.createdBy, ctx.user.id), eq(researchPlans.requestKey, input.requestKey)
        )).limit(1);
        // MySQL 可以先把败者从唯一键等待中唤醒，再让胜者事务对普通读可见。
        // 极短有界等待封住这个提交窗口；不重新调用 Planner，也不放宽唯一键。
        if (!winner) await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
      }
      if (!winner) throw error;
      if (winner.requestHash !== requestHash) throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同的研究计划" });
      created = false;
      persistedPublicId = winner.publicId;
    }
    const persisted = await getPlanOrThrow(input.projectId, persistedPublicId);
    return { plan: await publicPlanView(persisted.plan, persisted.version), created };
  }),

  list: authedProcedure.input(z.object({ projectId: z.number().int().positive(), manuscriptId: z.number().int().positive().optional() }))
    .query(async ({ input, ctx }) => {
      await requireProjectAccess(input.projectId, ctx.user.id, "read");
      const rows = await db.select({ plan: researchPlans, version: researchPlanVersions })
        .from(researchPlans).innerJoin(researchPlanVersions, eq(researchPlanVersions.id, researchPlans.currentVersionId))
        .where(and(eq(researchPlans.projectId, input.projectId), input.manuscriptId ? eq(researchPlans.manuscriptId, input.manuscriptId) : undefined))
        .orderBy(desc(researchPlans.updatedAt));
      const items: Awaited<ReturnType<typeof publicPlanView>>[] = [];
      for (const row of rows) {
        if (await generatedPlanContentVisible(db, row.plan.projectId, row.version.id)) {
          items.push(await publicPlanView(row.plan, row.version));
        }
      }
      return { items };
    }),

  byId: authedProcedure.input(planIdentity).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const row = await getPlanOrThrow(input.projectId, input.planId);
    return { plan: await publicPlanView(row.plan, row.version) };
  }),

  setApprovalPolicy: authedProcedure.input(planIdentity.extend({
    expectedPlanVersion: z.number().int().positive().max(2_147_483_646),
    parentVersionId: uuid, parentContentHash: z.string().regex(/^[a-f0-9]{64}$/),
    requestKey: uuid, requiredNodeKeys: researchApprovalNodeKeysSchema
  }).strict()).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const requiredNodeKeys = [...input.requiredNodeKeys].sort();
    const requestHash = sha256({ ...input, requiredNodeKeys, requestKey: undefined,
      operation: "approval_policy", actorId: ctx.user.id });
    return db.transaction(async (tx) => {
      const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
        .where(eq(researchProjects.id, input.projectId)).for("update").limit(1);
      const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
        .where(and(eq(projectMembers.projectId, input.projectId), eq(projectMembers.userId, ctx.user.id)))
        .for("update").limit(1);
      if (!project || !member) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
      if (member.role !== "owner" && member.role !== "editor") throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权调整执行前确认" });
      if (project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档" });
      const [plan] = await tx.select().from(researchPlans).where(and(
        eq(researchPlans.publicId, input.planId), eq(researchPlans.projectId, input.projectId)
      )).for("update").limit(1);
      if (!plan) throw new TRPCError({ code: "NOT_FOUND", message: "研究计划不存在" });
      if (plan.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "研究计划已归档" });
      const [parent] = await tx.select().from(researchPlanVersions).where(and(
        eq(researchPlanVersions.id, plan.currentVersionId ?? 0), eq(researchPlanVersions.planId, plan.id),
        eq(researchPlanVersions.projectId, input.projectId)
      )).for("update").limit(1);
      if (!parent) throw new TRPCError({ code: "CONFLICT", message: "研究计划当前版本不可用" });
      const [existing] = await tx.select().from(researchPlanVersions).where(and(
        eq(researchPlanVersions.planId, plan.id), eq(researchPlanVersions.requestKey, input.requestKey)
      )).limit(1);
      if (existing) {
        if (existing.requestHash !== requestHash) throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同的执行前确认策略" });
        return { plan: await publicPlanView(plan, parent, tx), created: false };
      }
      if (plan.version !== input.expectedPlanVersion || parent.publicId !== input.parentVersionId
        || parent.contentHash !== input.parentContentHash) throw new TRPCError({ code: "CONFLICT", message: "计划已变化，请刷新后重新核对确认节点" });
      if (parent.status !== "draft") throw new TRPCError({ code: "CONFLICT", message: "只能调整草稿计划的执行前确认，请先创建新计划版本" });
      try {
        if (validateResearchPlan(parent.planJson).contentHash !== parent.contentHash) throw new Error("Hash mismatch");
      } catch { throw new TRPCError({ code: "CONFLICT", message: "原计划内容无法校验" }); }
      let built: ReturnType<typeof applyResearchPlanApprovalPolicy>;
      try { built = applyResearchPlanApprovalPolicy(parent.planJson, requiredNodeKeys); }
      catch (error) { throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "执行前确认节点不合法" }); }
      const [latest] = await tx.select({ value: max(researchPlanVersions.versionNo) })
        .from(researchPlanVersions).where(eq(researchPlanVersions.planId, plan.id));
      const nextVersionNo = Number(latest?.value ?? parent.versionNo) + 1;
      if (!Number.isSafeInteger(nextVersionNo) || nextVersionNo > 2_147_483_647) throw new TRPCError({ code: "CONFLICT", message: "计划版本已达到上限" });
      const [inserted] = await tx.insert(researchPlanVersions).values({
        publicId: randomUUID(), projectId: input.projectId, planId: plan.id, versionNo: nextVersionNo,
        parentVersionId: parent.id, contentHash: built.contentHash, planJson: built.plan, topologicalOrder: built.topologicalOrder,
        modelAlias: parent.modelAlias, modelMode: "user", promptVersion: parent.promptVersion,
        schemaContractVersion: parent.schemaContractVersion, requestKey: input.requestKey, requestHash,
        changeSummary: "调整节点执行前人工确认", createdBy: ctx.user.id
      });
      const nextVersionId = Number(inserted.insertId);
      await tx.update(researchPlans).set({ currentVersionId: nextVersionId, version: sql`${researchPlans.version} + 1` })
        .where(eq(researchPlans.id, plan.id));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: "research_plan.approval_policy", targetType: "research_plan", targetId: input.planId,
        before: { versionNo: parent.versionNo, contentHash: parent.contentHash },
        after: { versionNo: nextVersionNo, contentHash: built.contentHash, requiredNodeKeys }
      }));
      const [nextVersion] = await tx.select().from(researchPlanVersions).where(eq(researchPlanVersions.id, nextVersionId)).limit(1);
      const [nextPlan] = await tx.select().from(researchPlans).where(eq(researchPlans.id, plan.id)).limit(1);
      if (!nextVersion || !nextPlan) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "研究计划保存失败" });
      return { plan: await publicPlanView(nextPlan, nextVersion, tx), created: true };
    });
  }),

  revise: authedProcedure.input(planIdentity.extend({
    expectedPlanVersion: z.number().int().positive(), parentVersionId: uuid, parentContentHash: z.string().length(64),
    requestKey: uuid, changeSummary: z.string().trim().min(1).max(500)
  }).merge(editablePlan)).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const built = buildDefaultResearchPlan(input);
    const requestHash = sha256({ ...input, requestKey: undefined });
    const row = await getPlanOrThrow(input.projectId, input.planId);
    const [existing] = await db.select().from(researchPlanVersions).where(and(
      eq(researchPlanVersions.planId, row.plan.id), eq(researchPlanVersions.requestKey, input.requestKey)
    )).limit(1);
    if (existing) {
      if (existing.requestHash !== requestHash) throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同的计划修订" });
      const current = await getPlanOrThrow(input.projectId, input.planId);
      return { plan: await publicPlanView(current.plan, current.version), created: false };
    }
    await db.transaction(async (tx) => {
      const [liveProject] = await tx.select({ status: researchProjects.status }).from(researchProjects)
        .where(eq(researchProjects.id, input.projectId)).for("update").limit(1);
      const [liveMember] = await tx.select({ role: projectMembers.role }).from(projectMembers)
        .where(and(eq(projectMembers.projectId, input.projectId), eq(projectMembers.userId, ctx.user.id)))
        .for("update").limit(1);
      if (!liveProject || !liveMember) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
      if (liveProject.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
      if (liveMember.role !== "owner" && liveMember.role !== "editor") {
        throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权修订研究计划" });
      }
      const [locked] = await tx.select({ id: researchPlans.id, version: researchPlans.version, currentVersionId: researchPlans.currentVersionId })
        .from(researchPlans).where(and(eq(researchPlans.id, row.plan.id), eq(researchPlans.projectId, input.projectId))).for("update").limit(1);
      const [parent] = await tx.select().from(researchPlanVersions).where(and(
        eq(researchPlanVersions.id, locked?.currentVersionId ?? 0), eq(researchPlanVersions.publicId, input.parentVersionId)
      )).limit(1);
      if (!locked || locked.version !== input.expectedPlanVersion || !parent || parent.contentHash !== input.parentContentHash) {
        throw new TRPCError({ code: "CONFLICT", message: "计划已经被其他页面修改，请刷新后重试" });
      }
      // 运行中约束预览也会为同一 plan 生成不可变 draft 版本，但不会移动
      // currentVersionId。普通修订必须在 plan 行锁内从全量版本取下一号，不能
      // 假设 current parent 一定是最大版本，否则会撞唯一键并泄漏成 500。
      const [latestVersion] = await tx.select({ value: max(researchPlanVersions.versionNo) })
        .from(researchPlanVersions).where(eq(researchPlanVersions.planId, locked.id));
      const nextVersion = Number(latestVersion?.value ?? parent.versionNo) + 1;
      const [created] = await tx.insert(researchPlanVersions).values({
        publicId: randomUUID(), projectId: input.projectId, planId: locked.id, versionNo: nextVersion,
        parentVersionId: parent.id, contentHash: built.contentHash, planJson: built.plan, topologicalOrder: built.topologicalOrder,
        modelAlias: "deterministic-v1", modelMode: "user", promptVersion: "research-plan-deterministic-v1",
        schemaContractVersion: "research-plan-v1", requestKey: input.requestKey, requestHash,
        changeSummary: input.changeSummary, createdBy: ctx.user.id
      });
      const nextVersionId = Number(created.insertId);
      if (parent.status === "approved") await tx.update(researchPlanVersions).set({ status: "superseded" }).where(eq(researchPlanVersions.id, parent.id));
      const [updated] = await tx.update(researchPlans).set({
        title: input.title, objective: input.objective, constraints: built.plan.constraints,
        requestedDeliverable: built.plan.deliverables, currentVersionId: nextVersionId,
        version: sql`${researchPlans.version} + 1`
      }).where(and(eq(researchPlans.id, locked.id), eq(researchPlans.version, input.expectedPlanVersion)));
      if (affectedRows(updated) !== 1) throw new TRPCError({ code: "CONFLICT", message: "计划已经被其他页面修改，请刷新后重试" });
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: "research_plan.revise", targetType: "research_plan", targetId: input.planId,
        before: { versionNo: parent.versionNo, contentHash: parent.contentHash }, after: { versionNo: nextVersion, contentHash: built.contentHash }
      }));
    });
    const current = await getPlanOrThrow(input.projectId, input.planId);
    return { plan: await publicPlanView(current.plan, current.version), created: true };
  }),

  decide: authedProcedure.input(planIdentity.extend({
    planVersionId: uuid, contentHash: z.string().length(64), decision: z.enum(["approve", "reject"]),
    decisionKey: uuid, reason: z.string().trim().max(500).optional()
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const decisionHash = sha256({ planVersionId: input.planVersionId, contentHash: input.contentHash, decision: input.decision, reason: input.reason ?? null });
    const row = await getPlanOrThrow(input.projectId, input.planId);
    await db.transaction(async (tx) => {
      const [liveProject] = await tx.select({ status: researchProjects.status }).from(researchProjects)
        .where(eq(researchProjects.id, input.projectId)).for("update").limit(1);
      const [liveMember] = await tx.select({ role: projectMembers.role }).from(projectMembers)
        .where(and(eq(projectMembers.projectId, input.projectId), eq(projectMembers.userId, ctx.user.id)))
        .for("update").limit(1);
      if (!liveProject || !liveMember) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
      if (liveProject.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
      if (liveMember.role !== "owner" && liveMember.role !== "editor") {
        throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权决定研究计划" });
      }
      const [livePlan] = await tx.select({ currentVersionId: researchPlans.currentVersionId, status: researchPlans.status })
        .from(researchPlans).where(and(eq(researchPlans.id, row.plan.id), eq(researchPlans.projectId, input.projectId)))
        .for("update").limit(1);
      if (!livePlan || livePlan.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "研究计划已归档或不可用" });
      const [version] = await tx.select().from(researchPlanVersions).where(and(
        eq(researchPlanVersions.id, livePlan.currentVersionId ?? 0), eq(researchPlanVersions.publicId, input.planVersionId),
        eq(researchPlanVersions.planId, row.plan.id), eq(researchPlanVersions.projectId, input.projectId)
      )).for("update").limit(1);
      if (!version || version.contentHash !== input.contentHash) throw new TRPCError({ code: "CONFLICT", message: "批准目标已经变化，请刷新并重新核对计划" });
      if (version.decisionKey) {
        if (version.decisionKey === input.decisionKey && version.decisionHash === decisionHash) return;
        throw new TRPCError({ code: "CONFLICT", message: "该计划版本已经完成决策；修改请生成新版本" });
      }
      if (version.status !== "draft") throw new TRPCError({ code: "CONFLICT", message: "只有草稿计划可以批准或驳回" });
      await tx.update(researchPlanVersions).set({
        status: input.decision === "approve" ? "approved" : "rejected", decisionKey: input.decisionKey,
        decisionHash, decidedBy: ctx.user.id, decidedAt: new Date()
      }).where(and(eq(researchPlanVersions.id, version.id), eq(researchPlanVersions.status, "draft")));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: `research_plan.${input.decision}`, targetType: "research_plan_version", targetId: input.planVersionId,
        before: { status: "draft", contentHash: input.contentHash }, after: { status: input.decision === "approve" ? "approved" : "rejected" }, reason: input.reason
      }));
    });
    const current = await getPlanOrThrow(input.projectId, input.planId);
    return { plan: await publicPlanView(current.plan, current.version) };
  }),

  startRun: authedProcedure.input(startRunInput).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const row = await getPlanOrThrow(input.projectId, input.planId);
    if (row.version.publicId !== input.planVersionId || row.version.contentHash !== input.contentHash || row.version.status !== "approved") {
      throw new TRPCError({ code: "CONFLICT", message: "只能启动当前且已批准的精确计划版本" });
    }
    const contextPacket = input.contextPacketId && input.contextPacketHash
      ? await resolveReadyResearchContextPacket({
          projectId: input.projectId,
          packetPublicId: input.contextPacketId,
          packetHash: input.contextPacketHash,
          planId: row.plan.id,
          planVersionId: row.version.id,
          planContentHash: row.version.contentHash
        })
      : null;
    let sourceSnapshotIds = contextPacket
      ? contextPacket.sourceSnapshotIds
      : [...new Set(input.sourceSnapshotIds)].sort((left, right) => left - right);
    if (!contextPacket && sourceSnapshotIds.length) {
      const valid = await db.select({ id: sourceSnapshots.id }).from(sourceSnapshots).where(and(
        eq(sourceSnapshots.projectId, input.projectId), inArray(sourceSnapshots.id, sourceSnapshotIds)
      ));
      if (valid.length !== sourceSnapshotIds.length) throw new TRPCError({ code: "BAD_REQUEST", message: "部分资料快照不属于当前科研项目" });
    } else if (!contextPacket) {
      // 界面启动批准计划时不要求用户手工挑数据库主键。自动冻结项目当前已有的
      // 不可变快照；运行建立后即使来源随后更新，本次执行仍只读取这一组 ID。
      const snapshots = await db.select({ id: sourceSnapshots.id }).from(sourceSnapshots)
        .where(eq(sourceSnapshots.projectId, input.projectId))
        .orderBy(desc(sourceSnapshots.retrievedAt), desc(sourceSnapshots.id))
        .limit(50);
      sourceSnapshotIds = snapshots.map((snapshot) => snapshot.id).sort((left, right) => left - right);
    }
    const started = await startAgentRun({
      userId: ctx.user.id, requestKey: input.requestKey, sessionId: input.sessionId,
      // 批准计划的权威输入是冻结 revision 与 source snapshots，不再拿站内导航库
      // 代替论文资料。通用 Agent 仍由 agentRuns.start 按规则选择只读导航工具。
      goal: row.plan.objective, subject: input.subject, plannedTools: [],
      researchContext: {
        ...(input.executionConfirmation ? { executionConfirmation: input.executionConfirmation } : {}),
        projectId: row.plan.projectId, manuscriptId: row.plan.manuscriptId, inputRevisionId: row.plan.inputRevisionId,
        sourceSnapshotIds,
        approvedPlan: { planId: row.plan.id, planVersionId: row.version.id, contentHash: row.version.contentHash },
        ...(contextPacket ? { contextPacket: { id: contextPacket.id, hash: contextPacket.hash } } : {})
      },
      auditRecord: buildAuditRecord({
        actor: ctx.user, context: ctx, action: "research_plan.start_run", targetType: "agent_run",
        after: {
          planId: input.planId,
          planVersionId: input.planVersionId,
          contentHash: input.contentHash,
          executionConfirmation: input.executionConfirmation ?? null,
          contextPacketBound: Boolean(contextPacket),
          contextPacketHash: contextPacket?.hash ?? null
        }
      })
    });
    void kickAgentRun(started.row.id);
    return { run: await toAgentRunView(started.row), created: started.created };
  })
});
