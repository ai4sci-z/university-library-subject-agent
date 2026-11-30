import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  auditLogs,
  claimEvidence,
  evidenceRegions,
  manuscriptProposalSections,
  manuscriptProposals,
  manuscriptRevisions,
  manuscriptSections,
  projectMembers,
  researchClaims,
  researchCorpusSourceHeads,
  researchCorpusSources,
  researchIngestionJobs,
  researchManuscripts,
  researchProjects,
  researchRevisionFindings,
  researchRevisionJobs,
  researchRevisionPatchDecisions,
  researchRevisionPatchEvidence,
  researchRevisionPatchItems,
  researchRevisionPatchSets,
  researchSourceObjects,
  researchSourceChunks,
  researchSources,
  sourceSnapshots
} from "../db/schema.js";
import {
  applyResearchRevisionPatchDecisions,
  RESEARCH_REVISION_RUBRIC_VERSION,
  RESEARCH_REVISION_SCHEMA_VERSION,
  type MaterializedResearchRevisionPatchSet,
  type MaterializedResearchRevisionReview
} from "./research-revision-contract.js";
import {
  validateResearchRevisionModelAvailability,
  RESEARCH_REVISION_GENERATOR_PROMPT_VERSION,
  RESEARCH_REVISION_PROCESSING_POLICY_VERSION,
  RESEARCH_REVISION_REVIEWER_PROMPT_VERSION,
  type ResearchRevisionModelUsage
} from "./research-revision-model.js";
import { manuscriptContentHash, normalizeManuscriptSections, sha256 } from "./manuscript-sections.js";

export type ResearchRevisionJobRow = typeof researchRevisionJobs.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface ResearchRevisionEvidenceInput {
  id: number;
  evidenceKey: string;
  evidenceKind: "metadata" | "abstract" | "fulltext";
  supportType: "support" | "contradict" | "context";
  locator: string;
  excerpt: string | null;
  sourceSnapshotId: number;
  evidenceRegionId: number | null;
}

export interface ResearchRevisionJobInput {
  job: ResearchRevisionJobRow;
  baseSection: { sectionKey: string; heading: string; content: string; contentHash: string };
  evidence: ResearchRevisionEvidenceInput[];
}

export class ResearchRevisionStoreError extends Error {
  constructor(
    public readonly category: "not_found" | "forbidden" | "conflict" | "policy" | "configuration" | "stale",
    message: string
  ) {
    super(message);
    this.name = "ResearchRevisionStoreError";
  }
}

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

function stableHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex");
}

function roleCanWrite(role: string | null | undefined): role is "owner" | "editor" {
  return role === "owner" || role === "editor";
}

async function lockActiveWriter(tx: Transaction, projectId: number, userId: number): Promise<"owner" | "editor"> {
  const project = await lockRevisionProject(tx, projectId);
  const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId))).for("update").limit(1);
  if (!project || !member) throw new ResearchRevisionStoreError("not_found", "科研项目不存在");
  if (!roleCanWrite(member.role)) throw new ResearchRevisionStoreError("forbidden", "当前项目角色无权修改文稿");
  if (project.status !== "active") throw new ResearchRevisionStoreError("conflict", "科研项目已归档");
  return member.role;
}

async function lockRevisionProject(tx: Transaction, projectId: number, skipLocked = false) {
  const selection = tx.select({ status: researchProjects.status }).from(researchProjects)
    .where(eq(researchProjects.id, projectId));
  if (skipLocked) {
    const [project] = await selection.for("update", { skipLocked: true }).limit(1);
    return project;
  }
  const [project] = await selection.for("update").limit(1);
  return project;
}

async function revisionJobProjectId(jobId: number) {
  const [candidate] = await db.select({ projectId: researchRevisionJobs.projectId }).from(researchRevisionJobs)
    .where(eq(researchRevisionJobs.id, jobId)).limit(1);
  return candidate?.projectId;
}

function evidenceSetHash(rows: readonly ResearchRevisionEvidenceInput[]): string {
  return stableHash(rows.map((row) => ({
    id: row.id,
    evidenceKey: row.evidenceKey,
    evidenceKind: row.evidenceKind,
    supportType: row.supportType,
    locator: row.locator,
    excerptHash: row.excerpt === null ? null : sha256(row.excerpt),
    sourceSnapshotId: row.sourceSnapshotId,
    evidenceRegionId: row.evidenceRegionId
  })));
}

