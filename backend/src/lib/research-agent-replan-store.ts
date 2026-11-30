import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { TRPCError } from "@trpc/server";
import { and, asc, count, eq, inArray, max, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { buildAuditRecord } from "./audit.js";
import {
  agentRunCommands,
  agentRunEvents,
  agentRunReplanNodes,
  agentRunReplans,
  agentRunResearchBindings,
  agentRuns,
  auditLogs,
  projectMembers,
  researchPlanNodeRuns,
  researchPlans,
  researchPlanVersions,
  researchProjects
} from "../db/schema.js";
import {
  applyResearchPlanGlobalConstraint,
  applyResearchPlanNodeConstraint,
  replaceResearchPlanGlobalConstraint,
  researchPlanNodeSpecHash,
  validateResearchPlan
} from "./research-plan-contract.js";
import { loadReadyResearchContextEvidence } from "./research-context-packet-store.js";
import { assertGeneratedPlanContentVisible } from "./research-generated-plan-visibility.js";
import type { CompiledRework } from "./research-replan-generation-contract.js";
import {
  assertNoActiveGeneration, assertGenerationForReplanApproval, generatedReplanVisible,
  lockGenerationForPreview, markGenerationReady, type GenerationLease
} from "./research-replan-generation-store.js";
import {
  deriveActiveResearchGlobalConstraints, ResearchConstraintLineageError, researchGlobalReplacementTarget,
  type ActiveResearchGlobalConstraint
} from "./research-global-constraint-lineage.js";

type AuditRecord = typeof auditLogs.$inferInsert;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Binding = typeof agentRunResearchBindings.$inferSelect;

async function activeGlobalConstraints(tx: Transaction, binding: Binding): Promise<ActiveResearchGlobalConstraint[]> {
  if (!binding.planId || !binding.planVersionId || !binding.planContentHash) throw new ResearchConstraintLineageError();
  const replans = await tx.select().from(agentRunReplans).where(and(
    eq(agentRunReplans.projectId, binding.projectId), eq(agentRunReplans.runId, binding.runId),
    eq(agentRunReplans.status, "approved")
  )).orderBy(asc(agentRunReplans.id)).limit(11).for("share");
  const versionIds = [...new Set([binding.planVersionId, ...replans.flatMap((row) => [row.basePlanVersionId, row.candidatePlanVersionId])])];
  const versions = await tx.select().from(researchPlanVersions).where(and(
    eq(researchPlanVersions.projectId, binding.projectId), eq(researchPlanVersions.planId, binding.planId),
    inArray(researchPlanVersions.id, versionIds)
  )).orderBy(asc(researchPlanVersions.id)).for("share");
  return deriveActiveResearchGlobalConstraints({ projectId: binding.projectId, runId: binding.runId,
    planId: binding.planId, currentVersionId: binding.planVersionId, currentContentHash: binding.planContentHash,
    replanCount: binding.replanCount, replans, versions });
}

async function replacementTarget(tx: Transaction, binding: Binding, replanId: string | number, constraintHash: string) {
  let active: ActiveResearchGlobalConstraint[];
  try { active = await activeGlobalConstraints(tx, binding); }
  catch (error) {
    if (!(error instanceof ResearchConstraintLineageError)) throw error;
    throw new TRPCError({ code: "CONFLICT", message: error.message });
  }
  const target = active.find((item) => typeof replanId === "number" ? item.internalReplanId === replanId : item.replanId === replanId);
  if (!target || target.constraintHash !== constraintHash) {
    throw new TRPCError({ code: "CONFLICT", message: "只能纠正本运行已批准且仍生效的全局约束，请刷新后重试" });
  }
  return target;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stableValue(item)]));
  return value;
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex");
}

function textHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function insertId(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { insertId?: number } | undefined)?.insertId ?? 0);
  return Number((result as { insertId?: number } | undefined)?.insertId ?? 0);
}

function forbiddenForRole(role: string): never {
  if (role === "reviewer" || role === "viewer") {
    throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权修改科研 Agent 运行" });
  }
  throw new TRPCError({ code: "NOT_FOUND", message: "科研 Agent 运行不存在" });
}

async function identity(runPublicId: string, userId: number) {
  const [row] = await db.select({
    runId: agentRuns.id,
    runUserId: agentRuns.userId,
    projectId: agentRunResearchBindings.projectId,
    planId: agentRunResearchBindings.planId,
    planVersionId: agentRunResearchBindings.planVersionId,
    planContentHash: agentRunResearchBindings.planContentHash,
    contextPacketId: agentRunResearchBindings.contextPacketId,
    contextPacketHash: agentRunResearchBindings.contextPacketHash
  }).from(agentRuns).innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .where(eq(agentRuns.publicId, runPublicId)).limit(1);
  if (!row || row.runUserId !== userId || !row.planId || !row.planVersionId || !row.planContentHash) {
    throw new TRPCError({ code: "NOT_FOUND", message: "科研 Agent 运行不存在" });
  }
  return row;
}

export interface ResearchAgentReplanView {
  id: string;
  scope: "node" | "plan";
  operation: "append" | "replace";
  replaces: { replanId: string; constraintHash: string; constraint: string } | null;
  replaceable: boolean;
  replacementBasePlanVersion: { id: string; hash: string } | null;
  targetNodeKey: string | null;
  constraint: string;
  status: "proposed" | "approved" | "rejected";
  version: number;
  constraintHash: string;
  previewHash: string;
  contextPacketInherited: boolean;
  basePlanVersion: { id: string; hash: string };
  candidatePlanVersion: { id: string; hash: string };
  nodes: Array<{
    nodeId: string | null;
    nodeKey: string;
    title: string;
    action: "reuse" | "rerun";
    direct: boolean;
  }>;
  createdAt: Date;
  decidedAt: Date | null;
}