async function loadEvidence(tx: Transaction, input: {
  projectId: number;
  manuscriptId: number;
  revisionId: number;
  sectionId: number;
  evidenceIds: number[];
  lock?: boolean;
}): Promise<ResearchRevisionEvidenceInput[]> {
  if (input.evidenceIds.length === 0) throw new ResearchRevisionStoreError("policy", "至少选择一条当前章节的授权证据");
  let query = tx.select({
    id: claimEvidence.id,
    evidenceKey: claimEvidence.evidenceKey,
    evidenceKind: claimEvidence.evidenceKind,
    supportType: claimEvidence.supportType,
    locator: claimEvidence.locator,
    excerpt: claimEvidence.excerpt,
    sourceSnapshotId: claimEvidence.sourceSnapshotId,
    evidenceRegionId: claimEvidence.evidenceRegionId,
    sourceArchivedAt: researchSources.archivedAt,
    objectRevokedAt: researchSourceObjects.revokedAt,
    objectDeletedAt: researchSourceObjects.deletedAt,
    snapshotObjectId: sourceSnapshots.objectId,
    regionContentHash: evidenceRegions.contentHash,
    corpusStatus: researchCorpusSources.status,
    corpusRevokedAt: researchCorpusSources.revokedAt,
    corpusSnapshotId: researchCorpusSources.snapshotId,
    headSnapshotId: researchCorpusSourceHeads.snapshotId,
    headIngestionJobId: researchCorpusSourceHeads.ingestionJobId,
    regionOriginIngestionJobId: evidenceRegions.originIngestionJobId,
    ingestionStatus: researchIngestionJobs.status,
    chunkStatus: researchSourceChunks.status,
    chunkContent: researchSourceChunks.content,
    chunkContentHash: researchSourceChunks.contentHash
  }).from(claimEvidence)
    .innerJoin(researchClaims, and(
      eq(researchClaims.projectId, claimEvidence.projectId), eq(researchClaims.id, claimEvidence.claimId)
    )).innerJoin(sourceSnapshots, and(
      eq(sourceSnapshots.projectId, claimEvidence.projectId), eq(sourceSnapshots.id, claimEvidence.sourceSnapshotId)
    )).innerJoin(researchSources, and(
      eq(researchSources.projectId, sourceSnapshots.projectId), eq(researchSources.id, sourceSnapshots.sourceId)
    )).leftJoin(researchSourceObjects, and(
      eq(researchSourceObjects.projectId, sourceSnapshots.projectId), eq(researchSourceObjects.id, sourceSnapshots.objectId)
    )).leftJoin(evidenceRegions, and(
      eq(evidenceRegions.projectId, claimEvidence.projectId), eq(evidenceRegions.id, claimEvidence.evidenceRegionId)
    )).leftJoin(researchCorpusSources, and(
      eq(researchCorpusSources.projectId, evidenceRegions.projectId), eq(researchCorpusSources.id, evidenceRegions.corpusSourceId)
    )).leftJoin(researchIngestionJobs, and(
      eq(researchIngestionJobs.projectId, evidenceRegions.projectId), eq(researchIngestionJobs.id, evidenceRegions.originIngestionJobId)
    )).leftJoin(researchCorpusSourceHeads, and(
      eq(researchCorpusSourceHeads.projectId, evidenceRegions.projectId),
      eq(researchCorpusSourceHeads.corpusSourceId, evidenceRegions.corpusSourceId)
    )).leftJoin(researchSourceChunks, and(
      eq(researchSourceChunks.projectId, evidenceRegions.originProjectId),
      eq(researchSourceChunks.corpusSourceId, evidenceRegions.originCorpusSourceId),
      eq(researchSourceChunks.snapshotId, evidenceRegions.originSnapshotId),
      eq(researchSourceChunks.ingestionJobId, evidenceRegions.originIngestionJobId),
      eq(researchSourceChunks.id, evidenceRegions.originChunkId)
    )).where(and(
      eq(claimEvidence.projectId, input.projectId),
      eq(researchClaims.manuscriptId, input.manuscriptId),
      eq(researchClaims.revisionId, input.revisionId),
      eq(researchClaims.sectionId, input.sectionId),
      isNull(researchClaims.archivedAt),
      inArray(claimEvidence.id, input.evidenceIds)
    )).orderBy(asc(claimEvidence.id));
  const rows = input.lock ? await query.for("update") : await query;
  if (rows.length !== input.evidenceIds.length || rows.some((row) => row.sourceArchivedAt
    || (row.snapshotObjectId !== null && (!row.objectRevokedAt && !row.objectDeletedAt) === false)
    || (row.evidenceKind === "fulltext" && (!row.evidenceRegionId || !row.regionContentHash
      || row.corpusStatus !== "ready" || row.corpusRevokedAt || row.ingestionStatus !== "completed"
      || row.corpusSnapshotId !== row.sourceSnapshotId || row.headSnapshotId !== row.sourceSnapshotId
      || row.headIngestionJobId !== row.regionOriginIngestionJobId
      || row.chunkStatus !== "active" || !row.chunkContent || row.chunkContentHash !== row.regionContentHash)))) {
    throw new ResearchRevisionStoreError("stale", "授权证据已撤销、归档或不再属于当前章节");
  }
  const normalized = rows.map((row) => {
    if (row.evidenceKind !== "metadata" && row.evidenceKind !== "abstract" && row.evidenceKind !== "fulltext") {
      throw new ResearchRevisionStoreError("stale", "证据类型不受研究修订契约支持");
    }
    const evidenceKind = row.evidenceKind as ResearchRevisionEvidenceInput["evidenceKind"];
    if (row.supportType !== "supports" && row.supportType !== "contradicts" && row.supportType !== "context") {
      throw new ResearchRevisionStoreError("stale", "证据支持关系不受研究修订契约支持");
    }
    return {
      id: row.id,
      evidenceKey: row.evidenceKey,
      evidenceKind,
      supportType: row.supportType === "supports" ? "support" as const
        : row.supportType === "contradicts" ? "contradict" as const : "context" as const,
      locator: row.locator,
      excerpt: evidenceKind === "fulltext" ? row.chunkContent!.slice(0, 4_000) : row.excerpt?.slice(0, 4_000) ?? null,
      sourceSnapshotId: row.sourceSnapshotId,
      evidenceRegionId: row.evidenceRegionId
    };
  });
  if (new Set(normalized.map((row) => row.evidenceKey)).size !== normalized.length) {
    throw new ResearchRevisionStoreError("stale", "授权证据键不唯一，无法建立确定性补丁血缘");
  }
  return normalized;
}

export async function createOrReuseResearchRevisionJob(input: {
  projectId: number;
  manuscriptId: number;
  baseRevisionId: number;
  targetSectionId: number;
  evidenceIds: number[];
  objective: string;
  requestKey: string;
  createdBy: number;
  confirmExternalProcessing: true;
  confirmedGeneratorModelAlias: string;
  confirmedReviewerModelAlias: string;
  environment?: NodeJS.ProcessEnv;
  auditRecord?: typeof auditLogs.$inferInsert;
}): Promise<{ job: ResearchRevisionJobRow; idempotent: boolean }> {
  if (input.confirmExternalProcessing !== true) throw new ResearchRevisionStoreError("policy", "必须逐次确认向当前研究修订模型发送正文和证据");
  const { config } = validateResearchRevisionModelAvailability(input.environment ?? process.env);
  if (input.confirmedGeneratorModelAlias !== config.generatorModelId
    || input.confirmedReviewerModelAlias !== config.reviewerModelId) {
    throw new ResearchRevisionStoreError("policy", "外发确认所显示的生成/评审模型已变化，请重新确认");
  }
  const evidenceIds = [...new Set(input.evidenceIds)].sort((a, b) => a - b);
  const objective = input.objective.trim();
  const requestHash = stableHash({
    projectId: input.projectId, manuscriptId: input.manuscriptId, baseRevisionId: input.baseRevisionId,
    targetSectionId: input.targetSectionId, evidenceIds, objective,
    generatorModelAlias: config.generatorModelId, reviewerModelAlias: config.reviewerModelId,
    generatorPromptVersion: RESEARCH_REVISION_GENERATOR_PROMPT_VERSION,
    reviewerPromptVersion: RESEARCH_REVISION_REVIEWER_PROMPT_VERSION,
    schemaContractVersion: RESEARCH_REVISION_SCHEMA_VERSION,
    rubricVersion: RESEARCH_REVISION_RUBRIC_VERSION,
    processingPolicyVersion: RESEARCH_REVISION_PROCESSING_POLICY_VERSION
  });
  return db.transaction(async (tx) => {
    const actorRole = await lockActiveWriter(tx, input.projectId, input.createdBy);
    const [existing] = await tx.select().from(researchRevisionJobs).where(and(
      eq(researchRevisionJobs.createdBy, input.createdBy), eq(researchRevisionJobs.requestKey, input.requestKey)
    )).for("update").limit(1);
    if (existing) {
      if (existing.requestHash !== requestHash) throw new ResearchRevisionStoreError("conflict", "同一请求标识不能用于不同研究修订");
      return { job: existing, idempotent: true };
    }
    const [manuscript] = await tx.select().from(researchManuscripts).where(and(
      eq(researchManuscripts.projectId, input.projectId), eq(researchManuscripts.id, input.manuscriptId),
      isNull(researchManuscripts.archivedAt)
    )).for("update").limit(1);
    if (!manuscript?.currentRevisionId) throw new ResearchRevisionStoreError("not_found", "文稿不存在");
    if (manuscript.currentRevisionId !== input.baseRevisionId) throw new ResearchRevisionStoreError("conflict", "只能从当前不可变文稿版本创建研究修订");
    const [base] = await tx.select().from(manuscriptRevisions).where(and(
      eq(manuscriptRevisions.projectId, input.projectId), eq(manuscriptRevisions.manuscriptId, input.manuscriptId),
      eq(manuscriptRevisions.id, input.baseRevisionId)
    )).limit(1);
    const [section] = await tx.select().from(manuscriptSections).where(and(
      eq(manuscriptSections.projectId, input.projectId), eq(manuscriptSections.manuscriptId, input.manuscriptId),
      eq(manuscriptSections.revisionId, input.baseRevisionId), eq(manuscriptSections.id, input.targetSectionId)
    )).limit(1);
    if (!base || !section) {
      throw new ResearchRevisionStoreError("not_found", "目标文稿版本或章节不存在");
    }
    const evidence = await loadEvidence(tx, {
      projectId: input.projectId, manuscriptId: input.manuscriptId, revisionId: input.baseRevisionId,
      sectionId: input.targetSectionId, evidenceIds, lock: true
    });
    const [created] = await tx.insert(researchRevisionJobs).values({
      publicId: randomUUID(), projectId: input.projectId, manuscriptId: input.manuscriptId,
      baseRevisionId: input.baseRevisionId, targetSectionId: input.targetSectionId,
      targetSectionKey: section.sectionKey, baseRevisionHash: base.contentHash,
      baseSectionHash: section.contentHash, evidenceSetHash: evidenceSetHash(evidence), objective,
      requestKey: input.requestKey, requestHash, generatorModelAlias: config.generatorModelId,
      reviewerModelAlias: config.reviewerModelId,
      generatorPromptVersion: RESEARCH_REVISION_GENERATOR_PROMPT_VERSION,
      reviewerPromptVersion: RESEARCH_REVISION_REVIEWER_PROMPT_VERSION,
      schemaContractVersion: RESEARCH_REVISION_SCHEMA_VERSION,
      rubricVersion: RESEARCH_REVISION_RUBRIC_VERSION,
      processingPolicyVersion: RESEARCH_REVISION_PROCESSING_POLICY_VERSION,
      confirmedBy: input.createdBy, confirmedAt: new Date(), maxAttempts: config.maxAttempts,
      maxInputCharacters: config.maxInputCharacters, maxOutputTokens: config.maxOutputTokens,
      maxCostMicros: config.maxCostMicros, checkpoint: { schemaVersion: 1, evidenceIds },
      nextAttemptAt: new Date(), createdBy: input.createdBy
    });
    const [job] = await tx.select().from(researchRevisionJobs).where(eq(researchRevisionJobs.id, Number(created.insertId))).limit(1);
    if (!job) throw new ResearchRevisionStoreError("conflict", "研究修订作业创建失败");
    await tx.insert(auditLogs).values({
      ...input.auditRecord,
      actorId: input.createdBy,
      actorRole: `project_${actorRole}`,
      action: "research_revision.disclose_create",
      targetType: "research_revision_job",
      targetId: job.publicId,
      afterValue: {
        projectId: input.projectId,
        manuscriptId: input.manuscriptId,
        generatorModelAlias: config.generatorModelId,
        reviewerModelAlias: config.reviewerModelId,
        processingPolicyVersion: RESEARCH_REVISION_PROCESSING_POLICY_VERSION,
        evidenceCount: evidence.length,
        requestFingerprint: requestHash.slice(0, 16)
      },
      outcome: "success"
    });
    return { job, idempotent: false };
  });
}

export async function findResearchRevisionJob(projectId: number, publicId: string): Promise<ResearchRevisionJobRow | null> {
  const [row] = await db.select().from(researchRevisionJobs).where(and(
    eq(researchRevisionJobs.projectId, projectId), eq(researchRevisionJobs.publicId, publicId)
  )).limit(1);
  return row ?? null;
}

export async function listResearchRevisionJobs(input: { projectId: number; manuscriptId?: number; limit: number }) {
  return db.select().from(researchRevisionJobs).where(and(
    eq(researchRevisionJobs.projectId, input.projectId),
    input.manuscriptId ? eq(researchRevisionJobs.manuscriptId, input.manuscriptId) : undefined
  )).orderBy(desc(researchRevisionJobs.createdAt)).limit(input.limit);
}

export async function loadResearchRevisionResult(jobId: number) {
  const [patchSet] = await db.select().from(researchRevisionPatchSets)
    .where(eq(researchRevisionPatchSets.jobId, jobId)).limit(1);
  if (!patchSet || (patchSet.status !== "pending_decision" && patchSet.status !== "finalized")) return null;
  const items = await db.select().from(researchRevisionPatchItems)
    .where(eq(researchRevisionPatchItems.patchSetId, patchSet.id)).orderBy(asc(researchRevisionPatchItems.ordinal));
  const itemIds = items.map((item) => item.id);
  const findings = itemIds.length ? await db.select().from(researchRevisionFindings)
    .where(inArray(researchRevisionFindings.patchItemId, itemIds)).orderBy(asc(researchRevisionFindings.patchItemId), asc(researchRevisionFindings.ordinal)) : [];
  return { patchSet, items, findings };
}

/**
 * Read/decision boundary freshness gate. A pending patch tree is derived data: once its
 * project writer, immutable base, source head or live evidence is no longer current it
 * is atomically invalidated before any browser can receive before/replacement text.
 */
export async function refreshResearchRevisionJobCurrent(job: ResearchRevisionJobRow): Promise<{
  job: ResearchRevisionJobRow;
  current: boolean;
}> {
  return db.transaction(async (tx) => {
    await lockRevisionProject(tx, job.projectId);
    const [locked] = await tx.select().from(researchRevisionJobs)
      .where(and(eq(researchRevisionJobs.id, job.id), eq(researchRevisionJobs.projectId, job.projectId))).for("update").limit(1);
    if (!locked) return { job, current: false };
    try {
      await loadCurrentJobInput(tx, locked, true);
      return { job: locked, current: true };
    } catch (error) {
      if (!(error instanceof ResearchRevisionStoreError)) throw error;
      if (locked.status !== "waiting_for_decision") return { job: locked, current: false };
      const [patchSet] = await tx.select().from(researchRevisionPatchSets)
        .where(eq(researchRevisionPatchSets.jobId, locked.id)).for("update").limit(1);
      const now = new Date();
      if (patchSet?.status === "pending_decision") {
        const invalidated = await tx.update(researchRevisionPatchSets).set({
          status: "invalidated", invalidatedAt: now, invalidationReason: "lineage_invalid", version: patchSet.version + 1
        }).where(and(eq(researchRevisionPatchSets.id, patchSet.id), eq(researchRevisionPatchSets.version, patchSet.version)));
        if (affectedRows(invalidated) !== 1) throw new ResearchRevisionStoreError("conflict", "研究修订补丁状态已变化");
      }
      const stale = await tx.update(researchRevisionJobs).set({
        status: "stale", phase: "finalize", completedAt: now, errorCategory: "lineage_invalid", version: locked.version + 1
      }).where(and(eq(researchRevisionJobs.id, locked.id), eq(researchRevisionJobs.version, locked.version), eq(researchRevisionJobs.status, "waiting_for_decision")));
      if (affectedRows(stale) !== 1) throw new ResearchRevisionStoreError("conflict", "研究修订任务状态已变化");
      const [updated] = await tx.select().from(researchRevisionJobs).where(eq(researchRevisionJobs.id, locked.id)).limit(1);
      return { job: updated!, current: false };
    }
  });
}