async function replanView(projectId: number, runId: number, replanId: number,
  database: Pick<Transaction, "select"> = db): Promise<ResearchAgentReplanView> {
  const [row] = await database.select({
    replan: agentRunReplans,
    basePublicId: researchPlanVersions.publicId,
    baseHash: researchPlanVersions.contentHash
  }).from(agentRunReplans)
    .innerJoin(researchPlanVersions, eq(researchPlanVersions.id, agentRunReplans.basePlanVersionId))
    .where(and(eq(agentRunReplans.id, replanId), eq(agentRunReplans.projectId, projectId), eq(agentRunReplans.runId, runId)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "运行约束修订不存在" });
  const [candidate] = await database.select({ publicId: researchPlanVersions.publicId, planJson: researchPlanVersions.planJson })
    .from(researchPlanVersions).where(eq(researchPlanVersions.id, row.replan.candidatePlanVersionId)).limit(1);
  if (!candidate) throw new TRPCError({ code: "NOT_FOUND", message: "运行约束修订不存在" });
  const titles = new Map(validateResearchPlan(candidate.planJson).plan.nodes.map((node) => [node.key, node.title]));
  const impactRows = await database.select({
    nodeKey: agentRunReplanNodes.nodeKey,
    directChanged: agentRunReplanNodes.directChanged,
    reusable: agentRunReplanNodes.reusable,
    nodePublicId: researchPlanNodeRuns.publicId
  }).from(agentRunReplanNodes)
    .leftJoin(researchPlanNodeRuns, eq(researchPlanNodeRuns.id, agentRunReplanNodes.baseNodeRunId))
    .where(eq(agentRunReplanNodes.replanId, replanId)).orderBy(asc(agentRunReplanNodes.ordinal));
  const [replaced] = row.replan.replacesReplanId === null ? [] : await database.select({
    replanId: agentRunReplans.publicId, constraintHash: agentRunReplans.constraintHash, constraint: agentRunReplans.constraintText
  }).from(agentRunReplans).where(and(eq(agentRunReplans.projectId, projectId), eq(agentRunReplans.runId, runId),
    eq(agentRunReplans.id, row.replan.replacesReplanId), eq(agentRunReplans.constraintHash, row.replan.replacesConstraintHash!))).limit(1);
  const visible = await generatedReplanVisible(database, replanId);
  return {
    id: row.replan.publicId,
    scope: row.replan.scope,
    operation: row.replan.operation,
    replaces: visible ? replaced ?? null : null,
    replaceable: false,
    replacementBasePlanVersion: null,
    targetNodeKey: row.replan.targetNodeKey,
    constraint: visible ? row.replan.constraintText : "",
    status: row.replan.status,
    version: row.replan.version,
    constraintHash: row.replan.constraintHash,
    previewHash: row.replan.impactHash,
    contextPacketInherited: Boolean((await database.select({ value: agentRunResearchBindings.contextPacketId })
      .from(agentRunResearchBindings).where(eq(agentRunResearchBindings.runId, runId)).limit(1))[0]?.value),
    basePlanVersion: { id: row.basePublicId, hash: row.baseHash },
    candidatePlanVersion: { id: candidate.publicId, hash: row.replan.candidatePlanContentHash },
    nodes: impactRows.map((node) => ({
      nodeId: node.nodePublicId ?? null,
      nodeKey: node.nodeKey,
      title: titles.get(node.nodeKey) ?? node.nodeKey,
      action: node.reusable ? "reuse" : "rerun",
      direct: node.directChanged
    })),
    createdAt: row.replan.createdAt,
    decidedAt: row.replan.decidedAt
  };
}

export async function listOwnedResearchAgentReplans(input: { runPublicId: string; userId: number }) {
  const owner = await identity(input.runPublicId, input.userId);
  return db.transaction(async (tx) => {
    const [project] = await tx.select().from(researchProjects).where(eq(researchProjects.id, owner.projectId)).for("share").limit(1);
    const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
      .where(and(eq(projectMembers.projectId, owner.projectId), eq(projectMembers.userId, input.userId))).for("share").limit(1);
    const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, owner.runId)).for("share").limit(1);
    const [binding] = await tx.select().from(agentRunResearchBindings)
      .where(and(eq(agentRunResearchBindings.runId, owner.runId), eq(agentRunResearchBindings.projectId, owner.projectId))).for("share").limit(1);
    if (!project || !member || !run || run.userId !== input.userId || !binding?.planId || !binding.planVersionId) {
      throw new TRPCError({ code: "NOT_FOUND", message: "科研 Agent 运行不存在" });
    }
    const rows = await tx.select({ id: agentRunReplans.id }).from(agentRunReplans)
      .where(and(eq(agentRunReplans.projectId, owner.projectId), eq(agentRunReplans.runId, owner.runId)))
      .orderBy(asc(agentRunReplans.id)).for("share");
    const result: ResearchAgentReplanView[] = [];
    for (const row of rows) result.push(await replanView(owner.projectId, owner.runId, row.id, tx));
    if (project.status !== "active" || run.status !== "paused" || (member.role !== "owner" && member.role !== "editor")) return result;
    const [plan] = await tx.select().from(researchPlans).where(eq(researchPlans.id, binding.planId)).for("share").limit(1);
    const [version] = await tx.select().from(researchPlanVersions)
      .where(eq(researchPlanVersions.id, binding.planVersionId)).for("share").limit(1);
    if (!plan || plan.status !== "active" || plan.currentVersionId !== binding.planVersionId || !version
      || version.status !== "approved" || version.contentHash !== binding.planContentHash) return result;
    let active: ActiveResearchGlobalConstraint[];
    try { active = await activeGlobalConstraints(tx, binding); }
    catch (error) {
      // Keep history and rejection available even when an old branch cannot be
      // proven editable. Mutations fail closed with an explicit conflict.
      if (!(error instanceof ResearchConstraintLineageError)) throw error;
      return result;
    }
    const effective = new Set(active.map((item) => item.replanId));
    return result.map((item) => effective.has(item.id) ? { ...item, replaceable: true,
      replacementBasePlanVersion: { id: version.publicId, hash: version.contentHash } } : item);
  });
}