function checkpointEvidenceIds(value: unknown): number[] {
  const raw = value && typeof value === "object" ? (value as { evidenceIds?: unknown }).evidenceIds : undefined;
  if (!Array.isArray(raw)) throw new ResearchRevisionStoreError("stale", "研究修订证据检查点缺失");
  const ids = raw.map(Number);
  if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) {
    throw new ResearchRevisionStoreError("stale", "研究修订证据检查点无效");
  }
  return ids.sort((a, b) => a - b);
}

async function loadCurrentJobInput(tx: Transaction, job: ResearchRevisionJobRow, lock: boolean): Promise<ResearchRevisionJobInput> {
  try {
    await lockActiveWriter(tx, job.projectId, job.confirmedBy);
  } catch (error) {
    if (!(error instanceof ResearchRevisionStoreError)) throw error;
    throw new ResearchRevisionStoreError("stale", "外发确认人已撤权或项目已归档");
  }
  const { config } = validateResearchRevisionModelAvailability();
  const confirmedAt = job.confirmedAt.getTime();
  if (job.generatorModelAlias !== config.generatorModelId || job.reviewerModelAlias !== config.reviewerModelId
    || !Number.isFinite(confirmedAt) || confirmedAt > Date.now() + 5 * 60_000 || confirmedAt < Date.now() - 24 * 60 * 60_000) {
    throw new ResearchRevisionStoreError("stale", "外发模型配置已变化或逐次确认已过期");
  }
  const [manuscript] = await tx.select().from(researchManuscripts).where(and(
    eq(researchManuscripts.projectId, job.projectId), eq(researchManuscripts.id, job.manuscriptId), isNull(researchManuscripts.archivedAt)
  )).for("update").limit(1);
  const [revision] = await tx.select().from(manuscriptRevisions).where(and(
    eq(manuscriptRevisions.projectId, job.projectId), eq(manuscriptRevisions.manuscriptId, job.manuscriptId), eq(manuscriptRevisions.id, job.baseRevisionId)
  )).for("update").limit(1);
  const [section] = await tx.select().from(manuscriptSections).where(and(
    eq(manuscriptSections.projectId, job.projectId), eq(manuscriptSections.manuscriptId, job.manuscriptId),
    eq(manuscriptSections.revisionId, job.baseRevisionId), eq(manuscriptSections.id, job.targetSectionId)
  )).for("update").limit(1);
  if (!manuscript || manuscript.currentRevisionId !== job.baseRevisionId || !revision || !section
    || revision.contentHash !== job.baseRevisionHash || section.contentHash !== job.baseSectionHash
    || section.sectionKey !== job.targetSectionKey) {
    throw new ResearchRevisionStoreError("stale", "文稿当前版本或目标章节已变化");
  }
  const evidence = await loadEvidence(tx, {
    projectId: job.projectId, manuscriptId: job.manuscriptId, revisionId: job.baseRevisionId,
    sectionId: job.targetSectionId, evidenceIds: checkpointEvidenceIds(job.checkpoint), lock
  });
  if (evidenceSetHash(evidence) !== job.evidenceSetHash) throw new ResearchRevisionStoreError("stale", "授权证据集已变化");
  return { job, baseSection: { sectionKey: section.sectionKey, heading: section.heading, content: section.content, contentHash: section.contentHash }, evidence };
}

export async function recoverExpiredResearchRevisionJobs(now = new Date()): Promise<void> {
  await db.update(researchRevisionJobs).set({
    status: "queued", phase: "generate", leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null,
    nextAttemptAt: now, version: sql`${researchRevisionJobs.version} + 1`
  }).where(and(eq(researchRevisionJobs.status, "running"), lte(researchRevisionJobs.leaseExpiresAt, now),
    sql`${researchRevisionJobs.attempt} < ${researchRevisionJobs.maxAttempts}`));
  await db.update(researchRevisionJobs).set({
    status: "failed", leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null,
    errorCategory: "attempts_exhausted", completedAt: now, version: sql`${researchRevisionJobs.version} + 1`
  }).where(and(eq(researchRevisionJobs.status, "running"), lte(researchRevisionJobs.leaseExpiresAt, now),
    sql`${researchRevisionJobs.attempt} >= ${researchRevisionJobs.maxAttempts}`));
}

export async function claimNextResearchRevisionJob(owner: string, leaseMs = 60_000): Promise<ResearchRevisionJobRow | null> {
  await recoverExpiredResearchRevisionJobs();
  // Candidates locate projects only; eligibility and lineage are rechecked after project -> job locks.
  // Use a keyset cursor so a locked first page cannot starve later projects indefinitely.
  // Freeze the upper bound so continuous enqueueing cannot make this call scan forever.
  const [upper] = await db.select({ createdAt: researchRevisionJobs.createdAt, id: researchRevisionJobs.id })
    .from(researchRevisionJobs)
    .orderBy(desc(researchRevisionJobs.createdAt), desc(researchRevisionJobs.id)).limit(1);
  if (!upper) return null;
  let cursor: { createdAt: Date; id: number } | undefined;
  while (true) {
    const readyAt = new Date();
    const upperBound = or(
      lt(researchRevisionJobs.createdAt, upper.createdAt),
      and(eq(researchRevisionJobs.createdAt, upper.createdAt), lte(researchRevisionJobs.id, upper.id))
    );
    const afterCursor = cursor ? or(
      gt(researchRevisionJobs.createdAt, cursor.createdAt),
      and(eq(researchRevisionJobs.createdAt, cursor.createdAt), gt(researchRevisionJobs.id, cursor.id))
    ) : undefined;
    const candidates = await db.select({ id: researchRevisionJobs.id, projectId: researchRevisionJobs.projectId, createdAt: researchRevisionJobs.createdAt })
      .from(researchRevisionJobs).where(and(eq(researchRevisionJobs.status, "queued"),
        or(isNull(researchRevisionJobs.nextAttemptAt), lte(researchRevisionJobs.nextAttemptAt, readyAt)), upperBound, afterCursor))
      .orderBy(asc(researchRevisionJobs.createdAt), asc(researchRevisionJobs.id)).limit(32);
    if (!candidates.length) return null;
    for (const located of candidates) {
      const claimed = await db.transaction(async (tx) => {
        if (!await lockRevisionProject(tx, located.projectId, true)) return null;
        const now = new Date();
        const [candidate] = await tx.select().from(researchRevisionJobs).where(and(
          eq(researchRevisionJobs.id, located.id), eq(researchRevisionJobs.projectId, located.projectId),
          eq(researchRevisionJobs.status, "queued"),
          or(isNull(researchRevisionJobs.nextAttemptAt), lte(researchRevisionJobs.nextAttemptAt, now))
        )).for("update", { skipLocked: true }).limit(1);
        if (!candidate) return null;
        try {
          await loadCurrentJobInput(tx, candidate, true);
        } catch (error) {
          if (!(error instanceof ResearchRevisionStoreError)) throw error;
          await tx.update(researchRevisionJobs).set({ status: "stale", phase: "finalize", completedAt: now,
            errorCategory: "lineage_invalid", nextAttemptAt: null, version: candidate.version + 1 })
            .where(and(eq(researchRevisionJobs.id, candidate.id), eq(researchRevisionJobs.version, candidate.version)));
          return null;
        }
        const result = await tx.update(researchRevisionJobs).set({
          status: "running", phase: "generate", attempt: candidate.attempt + 1,
          leaseOwner: owner, leaseExpiresAt: new Date(now.getTime() + leaseMs), heartbeatAt: now,
          startedAt: candidate.startedAt ?? now, errorCategory: null, version: candidate.version + 1
        }).where(and(eq(researchRevisionJobs.id, candidate.id), eq(researchRevisionJobs.version, candidate.version), eq(researchRevisionJobs.status, "queued")));
        if (affectedRows(result) !== 1) return null;
        const [claimed] = await tx.select().from(researchRevisionJobs).where(
          and(eq(researchRevisionJobs.id, candidate.id), eq(researchRevisionJobs.projectId, candidate.projectId))
        ).limit(1);
        return claimed ?? null;
      });
      if (claimed) return claimed;
    }
    const last = candidates[candidates.length - 1]!;
    cursor = { createdAt: last.createdAt, id: last.id };
  }
}

export async function loadResearchRevisionJobInput(job: ResearchRevisionJobRow): Promise<ResearchRevisionJobInput> {
  return db.transaction((tx) => loadCurrentJobInput(tx, job, false));
}

export async function renewResearchRevisionLease(jobId: number, owner: string, leaseMs = 60_000): Promise<boolean> {
  const now = new Date();
  const result = await db.update(researchRevisionJobs).set({ heartbeatAt: now, leaseExpiresAt: new Date(now.getTime() + leaseMs) })
    .where(and(eq(researchRevisionJobs.id, jobId), eq(researchRevisionJobs.status, "running"), eq(researchRevisionJobs.leaseOwner, owner)));
  return affectedRows(result) === 1;
}

export async function beginResearchRevisionReview(input: { jobId: number; owner: string }): Promise<boolean> {
  const projectId = await revisionJobProjectId(input.jobId);
  if (projectId === undefined) return false;
  return db.transaction(async (tx) => {
    if (!await lockRevisionProject(tx, projectId)) return false;
    const [job] = await tx.select().from(researchRevisionJobs).where(and(
      eq(researchRevisionJobs.id, input.jobId), eq(researchRevisionJobs.projectId, projectId),
      eq(researchRevisionJobs.status, "running"), eq(researchRevisionJobs.leaseOwner, input.owner)
    )).for("update").limit(1);
    if (!job) return false;
    try {
      await loadCurrentJobInput(tx, job, true);
    } catch (error) {
      if (!(error instanceof ResearchRevisionStoreError)) throw error;
      await tx.update(researchRevisionJobs).set({
        status: "stale", phase: "finalize", leaseOwner: null, leaseExpiresAt: null,
        heartbeatAt: null, nextAttemptAt: null, completedAt: new Date(), errorCategory: "lineage_invalid",
        version: job.version + 1
      }).where(and(eq(researchRevisionJobs.id, job.id), eq(researchRevisionJobs.version, job.version), eq(researchRevisionJobs.leaseOwner, input.owner)));
      return false;
    }
    const result = await tx.update(researchRevisionJobs).set({ phase: "review", version: job.version + 1 })
      .where(and(eq(researchRevisionJobs.id, job.id), eq(researchRevisionJobs.version, job.version), eq(researchRevisionJobs.leaseOwner, input.owner)));
    return affectedRows(result) === 1;
  });
}

export async function completeResearchRevisionReview(input: {
  jobId: number;
  owner: string;
  patchSet: MaterializedResearchRevisionPatchSet;
  review: MaterializedResearchRevisionReview;
  generatorUsage: ResearchRevisionModelUsage;
  reviewerUsage: ResearchRevisionModelUsage;
}): Promise<boolean> {
  const projectId = await revisionJobProjectId(input.jobId);
  if (projectId === undefined) return false;
  return db.transaction(async (tx) => {
    if (!await lockRevisionProject(tx, projectId)) return false;
    const [job] = await tx.select().from(researchRevisionJobs).where(and(
      eq(researchRevisionJobs.id, input.jobId), eq(researchRevisionJobs.projectId, projectId), eq(researchRevisionJobs.status, "running"),
      eq(researchRevisionJobs.phase, "review"), eq(researchRevisionJobs.leaseOwner, input.owner)
    )).for("update").limit(1);
    if (!job) return false;
    let current: ResearchRevisionJobInput;
    try { current = await loadCurrentJobInput(tx, job, true); } catch (error) {
      if (!(error instanceof ResearchRevisionStoreError)) throw error;
      await tx.update(researchRevisionJobs).set({ status: "stale", phase: "finalize", leaseOwner: null,
        leaseExpiresAt: null, heartbeatAt: null, completedAt: new Date(), errorCategory: "lineage_invalid", version: job.version + 1 })
        .where(and(eq(researchRevisionJobs.id, job.id), eq(researchRevisionJobs.version, job.version)));
      return false;
    }
    if (input.patchSet.baseSectionHash !== job.baseSectionHash) return false;
    const usage = {
      inputTokens: input.generatorUsage.inputTokens + input.reviewerUsage.inputTokens,
      outputTokens: input.generatorUsage.outputTokens + input.reviewerUsage.outputTokens,
      costMicros: input.generatorUsage.costMicros + input.reviewerUsage.costMicros
    };
    if (usage.costMicros > job.maxCostMicros || usage.inputTokens < 0 || usage.outputTokens < 0) return false;
    const [setInsert] = await tx.insert(researchRevisionPatchSets).values({
      publicId: randomUUID(), projectId: job.projectId, manuscriptId: job.manuscriptId, jobId: job.id,
      baseRevisionId: job.baseRevisionId, targetSectionId: job.targetSectionId, status: "pending_decision",
      generatorSummary: input.patchSet.summary, patchSetHash: input.patchSet.patchSetHash,
      reviewOverall: input.review.overall, reviewerSummary: input.review.summary, reviewHash: input.review.reviewHash,
      patchCount: input.patchSet.patches.length, reviewedAt: new Date()
    });
    const patchSetId = Number(setInsert.insertId);
    const itemIds = new Map<string, number>();
    for (const patch of input.patchSet.patches) {
      const review = input.review.patchReviews.find((entry) => entry.patchKey === patch.patchKey)!;
      const [itemInsert] = await tx.insert(researchRevisionPatchItems).values({
        publicId: randomUUID(), projectId: job.projectId, manuscriptId: job.manuscriptId, jobId: job.id,
        patchSetId, baseRevisionId: job.baseRevisionId, targetSectionId: job.targetSectionId,
        patchKey: patch.patchKey, ordinal: patch.ordinal, startOffset: patch.start, endOffset: patch.end,
        beforeText: patch.before, beforeHash: patch.beforeHash, replacementText: patch.replacement,
        replacementHash: patch.replacementHash, intent: patch.intent, rationale: patch.rationale,
        reviewerRecommendation: review.recommendation, reviewerReason: review.reason
      });
      itemIds.set(patch.patchKey, Number(itemInsert.insertId));
      const findingEvidenceKeys = input.review.findings
        .filter((finding) => finding.patchKey === patch.patchKey)
        .flatMap((finding) => finding.evidenceKeys);
      for (const evidenceKey of [...new Set([...patch.evidenceKeys, ...review.evidenceKeys, ...findingEvidenceKeys])]) {
        const evidence = current.evidence.find((entry) => entry.evidenceKey === evidenceKey)!;
        await tx.insert(researchRevisionPatchEvidence).values({
          projectId: job.projectId, manuscriptId: job.manuscriptId, jobId: job.id, patchSetId,
          patchItemId: Number(itemInsert.insertId), claimEvidenceId: evidence.id, evidenceKey,
          sourceSnapshotId: evidence.sourceSnapshotId, evidenceRegionId: evidence.evidenceRegionId,
          usage: patch.evidenceKeys.includes(evidenceKey) && (review.evidenceKeys.includes(evidenceKey) || findingEvidenceKeys.includes(evidenceKey))
            ? "both" : patch.evidenceKeys.includes(evidenceKey) ? "generator" : "reviewer"
        });
      }
    }
    const findingOrdinal = new Map<string, number>();
    for (const finding of input.review.findings) {
      const patchItemId = itemIds.get(finding.patchKey)!;
      const ordinal = findingOrdinal.get(finding.patchKey) ?? 0;
      findingOrdinal.set(finding.patchKey, ordinal + 1);
      await tx.insert(researchRevisionFindings).values({
        publicId: randomUUID(), projectId: job.projectId, manuscriptId: job.manuscriptId,
        jobId: job.id, patchSetId, patchItemId, ordinal, severity: finding.severity,
        category: finding.category, message: finding.message, evidenceKeys: finding.evidenceKeys
      });
    }
    const result = await tx.update(researchRevisionJobs).set({
      status: "waiting_for_decision", phase: "decide", leaseOwner: null, leaseExpiresAt: null,
      heartbeatAt: null, nextAttemptAt: null, usedInputTokens: usage.inputTokens,
      usedOutputTokens: usage.outputTokens, usedCostMicros: usage.costMicros,
      checkpointVersion: job.checkpointVersion + 1,
      checkpoint: { schemaVersion: 1, evidenceIds: current.evidence.map((entry) => entry.id), patchSetHash: input.patchSet.patchSetHash, reviewHash: input.review.reviewHash },
      version: job.version + 1
    }).where(and(eq(researchRevisionJobs.id, job.id), eq(researchRevisionJobs.version, job.version), eq(researchRevisionJobs.leaseOwner, input.owner)));
    return affectedRows(result) === 1;
  });
}