type ResearchAgentReplanInput = {
  runPublicId: string;
  userId: number;
  expectedRunVersion: number;
  requestKey: string;
  constraint: string;
  auditRecord?: AuditRecord;
} & ({ scope?: "node"; operation?: never; nodePublicId: string; expectedNodeVersion: number }
  | { scope: "plan"; operation?: never; expectedPlanVersionId: string; expectedPlanContentHash: string }
  | { scope: "plan"; operation: "replace"; expectedPlanVersionId: string; expectedPlanContentHash: string;
      targetReplanId: string; expectedTargetConstraintHash: string });

async function proposeResearchAgentReplanInTransaction(
  tx: Transaction, input: ResearchAgentReplanInput, owner: { runId: number; projectId: number },
  generation?: { publicId: string; inputHash: string; compiled: CompiledRework; modelAlias: string }
) {
  const scope = input.scope ?? "node";
  const replacing = input.operation === "replace";
  const requestHash = generation ? hash({ contract: "research-replan-generation-preview.v1",
    generationId: generation.publicId, inputHash: generation.inputHash,
    constraintHash: generation.compiled.constraintHash }) : hash({
    runPublicId: input.runPublicId,
    ...(input.scope === "plan" ? {
      scope: "plan", actorId: input.userId, expectedPlanVersionId: input.expectedPlanVersionId,
      expectedPlanContentHash: input.expectedPlanContentHash,
      ...(replacing ? { contract: "research-global-replacement-request.v1", operation: "replace",
        targetReplanId: input.targetReplanId, expectedTargetConstraintHash: input.expectedTargetConstraintHash } : {})
    } : { nodePublicId: input.nodePublicId, expectedNodeVersion: input.expectedNodeVersion }),
    expectedRunVersion: input.expectedRunVersion,
    constraint: input.constraint.normalize("NFKC").trim().replace(/\s+/gu, " ")
  });
  let replanId = 0;
  let idempotent = false;
  {
    const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
      .where(eq(researchProjects.id, owner.projectId)).for("update").limit(1);
    const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
      .where(and(eq(projectMembers.projectId, owner.projectId), eq(projectMembers.userId, input.userId)))
      .for("update").limit(1);
    if (!project || !member) throw new TRPCError({ code: "NOT_FOUND", message: "科研 Agent 运行不存在" });
    if (project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档，不能修订运行约束" });
    if (member.role !== "owner" && member.role !== "editor") forbiddenForRole(member.role);
    const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, owner.runId)).for("update").limit(1);
    const [binding] = await tx.select().from(agentRunResearchBindings)
      .where(and(eq(agentRunResearchBindings.runId, owner.runId), eq(agentRunResearchBindings.projectId, owner.projectId)))
      .for("update").limit(1);
    if (!run || run.userId !== input.userId || !binding?.planId || !binding.planVersionId || !binding.planContentHash) {
      throw new TRPCError({ code: "NOT_FOUND", message: "科研 Agent 运行不存在" });
    }
    if (run.status !== "paused") throw new TRPCError({ code: "CONFLICT", message: "只有已暂停的科研运行可以修订约束" });
    if (run.version !== input.expectedRunVersion) throw new TRPCError({ code: "CONFLICT", message: "运行版本已经变化，请刷新后重试" });
    const [existing] = await tx.select().from(agentRunReplans).where(and(
      eq(agentRunReplans.runId, run.id), eq(agentRunReplans.requestKey, input.requestKey)
    )).limit(1);
    if (existing) {
      if (existing.requestHash !== requestHash) throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同的运行约束" });
      replanId = existing.id;
      idempotent = true;
      return { replanId, idempotent };
    }
    if (!generation) await assertNoActiveGeneration(tx, run.id);
    const [activePreview] = await tx.select({ publicId: agentRunReplans.publicId }).from(agentRunReplans)
      .where(and(eq(agentRunReplans.runId, run.id), eq(agentRunReplans.status, "proposed")))
      .for("update").limit(1);
    if (activePreview) {
      throw new TRPCError({ code: "CONFLICT", message: "当前运行已有待决定的约束预览，请先批准或拒绝" });
    }
    if (binding.replanCount >= 10 || binding.constraintBytes >= 65_535) {
      throw new TRPCError({ code: "CONFLICT", message: "本次运行的约束修订预算已经用完，请新建运行" });
    }
    const [replanTotal] = await tx.select({ value: count() }).from(agentRunReplans)
      .where(eq(agentRunReplans.runId, run.id));
    if (Number(replanTotal?.value ?? 0) >= 20) {
      throw new TRPCError({ code: "CONFLICT", message: "本次运行已经达到约束预览数量上限，请新建运行" });
    }
    const [plan] = await tx.select().from(researchPlans).where(and(
      eq(researchPlans.id, binding.planId), eq(researchPlans.projectId, owner.projectId)
    )).for("update").limit(1);
    const [baseVersion] = await tx.select().from(researchPlanVersions).where(and(
      eq(researchPlanVersions.id, binding.planVersionId), eq(researchPlanVersions.planId, binding.planId),
      eq(researchPlanVersions.contentHash, binding.planContentHash)
    )).for("update").limit(1);
    if (!plan || plan.status !== "active" || plan.currentVersionId !== binding.planVersionId || !baseVersion || baseVersion.status !== "approved") {
      throw new TRPCError({ code: "CONFLICT", message: "运行绑定的计划版本已经变化" });
    }
    if (input.scope === "plan" && (baseVersion.publicId !== input.expectedPlanVersionId
      || baseVersion.contentHash !== input.expectedPlanContentHash)) {
      throw new TRPCError({ code: "CONFLICT", message: "运行绑定的计划版本已经变化，请刷新后重试" });
    }
    try {
      if (validateResearchPlan(baseVersion.planJson).contentHash !== baseVersion.contentHash) throw new Error("Hash mismatch");
    } catch { throw new TRPCError({ code: "CONFLICT", message: "原计划内容无法校验" }); }
    const baseNodes = await tx.select().from(researchPlanNodeRuns).where(and(
      eq(researchPlanNodeRuns.runId, run.id), eq(researchPlanNodeRuns.planVersionId, binding.planVersionId)
    )).orderBy(asc(researchPlanNodeRuns.ordinal)).for("update");
    let targetNodeKey: string | null = null;
    if (input.scope !== "plan") {
      const target = baseNodes.find((node) => node.publicId === input.nodePublicId);
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "计划节点不存在" });
      if (target.version !== input.expectedNodeVersion) throw new TRPCError({ code: "CONFLICT", message: "计划节点版本已经变化，请刷新后重试" });
      targetNodeKey = target.nodeKey;
    }
    const replacement = replacing
      ? await replacementTarget(tx, binding, input.targetReplanId, input.expectedTargetConstraintHash) : null;
    let applied: ReturnType<typeof applyResearchPlanNodeConstraint> | ReturnType<typeof applyResearchPlanGlobalConstraint>
      | ReturnType<typeof replaceResearchPlanGlobalConstraint>;
    try {
      applied = replacement
        ? replaceResearchPlanGlobalConstraint({ plan: baseVersion.planJson, constraint: input.constraint,
          target: researchGlobalReplacementTarget(replacement) }) : scope === "plan"
        ? applyResearchPlanGlobalConstraint({ plan: baseVersion.planJson, constraint: input.constraint })
        : applyResearchPlanNodeConstraint({ plan: baseVersion.planJson, targetNodeKey: targetNodeKey!, constraint: input.constraint });
    } catch (error) { throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "约束不合法" }); }
    if (generation && (applied.normalizedConstraint !== generation.compiled.constraint
      || applied.preview.basePlanHash !== generation.compiled.basePlanContentHash
      || applied.preview.candidatePlanHash !== generation.compiled.candidatePlanContentHash
      || applied.preview.impactHash !== generation.compiled.impactHash)) {
      throw new TRPCError({ code: "CONFLICT", message: "生成建议与当前计划无法核验" });
    }
    if (!applied.changed) throw new TRPCError({ code: "CONFLICT", message: "该约束已经存在，没有产生新的影响集" });
    if (scope === "plan" && (baseNodes.length !== applied.preview.nodes.length || applied.preview.nodes.some((impact) => {
      const node = baseNodes.find((value) => value.nodeKey === impact.key);
      return !node || node.status === "superseded" || node.nodeSpecHash !== impact.baseNodeSpecHash
        || node.executionBasisHash !== impact.baseExecutionBasisHash;
    }))) throw new TRPCError({ code: "CONFLICT", message: "原运行的节点执行依据无法校验，请新建运行" });
    const constraintBytes = Buffer.byteLength(applied.normalizedConstraint, "utf8");
    if (binding.constraintBytes + constraintBytes > 65_535) {
      throw new TRPCError({ code: "CONFLICT", message: "本次运行的约束修订预算已经用完，请新建运行" });
    }
    const [latestVersion] = await tx.select({ value: max(researchPlanVersions.versionNo) })
      .from(researchPlanVersions).where(eq(researchPlanVersions.planId, binding.planId));
    const nextVersionNo = Number(latestVersion?.value ?? baseVersion.versionNo) + 1;
    if (!Number.isSafeInteger(nextVersionNo) || nextVersionNo > 2_147_483_647) {
      throw new TRPCError({ code: "CONFLICT", message: "计划版本已达到上限" });
    }
    const versionResult = await tx.insert(researchPlanVersions).values({
      publicId: randomUUID(), projectId: owner.projectId, planId: binding.planId,
      versionNo: nextVersionNo, parentVersionId: baseVersion.id, status: "draft",
      contentHash: applied.preview.candidatePlanHash, planJson: applied.candidatePlan,
      topologicalOrder: validateResearchPlan(applied.candidatePlan).topologicalOrder,
      modelAlias: generation?.modelAlias ?? "deterministic-replan-v1", modelMode: generation ? "json" : "user",
      promptVersion: generation ? "research-replan-generation-json.v1" : "research-runtime-constraint-v1",
      schemaContractVersion: "research-plan-v1",
      requestKey: input.requestKey, requestHash, changeSummary: generation ? "依据草稿与反馈生成重做方案" : replacing ? "运行中纠正全局约束"
        : scope === "plan" ? "运行中追加全局约束" : "运行中追加节点约束",
      createdBy: input.userId
    });
    const candidateVersionId = insertId(versionResult);
    const replanResult = await tx.insert(agentRunReplans).values({
      publicId: randomUUID(), projectId: owner.projectId, runId: run.id, planId: binding.planId,
      basePlanVersionId: baseVersion.id, basePlanContentHash: baseVersion.contentHash,
      candidatePlanVersionId: candidateVersionId, candidatePlanContentHash: applied.preview.candidatePlanHash,
      scope, targetNodeKey, constraintText: applied.normalizedConstraint,
      operation: replacing ? "replace" : "append", replacesReplanId: replacement?.internalReplanId ?? null,
      replacesConstraintHash: replacement?.constraintHash ?? null,
      constraintHash: textHash(applied.normalizedConstraint), constraintBytes,
      impactHash: applied.preview.impactHash, baseRunVersion: run.version, baseBindingVersion: binding.version,
      requestKey: input.requestKey, requestHash, createdBy: input.userId
    });
    replanId = insertId(replanResult);
    const impactByKey = new Map(applied.preview.nodes.map((node) => [node.key, node]));
    await tx.insert(agentRunReplanNodes).values(baseNodes.map((node) => {
      const impact = impactByKey.get(node.nodeKey)!;
      const reusable = !impact.affected && node.status === "succeeded"
        && Boolean(node.executionBasisHash) && node.executionBasisHash === impact.baseExecutionBasisHash
        && impact.baseExecutionBasisHash === impact.candidateExecutionBasisHash;
      return {
        projectId: owner.projectId, runId: run.id, replanId, nodeKey: node.nodeKey, ordinal: node.ordinal,
        baseNodeRunId: node.executionBasisHash ? node.id : null,
        directChanged: impact.directChanged, affected: impact.affected, reusable,
        baseNodeSpecHash: node.executionBasisHash ? node.nodeSpecHash : null,
        candidateNodeSpecHash: impact.candidateNodeSpecHash,
        baseExecutionBasisHash: node.executionBasisHash,
        candidateExecutionBasisHash: impact.candidateExecutionBasisHash
      };
    }));
    await tx.insert(agentRunEvents).values({
      runId: run.id, eventType: "status",
      payload: { status: "paused", phase: "replan_preview", previewHash: applied.preview.impactHash, affectedCount: applied.preview.affected.length }
    });
    if (input.auditRecord) await tx.insert(auditLogs).values(input.auditRecord);
  }
  return { replanId, idempotent };
}