export async function failResearchRevisionJob(input: { jobId: number; owner: string; category: string; retryable: boolean }): Promise<"failed" | "queued" | "lease_lost"> {
  const [job] = await db.select().from(researchRevisionJobs).where(and(
    eq(researchRevisionJobs.id, input.jobId), eq(researchRevisionJobs.status, "running"), eq(researchRevisionJobs.leaseOwner, input.owner)
  )).limit(1);
  if (!job) return "lease_lost";
  const stale = input.category === "lineage_invalid";
  const retry = !stale && input.retryable && job.attempt < job.maxAttempts;
  const result = await db.update(researchRevisionJobs).set({
    status: retry ? "queued" : stale ? "stale" : "failed", phase: retry ? "generate" : "finalize", leaseOwner: null, leaseExpiresAt: null,
    heartbeatAt: null, nextAttemptAt: retry ? new Date(Date.now() + Math.min(30_000, job.attempt * 2_000)) : null,
    completedAt: retry ? null : new Date(), errorCategory: input.category.slice(0, 64), version: job.version + 1
  }).where(and(eq(researchRevisionJobs.id, job.id), eq(researchRevisionJobs.version, job.version), eq(researchRevisionJobs.leaseOwner, input.owner)));
  return affectedRows(result) === 1 ? (retry ? "queued" : "failed") : "lease_lost";
}

async function writeRevisionActionAudit(tx: Transaction, input: {
  actorId: number; actorRole: "owner" | "editor"; auditRecord?: typeof auditLogs.$inferInsert;
  action: "research_revision.cancel" | "research_revision.patch_decide" | "research_revision.finalize_proposal";
  job: ResearchRevisionJobRow; after: Record<string, unknown>;
}) {
  await tx.insert(auditLogs).values({
    ...input.auditRecord,
    actorId: input.actorId,
    actorRole: input.auditRecord?.actorRole ?? `project_${input.actorRole}`,
    action: input.action,
    targetType: "research_revision_job",
    targetId: input.job.publicId,
    afterValue: { projectId: input.job.projectId, ...input.after },
    outcome: "success"
  });
}

export async function cancelResearchRevisionJob(input: {
  projectId: number; publicId: string; actorId: number; expectedVersion: number;
  auditRecord?: typeof auditLogs.$inferInsert;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const actorRole = await lockActiveWriter(tx, input.projectId, input.actorId);
    const [job] = await tx.select().from(researchRevisionJobs).where(and(
      eq(researchRevisionJobs.projectId, input.projectId), eq(researchRevisionJobs.publicId, input.publicId)
    )).for("update").limit(1);
    if (!job) throw new ResearchRevisionStoreError("not_found", "研究修订作业不存在");
    if (job.version !== input.expectedVersion || !["queued", "running", "waiting_for_decision"].includes(job.status)) return false;
    if (job.status === "waiting_for_decision") {
      const [patchSet] = await tx.select().from(researchRevisionPatchSets).where(eq(researchRevisionPatchSets.jobId, job.id)).for("update").limit(1);
      if (!patchSet || patchSet.status !== "pending_decision") return false;
      await tx.update(researchRevisionPatchSets).set({
        status: "invalidated", invalidatedAt: new Date(), invalidationReason: "user_cancelled", version: patchSet.version + 1
      }).where(and(eq(researchRevisionPatchSets.id, patchSet.id), eq(researchRevisionPatchSets.version, patchSet.version)));
    }
    const result = await tx.update(researchRevisionJobs).set({ status: "cancelled", phase: "finalize",
      leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null, nextAttemptAt: null,
      completedAt: new Date(), errorCategory: "user_cancelled", version: job.version + 1 })
      .where(and(eq(researchRevisionJobs.id, job.id), eq(researchRevisionJobs.version, job.version)));
    if (affectedRows(result) !== 1) throw new ResearchRevisionStoreError("conflict", "研究修订取消状态已变化");
    await writeRevisionActionAudit(tx, { ...input, actorRole, job, action: "research_revision.cancel", after: { status: "cancelled" } });
    return true;
  });
}

export async function retryResearchRevisionJob(input: {
  projectId: number; publicId: string; actorId: number; expectedVersion: number;
  requestKey: string; confirmExternalProcessing: true;
  confirmedGeneratorModelAlias: string; confirmedReviewerModelAlias: string;
  auditRecord?: typeof auditLogs.$inferInsert;
}): Promise<boolean> {
  if (input.confirmExternalProcessing !== true) throw new ResearchRevisionStoreError("policy", "重试前必须再次确认外部模型处理");
  return db.transaction(async (tx) => {
    const actorRole = await lockActiveWriter(tx, input.projectId, input.actorId);
    const [job] = await tx.select().from(researchRevisionJobs).where(and(
      eq(researchRevisionJobs.projectId, input.projectId), eq(researchRevisionJobs.publicId, input.publicId)
    )).for("update").limit(1);
    if (!job) throw new ResearchRevisionStoreError("not_found", "研究修订作业不存在");
    const { config } = validateResearchRevisionModelAvailability();
    if (input.confirmedGeneratorModelAlias !== config.generatorModelId
      || input.confirmedReviewerModelAlias !== config.reviewerModelId
      || job.generatorModelAlias !== config.generatorModelId || job.reviewerModelAlias !== config.reviewerModelId
      || job.generatorPromptVersion !== RESEARCH_REVISION_GENERATOR_PROMPT_VERSION
      || job.reviewerPromptVersion !== RESEARCH_REVISION_REVIEWER_PROMPT_VERSION
      || job.schemaContractVersion !== RESEARCH_REVISION_SCHEMA_VERSION
      || job.rubricVersion !== RESEARCH_REVISION_RUBRIC_VERSION
      || job.processingPolicyVersion !== RESEARCH_REVISION_PROCESSING_POLICY_VERSION) {
      throw new ResearchRevisionStoreError("policy", "外发确认所显示的生成/评审模型已变化，请新建研究修订任务");
    }
    const checkpoint = job.checkpoint && typeof job.checkpoint === "object" ? job.checkpoint as Record<string, unknown> : {};
    if (checkpoint.retryRequestKey === input.requestKey && job.status === "queued") return true;
    if (job.version !== input.expectedVersion || (job.status !== "failed" && job.status !== "cancelled")) return false;
    const [patchSet] = await tx.select({ id: researchRevisionPatchSets.id }).from(researchRevisionPatchSets)
      .where(eq(researchRevisionPatchSets.jobId, job.id)).limit(1);
    if (patchSet) throw new ResearchRevisionStoreError("conflict", "已进入人工决策的研究修订不能重试，请新建任务");
    const result = await tx.update(researchRevisionJobs).set({
      status: "queued", phase: "generate", attempt: 0, confirmedBy: input.actorId, confirmedAt: new Date(),
      leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null, nextAttemptAt: new Date(),
      errorCategory: null, completedAt: null, checkpointVersion: job.checkpointVersion + 1,
      checkpoint: { schemaVersion: 1, evidenceIds: checkpointEvidenceIds(checkpoint), retryRequestKey: input.requestKey },
      version: job.version + 1
    }).where(and(eq(researchRevisionJobs.id, job.id), eq(researchRevisionJobs.version, job.version)));
    if (affectedRows(result) !== 1) return false;
    await tx.insert(auditLogs).values({
      ...input.auditRecord,
      actorId: input.actorId,
      actorRole: `project_${actorRole}`,
      action: "research_revision.disclose_retry",
      targetType: "research_revision_job",
      targetId: job.publicId,
      afterValue: {
        projectId: input.projectId,
        generatorModelAlias: config.generatorModelId,
        reviewerModelAlias: config.reviewerModelId,
        processingPolicyVersion: RESEARCH_REVISION_PROCESSING_POLICY_VERSION,
        requestFingerprint: stableHash(input.requestKey).slice(0, 16)
      },
      outcome: "success"
    });
    return true;
  });
}

export async function decideResearchRevisionPatch(input: {
  projectId: number; jobPublicId: string; patchItemPublicId: string; actorId: number;
  expectedJobVersion: number; expectedPatchSetVersion: number; expectedPatchItemVersion: number;
  decision: "accept" | "reject"; requestKey: string; reason?: string;
  auditRecord?: typeof auditLogs.$inferInsert;
}): Promise<{ job: ResearchRevisionJobRow; idempotent: boolean }> {
  const reason = input.reason?.trim() || null;
  const requestHash = stableHash({ patchItemPublicId: input.patchItemPublicId, decision: input.decision, reason });
  return db.transaction(async (tx) => {
    const actorRole = await lockActiveWriter(tx, input.projectId, input.actorId);
    const [job] = await tx.select().from(researchRevisionJobs).where(and(
      eq(researchRevisionJobs.projectId, input.projectId), eq(researchRevisionJobs.publicId, input.jobPublicId)
    )).for("update").limit(1);
    if (!job) throw new ResearchRevisionStoreError("not_found", "研究修订作业不存在");
    const [existing] = await tx.select().from(researchRevisionPatchDecisions).where(and(
      eq(researchRevisionPatchDecisions.jobId, job.id), eq(researchRevisionPatchDecisions.requestKey, input.requestKey)
    )).for("update").limit(1);
    if (existing) {
      if (existing.requestHash !== requestHash) throw new ResearchRevisionStoreError("conflict", "同一决策请求标识不能用于不同内容");
      await writeRevisionActionAudit(tx, { ...input, actorRole, job, action: "research_revision.patch_decide",
        after: { decision: input.decision, reasonProvided: Boolean(reason), idempotent: true } });
      return { job, idempotent: true };
    }
    if (job.status !== "waiting_for_decision" || job.version !== input.expectedJobVersion) throw new ResearchRevisionStoreError("conflict", "研究修订作业状态已变化");
    await loadCurrentJobInput(tx, job, true);
    const [row] = await tx.select({ set: researchRevisionPatchSets, item: researchRevisionPatchItems })
      .from(researchRevisionPatchSets).innerJoin(researchRevisionPatchItems, and(
        eq(researchRevisionPatchItems.patchSetId, researchRevisionPatchSets.id), eq(researchRevisionPatchItems.jobId, researchRevisionPatchSets.jobId)
      )).where(and(eq(researchRevisionPatchSets.jobId, job.id), eq(researchRevisionPatchItems.publicId, input.patchItemPublicId)))
      .for("update").limit(1);
    if (!row) throw new ResearchRevisionStoreError("not_found", "研究修订补丁不存在");
    if (row.set.status !== "pending_decision" || row.set.version !== input.expectedPatchSetVersion
      || row.item.version !== input.expectedPatchItemVersion || row.item.decision !== "pending") {
      throw new ResearchRevisionStoreError("conflict", "补丁决策版本已变化");
    }
    if (input.decision === "reject" && !reason) throw new ResearchRevisionStoreError("policy", "拒绝补丁时必须说明原因");
    const now = new Date();
    await tx.insert(researchRevisionPatchDecisions).values({
      publicId: randomUUID(), projectId: job.projectId, manuscriptId: job.manuscriptId, jobId: job.id,
      patchSetId: row.set.id, patchItemId: row.item.id, decision: input.decision,
      requestKey: input.requestKey, requestHash, expectedPatchSetVersion: input.expectedPatchSetVersion,
      expectedPatchItemVersion: input.expectedPatchItemVersion, reason, reasonHash: reason ? sha256(reason) : null,
      actorId: input.actorId, appliedAt: now
    });
    const itemUpdate = await tx.update(researchRevisionPatchItems).set({ decision: input.decision, version: row.item.version + 1, decidedBy: input.actorId, decidedAt: now })
      .where(and(eq(researchRevisionPatchItems.id, row.item.id), eq(researchRevisionPatchItems.version, row.item.version), eq(researchRevisionPatchItems.decision, "pending")));
    if (affectedRows(itemUpdate) !== 1) throw new ResearchRevisionStoreError("conflict", "补丁决策并发冲突");
    const setUpdate = await tx.update(researchRevisionPatchSets).set({
      version: row.set.version + 1, decisionCount: row.set.decisionCount + 1,
      acceptedCount: row.set.acceptedCount + (input.decision === "accept" ? 1 : 0),
      rejectedCount: row.set.rejectedCount + (input.decision === "reject" ? 1 : 0)
    }).where(and(eq(researchRevisionPatchSets.id, row.set.id), eq(researchRevisionPatchSets.version, row.set.version)));
    if (affectedRows(setUpdate) !== 1) throw new ResearchRevisionStoreError("conflict", "补丁集合并发冲突");
    const jobUpdate = await tx.update(researchRevisionJobs).set({ version: job.version + 1 })
      .where(and(eq(researchRevisionJobs.id, job.id), eq(researchRevisionJobs.version, job.version)));
    if (affectedRows(jobUpdate) !== 1) throw new ResearchRevisionStoreError("conflict", "研究修订任务并发冲突");
    await writeRevisionActionAudit(tx, { ...input, actorRole, job, action: "research_revision.patch_decide",
      after: { decision: input.decision, reasonProvided: Boolean(reason), idempotent: false } });
    const [updated] = await tx.select().from(researchRevisionJobs).where(eq(researchRevisionJobs.id, job.id)).limit(1);
    return { job: updated!, idempotent: false };
  });
}