export async function proposeOwnedResearchAgentReplan(input: ResearchAgentReplanInput) {
  const owner = await identity(input.runPublicId, input.userId);
  const result = await db.transaction((tx) => proposeResearchAgentReplanInTransaction(tx, input, owner));
  return { replan: await replanView(owner.projectId, owner.runId, result.replanId), idempotent: result.idempotent };
}

export async function completeGenerationPreview(lease: GenerationLease): Promise<{
  generationId: string; replanId: string;
}> {
  return db.transaction(async (tx) => {
    const { frozen, compiled, inputHash, generationPublicId } = await lockGenerationForPreview(tx, lease);
    const result = await proposeResearchAgentReplanInTransaction(tx, {
      runPublicId: frozen.run.publicId, userId: frozen.run.userId,
      expectedRunVersion: frozen.run.version, scope: "node", nodePublicId: frozen.draft.publicId,
      expectedNodeVersion: frozen.draft.version, requestKey: generationPublicId, constraint: compiled.constraint,
      auditRecord: buildAuditRecord({ actor: null, action: "research_agent.replan_generated",
        targetType: "agent_run", targetId: frozen.run.publicId, outcome: "success",
        after: { generationId: generationPublicId, inputHash, constraintHash: compiled.constraintHash } })
    }, { runId: frozen.run.id, projectId: frozen.binding.projectId }, {
      publicId: generationPublicId, inputHash, compiled, modelAlias: frozen.execution.config.modelId!
    });
    await markGenerationReady(tx, { lease, replanId: result.replanId });
    const [replan] = await tx.select({ publicId: agentRunReplans.publicId })
      .from(agentRunReplans).where(eq(agentRunReplans.id, result.replanId)).limit(1);
    if (!replan) throw new Error("REPLAN_GENERATION_PREVIEW_MISSING");
    return { generationId: generationPublicId, replanId: replan.publicId };
  });
}

export async function decideOwnedResearchAgentReplan(input: {
  runPublicId: string;
  replanPublicId: string;
  userId: number;
  decision: "approve" | "reject";
  expectedRunVersion: number;
  expectedReplanVersion: number;
  previewHash: string;
  requestKey: string;
  reason?: string;
  auditRecord?: AuditRecord;
}) {
  const owner = await identity(input.runPublicId, input.userId);
  const decisionHash = hash({
    replanPublicId: input.replanPublicId, decision: input.decision,
    expectedRunVersion: input.expectedRunVersion, expectedReplanVersion: input.expectedReplanVersion,
    previewHash: input.previewHash, reason: input.reason?.trim() ?? null
  });
  if (input.decision === "approve" && owner.contextPacketId && owner.contextPacketHash) {
    const current = await loadReadyResearchContextEvidence({
      projectId: owner.projectId, packetId: owner.contextPacketId, packetHash: owner.contextPacketHash
    });
    if (!current) throw new TRPCError({ code: "CONFLICT", message: "原计划继承的上下文包已经失效，请新建运行" });
  }
  let replanId = 0;
  let commandId = "";
  let idempotent = false;
  await db.transaction(async (tx) => {
    const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
      .where(eq(researchProjects.id, owner.projectId)).for("update").limit(1);
    const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
      .where(and(eq(projectMembers.projectId, owner.projectId), eq(projectMembers.userId, input.userId)))
      .for("update").limit(1);
    if (!project || !member) throw new TRPCError({ code: "NOT_FOUND", message: "科研 Agent 运行不存在" });
    if (project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档，不能决定运行约束" });
    if (member.role !== "owner" && member.role !== "editor") forbiddenForRole(member.role);
    const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, owner.runId)).for("update").limit(1);
    const [binding] = await tx.select().from(agentRunResearchBindings)
      .where(and(eq(agentRunResearchBindings.runId, owner.runId), eq(agentRunResearchBindings.projectId, owner.projectId)))
      .for("update").limit(1);
    if (!run || run.userId !== input.userId || !binding?.planId || !binding.planVersionId || !binding.planContentHash) {
      throw new TRPCError({ code: "NOT_FOUND", message: "科研 Agent 运行不存在" });
    }
    if (run.status !== "paused") throw new TRPCError({ code: "CONFLICT", message: "只有已暂停的科研运行可以决定约束修订" });
    const [replan] = await tx.select().from(agentRunReplans).where(and(
      eq(agentRunReplans.publicId, input.replanPublicId), eq(agentRunReplans.projectId, owner.projectId),
      eq(agentRunReplans.runId, run.id)
    )).for("update").limit(1);
    if (!replan) throw new TRPCError({ code: "NOT_FOUND", message: "运行约束修订不存在" });
    replanId = replan.id;
    if (replan.decisionKey) {
      if (replan.decisionKey !== input.requestKey || replan.decisionHash !== decisionHash) {
        throw new TRPCError({ code: "CONFLICT", message: "该运行约束已经完成不同的决定" });
      }
      const [existingCommand] = await tx.select({ publicId: agentRunCommands.publicId }).from(agentRunCommands)
        .where(and(eq(agentRunCommands.runId, run.id), eq(agentRunCommands.requestKey, input.requestKey))).limit(1);
      commandId = existingCommand?.publicId ?? "";
      idempotent = true;
      return;
    }
    if (run.version !== input.expectedRunVersion || replan.version !== input.expectedReplanVersion
      || replan.impactHash !== input.previewHash) {
      throw new TRPCError({ code: "CONFLICT", message: "运行或影响预览已经变化，请刷新后重试" });
    }
    if (binding.version !== replan.baseBindingVersion || binding.planVersionId !== replan.basePlanVersionId
      || binding.planContentHash !== replan.basePlanContentHash) {
      throw new TRPCError({ code: "CONFLICT", message: "运行绑定的计划版本已经变化" });
    }
    const [plan] = await tx.select().from(researchPlans).where(and(
      eq(researchPlans.id, binding.planId), eq(researchPlans.projectId, owner.projectId)
    )).for("update").limit(1);
    const [baseVersion] = await tx.select().from(researchPlanVersions)
      .where(eq(researchPlanVersions.id, replan.basePlanVersionId)).for("update").limit(1);
    const [candidateVersion] = await tx.select().from(researchPlanVersions)
      .where(eq(researchPlanVersions.id, replan.candidatePlanVersionId)).for("update").limit(1);
    const candidateMatches = Boolean(plan && baseVersion && candidateVersion
      && baseVersion.planId === plan.id && baseVersion.projectId === owner.projectId
      && candidateVersion.planId === plan.id && candidateVersion.projectId === owner.projectId
      && candidateVersion.parentVersionId === baseVersion.id
      && candidateVersion.status === "draft"
      && candidateVersion.contentHash === replan.candidatePlanContentHash);
    if (!candidateMatches) {
      throw new TRPCError({ code: "CONFLICT", message: "候选计划已经变化" });
    }
    // 批准会切换 plan/binding，必须仍基于当前已批准 head。拒绝只终止尚未
    // 应用的候选，不写 plan/binding；即使 plan head 已被另一个合法修订推进，
    // 也要允许把陈旧 preview 收口，避免永久 proposed 阻塞后续操作。
    if (input.decision === "approve"
      && (plan!.status !== "active" || plan!.currentVersionId !== baseVersion!.id || baseVersion!.status !== "approved")) {
      throw new TRPCError({ code: "CONFLICT", message: "候选计划已经变化" });
    }
    if (input.decision === "approve") await assertGeneratedPlanContentVisible(tx, owner.projectId, candidateVersion!.id);
    const [collidingCommand] = await tx.select({ id: agentRunCommands.id }).from(agentRunCommands)
      .where(and(eq(agentRunCommands.runId, run.id), eq(agentRunCommands.requestKey, input.requestKey)))
      .limit(1);
    if (collidingCommand) {
      throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同的运行命令" });
    }
    const commandPublicId = randomUUID();
    const commandResult = await tx.insert(agentRunCommands).values({
      publicId: commandPublicId, projectId: owner.projectId, runId: run.id, replanId: replan.id,
      commandType: "replan", requestKey: input.requestKey, requestHash: decisionHash,
      expectedRunVersion: input.expectedRunVersion, status: "applied", actorId: input.userId,
      reason: input.reason?.trim() || null,
      safeResult: { decision: input.decision, replanId: replan.publicId, previewHash: replan.impactHash },
      appliedAt: new Date()
    });
    if (!insertId(commandResult)) throw new Error("REPLAN_COMMAND_NOT_INSERTED");
    commandId = commandPublicId;
    const now = new Date();
    if (input.decision === "approve") {
      await assertGenerationForReplanApproval(tx, replan.id);
      let candidate: ReturnType<typeof validateResearchPlan>;
      let verified: ReturnType<typeof applyResearchPlanNodeConstraint> | ReturnType<typeof applyResearchPlanGlobalConstraint>
        | ReturnType<typeof replaceResearchPlanGlobalConstraint>;
      const replacement = replan.operation === "replace"
        ? await replacementTarget(tx, binding, replan.replacesReplanId!, replan.replacesConstraintHash!) : null;
      try {
        candidate = validateResearchPlan(candidateVersion.planJson);
        if (validateResearchPlan(baseVersion.planJson).contentHash !== replan.basePlanContentHash
          || candidate.contentHash !== replan.candidatePlanContentHash) throw new Error("Hash mismatch");
        if (textHash(replan.constraintText) !== replan.constraintHash
          || Buffer.byteLength(replan.constraintText, "utf8") !== replan.constraintBytes) throw new Error("Constraint mismatch");
        verified = replacement
          ? replaceResearchPlanGlobalConstraint({ plan: baseVersion.planJson, constraint: replan.constraintText,
            target: researchGlobalReplacementTarget(replacement) }) : replan.scope === "plan"
          ? applyResearchPlanGlobalConstraint({ plan: baseVersion.planJson, constraint: replan.constraintText })
          : applyResearchPlanNodeConstraint({ plan: baseVersion.planJson, targetNodeKey: replan.targetNodeKey!, constraint: replan.constraintText });
        if (!verified.changed || verified.preview.impactHash !== replan.impactHash
          || verified.preview.candidatePlanHash !== candidate.contentHash
          || (replacement && (verified.normalizedConstraint !== replan.constraintText
            || !isDeepStrictEqual(verified.candidatePlan, candidateVersion.planJson)))) throw new Error("Impact mismatch");
      } catch { throw new TRPCError({ code: "CONFLICT", message: "候选计划与影响预览无法校验" }); }
      const impactRows = await tx.select().from(agentRunReplanNodes)
        .where(eq(agentRunReplanNodes.replanId, replan.id)).orderBy(asc(agentRunReplanNodes.ordinal)).for("update");
      const baseNodes = await tx.select().from(researchPlanNodeRuns).where(and(
        eq(researchPlanNodeRuns.runId, run.id), eq(researchPlanNodeRuns.planVersionId, baseVersion.id)
      )).orderBy(asc(researchPlanNodeRuns.ordinal)).for("update");
      if (impactRows.length !== verified.preview.nodes.length || baseNodes.length !== verified.preview.nodes.length
        || verified.preview.nodes.some((expected) => {
          const actual = impactRows.find((row) => row.nodeKey === expected.key);
          const base = baseNodes.find((row) => row.nodeKey === expected.key);
          return !actual || actual.directChanged !== expected.directChanged || actual.affected !== expected.affected
            || actual.candidateNodeSpecHash !== expected.candidateNodeSpecHash
            || actual.candidateExecutionBasisHash !== expected.candidateExecutionBasisHash
            || (actual.reusable && (expected.affected || !expected.reusable))
            || (replan.scope === "plan" && (!base || base.status === "superseded"
              || actual.baseNodeRunId !== base.id
              || base.nodeSpecHash !== expected.baseNodeSpecHash
              || base.executionBasisHash !== expected.baseExecutionBasisHash
              || actual.baseNodeSpecHash !== base.nodeSpecHash
              || actual.baseExecutionBasisHash !== base.executionBasisHash));
        })) throw new TRPCError({ code: "CONFLICT", message: "影响预览节点执行依据无法校验" });
      const baseById = new Map(baseNodes.map((node) => [node.id, node]));
      const specByKey = new Map(candidate.plan.nodes.map((node) => [node.key, node]));
      const impactByKey = new Map(impactRows.map((node) => [node.nodeKey, node]));
      const newStatus = new Map<string, "succeeded" | "ready" | "pending">();
      const inserts = candidate.topologicalOrder.map((nodeKey, ordinal) => {
        const spec = specByKey.get(nodeKey)!;
        const impact = impactByKey.get(nodeKey);
        if (!impact) throw new TRPCError({ code: "CONFLICT", message: "影响预览节点不完整" });
        const old = impact.baseNodeRunId ? baseById.get(impact.baseNodeRunId) : undefined;
        const reuse = Boolean(impact.reusable && old?.status === "succeeded"
          && old.executionBasisHash === impact.baseExecutionBasisHash
          && impact.baseExecutionBasisHash === impact.candidateExecutionBasisHash);
        const dependenciesReady = spec.dependsOn.every((key) => newStatus.get(key) === "succeeded");
        const status = reuse ? "succeeded" as const : dependenciesReady ? "ready" as const : "pending" as const;
        newStatus.set(nodeKey, status);
        const common = {
          publicId: randomUUID(), projectId: owner.projectId, runId: run.id, planId: binding.planId!,
          planVersionId: candidateVersion.id, nodeKey, ordinal, kind: spec.kind,
          status, dependencyKeys: spec.dependsOn, nodeSpecHash: researchPlanNodeSpecHash(spec),
          executionBasisHash: impact.candidateExecutionBasisHash,
          modelAlias: old?.modelAlias ?? "deterministic-v1", modelMode: old?.modelMode,
          promptVersion: old?.promptVersion ?? "research-node-deterministic-v1",
          schemaContractVersion: old?.schemaContractVersion ?? "research-plan-v1",
          toolContractVersion: old?.toolContractVersion ?? "frozen-research-input-v1",
          maxTokens: spec.budget.maxTokens, maxCostMicros: old?.maxCostMicros ?? 0,
          maxWallTimeMs: spec.budget.maxWallTimeMs, maxToolCalls: spec.budget.maxToolCalls,
          attempt: old?.attempt ?? 0, maxAttempts: old?.maxAttempts ?? 3,
          usedInputTokens: old?.usedInputTokens ?? 0, usedOutputTokens: old?.usedOutputTokens ?? 0,
          usedReasoningTokens: old?.usedReasoningTokens ?? 0, usedCostMicros: old?.usedCostMicros ?? 0,
          activeWallTimeMs: old?.activeWallTimeMs ?? 0, usedToolCalls: old?.usedToolCalls ?? 0
        };
        if (!reuse) {
          if (common.attempt >= common.maxAttempts || common.usedInputTokens + common.usedOutputTokens >= common.maxTokens
            || common.activeWallTimeMs >= common.maxWallTimeMs || common.usedToolCalls >= common.maxToolCalls) {
            throw new TRPCError({ code: "CONFLICT", message: `节点 ${nodeKey} 已耗尽不可重置预算，请新建运行` });
          }
          return { ...common, checkpointVersion: (old?.checkpointVersion ?? 0) + 1 };
        }
        return {
          ...common, executionInputHash: old!.executionInputHash, checkpointVersion: old!.checkpointVersion,
          checkpoint: old!.checkpoint, outputKind: old!.outputKind, outputContent: old!.outputContent,
          outputHash: old!.outputHash, outputArtifactType: old!.outputArtifactType,
          outputArtifactId: old!.outputArtifactId, reusedFromNodeRunId: old!.id,
          startedAt: old!.startedAt, completedAt: old!.completedAt
        };
      });
      await tx.insert(researchPlanNodeRuns).values(inserts);
      const supersededNodes = await tx.update(researchPlanNodeRuns).set({
        status: "superseded", waitingReason: null, waitingPayload: null,
        retryable: false, nextAttemptAt: null,
        version: sql`${researchPlanNodeRuns.version} + 1`
      }).where(and(
        eq(researchPlanNodeRuns.runId, run.id),
        eq(researchPlanNodeRuns.planVersionId, baseVersion.id),
        sql`${researchPlanNodeRuns.status} <> 'superseded'`
      ));
      if (affectedRows(supersededNodes) !== baseNodes.length) {
        throw new TRPCError({ code: "CONFLICT", message: "旧计划节点已经变化，不能切换候选版本" });
      }
      await tx.update(researchPlanVersions).set({ status: "superseded" }).where(and(
        eq(researchPlanVersions.id, baseVersion.id), eq(researchPlanVersions.status, "approved")
      ));
      await tx.update(researchPlanVersions).set({
        status: "approved", decisionKey: input.requestKey, decisionHash, decidedBy: input.userId, decidedAt: now
      }).where(and(eq(researchPlanVersions.id, candidateVersion.id), eq(researchPlanVersions.status, "draft")));
      const planResult = await tx.update(researchPlans).set({
        currentVersionId: candidateVersion.id, version: sql`${researchPlans.version} + 1`
      }).where(and(eq(researchPlans.id, plan.id), eq(researchPlans.currentVersionId, baseVersion.id)));
      const bindingResult = await tx.update(agentRunResearchBindings).set({
        planVersionId: candidateVersion.id, planContentHash: candidateVersion.contentHash,
        version: sql`${agentRunResearchBindings.version} + 1`,
        replanCount: sql`${agentRunResearchBindings.replanCount} + 1`,
        constraintBytes: sql`${agentRunResearchBindings.constraintBytes} + ${replan.constraintBytes}`
      }).where(and(eq(agentRunResearchBindings.runId, run.id), eq(agentRunResearchBindings.version, binding.version)));
      if (affectedRows(planResult) !== 1 || affectedRows(bindingResult) !== 1) {
        throw new TRPCError({ code: "CONFLICT", message: "计划或运行绑定已经变化" });
      }
      const reusedCount = inserts.filter((node) => node.status === "succeeded").length;
      const runResult = await tx.update(agentRuns).set({
        phase: "replan_applied", currentStep: reusedCount, maxSteps: candidate.plan.nodes.length,
        answer: null, completedAt: null, version: sql`${agentRuns.version} + 1`
      }).where(and(eq(agentRuns.id, run.id), eq(agentRuns.status, "paused"), eq(agentRuns.version, run.version)));
      if (affectedRows(runResult) !== 1) throw new TRPCError({ code: "CONFLICT", message: "运行版本已经变化" });
    } else {
      await tx.update(researchPlanVersions).set({
        status: "rejected", decisionKey: input.requestKey, decisionHash, decidedBy: input.userId, decidedAt: now
      }).where(and(eq(researchPlanVersions.id, candidateVersion.id), eq(researchPlanVersions.status, "draft")));
      const runResult = await tx.update(agentRuns).set({ version: sql`${agentRuns.version} + 1` })
        .where(and(eq(agentRuns.id, run.id), eq(agentRuns.status, "paused"), eq(agentRuns.version, run.version)));
      if (affectedRows(runResult) !== 1) throw new TRPCError({ code: "CONFLICT", message: "运行版本已经变化" });
    }
    const replanResult = await tx.update(agentRunReplans).set({
      status: input.decision === "approve" ? "approved" : "rejected", version: sql`${agentRunReplans.version} + 1`,
      decisionKey: input.requestKey, decisionHash, decidedBy: input.userId,
      decisionReason: input.reason?.trim() || null, decidedAt: now
    }).where(and(eq(agentRunReplans.id, replan.id), eq(agentRunReplans.status, "proposed"), eq(agentRunReplans.version, replan.version)));
    if (affectedRows(replanResult) !== 1) throw new TRPCError({ code: "CONFLICT", message: "约束修订已经变化" });
    await tx.insert(agentRunEvents).values({
      runId: run.id, eventType: "status",
      payload: input.decision === "approve"
        ? { status: "paused", phase: "replan_applied", previewHash: replan.impactHash }
        : { status: "paused", phase: "replan_rejected" }
    });
    if (input.auditRecord) await tx.insert(auditLogs).values(input.auditRecord);
  });
  return { replan: await replanView(owner.projectId, owner.runId, replanId), commandId, idempotent };
}