export async function finalizeResearchRevisionProposal(input: {
  projectId: number; jobPublicId: string; actorId: number; expectedJobVersion: number;
  expectedPatchSetVersion: number; requestKey: string; title: string;
  auditRecord?: typeof auditLogs.$inferInsert;
}): Promise<{ job: ResearchRevisionJobRow; proposalId: number; idempotent: boolean }> {
  return db.transaction(async (tx) => {
    const actorRole = await lockActiveWriter(tx, input.projectId, input.actorId);
    const [job] = await tx.select().from(researchRevisionJobs).where(and(
      eq(researchRevisionJobs.projectId, input.projectId), eq(researchRevisionJobs.publicId, input.jobPublicId)
    )).for("update").limit(1);
    if (!job) throw new ResearchRevisionStoreError("not_found", "研究修订作业不存在");
    if (job.status === "completed" && job.outputProposalId) {
      const [proposal] = await tx.select({ requestKey: manuscriptProposals.requestKey, title: manuscriptProposals.title })
        .from(manuscriptProposals).where(and(
          eq(manuscriptProposals.projectId, job.projectId), eq(manuscriptProposals.manuscriptId, job.manuscriptId),
          eq(manuscriptProposals.id, job.outputProposalId)
        )).limit(1);
      if (!proposal || proposal.requestKey !== input.requestKey || proposal.title !== input.title.trim()) {
        throw new ResearchRevisionStoreError("conflict", "同一研究修订完成请求不能更换请求标识或标题");
      }
      await writeRevisionActionAudit(tx, { ...input, actorRole, job, action: "research_revision.finalize_proposal",
        after: { outputProposalId: job.outputProposalId, currentRevisionMoved: false, idempotent: true } });
      return { job, proposalId: job.outputProposalId, idempotent: true };
    }
    if (job.status !== "waiting_for_decision" || job.version !== input.expectedJobVersion) throw new ResearchRevisionStoreError("conflict", "研究修订作业状态已变化");
    const current = await loadCurrentJobInput(tx, job, true);
    const [set] = await tx.select().from(researchRevisionPatchSets).where(eq(researchRevisionPatchSets.jobId, job.id)).for("update").limit(1);
    if (!set || set.status !== "pending_decision" || set.version !== input.expectedPatchSetVersion
      || set.decisionCount !== set.patchCount) throw new ResearchRevisionStoreError("conflict", "必须先逐项处理全部补丁");
    const items = await tx.select().from(researchRevisionPatchItems).where(eq(researchRevisionPatchItems.patchSetId, set.id)).orderBy(asc(researchRevisionPatchItems.ordinal));
    const applied = applyResearchRevisionPatchDecisions({
      baseContent: current.baseSection.content, expectedBaseSectionHash: job.baseSectionHash,
      patches: items.map((item) => ({
        patchKey: item.patchKey, ordinal: item.ordinal, sectionKey: job.targetSectionKey,
        start: item.startOffset, end: item.endOffset, before: item.beforeText, beforeHash: item.beforeHash,
        replacement: item.replacementText, replacementHash: item.replacementHash, intent: item.intent,
        rationale: item.rationale, evidenceKeys: []
      })),
      decisions: items.map((item) => ({ patchKey: item.patchKey, decision: item.decision === "accept" ? "accept" as const : "reject" as const }))
    });
    if (applied.acceptedPatchKeys.length === 0) throw new ResearchRevisionStoreError("policy", "没有接受任何补丁，无需创建待审建议");
    const sections = await tx.select().from(manuscriptSections).where(and(
      eq(manuscriptSections.projectId, job.projectId), eq(manuscriptSections.manuscriptId, job.manuscriptId), eq(manuscriptSections.revisionId, job.baseRevisionId)
    )).orderBy(asc(manuscriptSections.sortOrder), asc(manuscriptSections.id));
    const proposalSections = normalizeManuscriptSections(sections.map((section) => ({
      sectionKey: section.sectionKey, heading: section.heading, level: section.level, sortOrder: section.sortOrder,
      content: section.id === job.targetSectionId ? applied.content : section.content
    })));
    const contentHash = manuscriptContentHash(proposalSections);
    const proposalRequestHash = stableHash({ jobPublicId: job.publicId, patchSetHash: set.patchSetHash, title: input.title.trim(),
      acceptedPatchKeys: applied.acceptedPatchKeys, rejectedPatchKeys: applied.rejectedPatchKeys, contentHash });
    const [proposalInsert] = await tx.insert(manuscriptProposals).values({
      projectId: job.projectId, manuscriptId: job.manuscriptId, baseRevisionId: job.baseRevisionId,
      proposalKind: "agent", contentHash, requestKey: input.requestKey, requestHash: proposalRequestHash,
      title: input.title.trim(), summary: `研究修订：接受 ${applied.acceptedPatchKeys.length} 项，拒绝 ${applied.rejectedPatchKeys.length} 项`, createdBy: input.actorId
    });
    const proposalId = Number(proposalInsert.insertId);
    await tx.insert(manuscriptProposalSections).values(proposalSections.map((section) => ({
      ...section, projectId: job.projectId, manuscriptId: job.manuscriptId, proposalId
    })));
    const now = new Date();
    const setFinalized = await tx.update(researchRevisionPatchSets).set({ status: "finalized", finalizedAt: now, version: set.version + 1 })
      .where(and(eq(researchRevisionPatchSets.id, set.id), eq(researchRevisionPatchSets.version, set.version)));
    if (affectedRows(setFinalized) !== 1) throw new ResearchRevisionStoreError("conflict", "补丁集合完成状态已变化");
    const jobFinalized = await tx.update(researchRevisionJobs).set({ status: "completed", phase: "finalize", outputProposalId: proposalId,
      completedAt: now, version: job.version + 1 })
      .where(and(eq(researchRevisionJobs.id, job.id), eq(researchRevisionJobs.version, job.version)));
    if (affectedRows(jobFinalized) !== 1) throw new ResearchRevisionStoreError("conflict", "研究修订任务完成状态已变化");
    await writeRevisionActionAudit(tx, { ...input, actorRole, job, action: "research_revision.finalize_proposal",
      after: { outputProposalId: proposalId, currentRevisionMoved: false, idempotent: false } });
    const [updated] = await tx.select().from(researchRevisionJobs).where(eq(researchRevisionJobs.id, job.id)).limit(1);
    return { job: updated!, proposalId, idempotent: false };
  });
}
