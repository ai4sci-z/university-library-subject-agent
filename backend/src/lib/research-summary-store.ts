import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  auditLogs,
  researchContextPacketItems,
  researchCorpusSourceHeads,
  researchCorpusSources,
  researchIngestionJobs,
  researchParserVersions,
  projectMembers,
  researchProjects,
  researchSourceChunks,
  researchSourceObjects,
  researchSummaryEvidenceAnchors,
  researchSummaryInputs,
  researchSummaryJobs,
  researchSummaryNodes
} from "../db/schema.js";
import {
  loadResearchSummaryConfig,
  RESEARCH_SUMMARY_PROMPT_VERSION,
  RESEARCH_SUMMARY_SCHEMA_CONTRACT_VERSION
} from "./research-summary-model.js";

export const RESEARCH_SUMMARY_SKILL_VERSION = "research-summary-worker-v1";

export type ResearchSummaryJobRow = typeof researchSummaryJobs.$inferSelect;
export type ResearchSummaryNodeRow = typeof researchSummaryNodes.$inferSelect;

export interface ResearchSummarySourceChunk {
  id: number;
  chunkKey: string;
  ordinal: number;
  sectionPath: unknown;
  content: string;
  contentHash: string;
}

export type ResearchSummaryOutboundPolicy = "require_confirmation" | "allow_configured";

export interface ResearchSummaryExternalApproval {
  policy: ResearchSummaryOutboundPolicy;
  confirmationVersion: string;
  confirmedBy: number;
  confirmedAt: Date | string;
  modelAlias: string;
}

export interface ResearchSummaryCheckpoint {
  schemaVersion: 1;
  externalApproval: {
    policy: ResearchSummaryOutboundPolicy;
    confirmationVersion: string;
    confirmedBy: number;
    confirmedAt: string;
    modelAlias: string;
  };
  completedNodeCount?: number;
  lastNodeKey?: string;
  treeHash?: string;
}

export interface ClaimedResearchSummary {
  job: ResearchSummaryJobRow;
  checkpoint: ResearchSummaryCheckpoint;
}

export interface ResearchSummaryJobInput {
  job: ResearchSummaryJobRow;
  chunks: ResearchSummarySourceChunk[];
  checkpoint: ResearchSummaryCheckpoint;
}

export interface PersistedResearchSummaryAnchor {
  chunkId: number;
  anchorKey: string;
  ordinal: number;
  quoteStart: number;
  quoteEnd: number;
  quoteHash: string;
  claimHint?: string;
}

export interface PersistedResearchSummaryInput {
  ordinal: number;
  inputKind: "chunk" | "summary";
  inputChunkId?: number;
  childSummaryNodeId?: number;
  inputHash: string;
}

export interface PersistResearchSummaryNodeInput {
  jobId: number;
  owner: string;
  node: {
    publicId?: string;
    level: "chunk" | "section" | "document";
    nodeKey: string;
    ordinal: number;
    sectionPath?: unknown;
    inputHash: string;
    outputHash: string;
    summaryText: string;
    coverage: number;
    qualityMetrics: Record<string, unknown>;
    inputTokenCount: number;
    outputTokenCount: number;
    reusedFromNodeId?: number;
  };
  inputs: PersistedResearchSummaryInput[];
  anchors: PersistedResearchSummaryAnchor[];
}

export type ResearchSummaryCheckpointResult =
  | { state: "running"; checkpointVersion: number }
  | { state: "cancelled" | "lease_lost"; checkpointVersion: number };

export class ResearchSummaryRegistrationError extends Error {
  constructor(
    public readonly category: "not_found" | "archived" | "revoked" | "not_ready" | "configuration" | "policy" | "idempotency_conflict",
    message: string
  ) {
    super(message);
    this.name = "ResearchSummaryRegistrationError";
  }
}

type SummaryTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockActiveSummaryApprover(
  tx: SummaryTransaction,
  projectId: number,
  userId: number
): Promise<"owner" | "editor" | null> {
  const [row] = await tx.select({
    projectStatus: researchProjects.status,
    memberRole: projectMembers.role
  }).from(researchProjects).innerJoin(projectMembers, and(
    eq(projectMembers.projectId, researchProjects.id),
    eq(projectMembers.userId, userId)
  )).where(eq(researchProjects.id, projectId)).for("update").limit(1);
  return row?.projectStatus === "active" && (row.memberRole === "owner" || row.memberRole === "editor")
    ? row.memberRole : null;
}

async function hasActiveSummaryApprover(projectId: number, userId: number): Promise<boolean> {
  const [row] = await db.select({
    projectStatus: researchProjects.status,
    memberRole: projectMembers.role
  }).from(researchProjects).innerJoin(projectMembers, and(
    eq(projectMembers.projectId, researchProjects.id),
    eq(projectMembers.userId, userId)
  )).where(eq(researchProjects.id, projectId)).limit(1);
  return row?.projectStatus === "active" && (row.memberRole === "owner" || row.memberRole === "editor");
}

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function clean(value: unknown, max: number): string {
  return String(value ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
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

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

export function loadResearchSummaryOutboundPolicy(environment: NodeJS.ProcessEnv = process.env):
"disabled" | ResearchSummaryOutboundPolicy {
  const policy = environment.RESEARCH_SUMMARY_OUTBOUND_POLICY?.trim() || "require_confirmation";
  if (policy !== "disabled" && policy !== "require_confirmation" && policy !== "allow_configured") {
    throw new ResearchSummaryRegistrationError("configuration", "RESEARCH_SUMMARY_OUTBOUND_POLICY 配置不合法");
  }
  return policy;
}

function normalizeExternalApproval(input: {
  approval: ResearchSummaryExternalApproval;
  createdBy: number;
  configuredModelAlias: string;
  environment?: NodeJS.ProcessEnv;
}): ResearchSummaryCheckpoint["externalApproval"] {
  const policy = loadResearchSummaryOutboundPolicy(input.environment);
  if (policy === "disabled") {
    throw new ResearchSummaryRegistrationError("policy", "研究摘要外部处理已被部署策略禁用");
  }
  if (input.approval.policy !== policy) {
    throw new ResearchSummaryRegistrationError("policy", "研究摘要确认策略与当前部署策略不一致");
  }
  if (input.approval.confirmedBy !== input.createdBy) {
    throw new ResearchSummaryRegistrationError("policy", "只能由本次作业创建者确认外部摘要处理");
  }
  if (input.approval.modelAlias !== input.configuredModelAlias) {
    throw new ResearchSummaryRegistrationError("policy", "用户确认的摘要模型与服务端当前模型不一致");
  }
  const confirmationVersion = clean(input.approval.confirmationVersion, 80);
  if (!confirmationVersion) throw new ResearchSummaryRegistrationError("policy", "缺少外部处理确认版本");
  const confirmedAt = new Date(input.approval.confirmedAt);
  if (!Number.isFinite(confirmedAt.getTime())) {
    throw new ResearchSummaryRegistrationError("policy", "外部处理确认时间无效");
  }
  const now = Date.now();
  if (confirmedAt.getTime() > now + 5 * 60_000 || confirmedAt.getTime() < now - 24 * 60 * 60_000) {
    throw new ResearchSummaryRegistrationError("policy", "外部处理确认已过期或来自未来");
  }
  return {
    policy,
    confirmationVersion,
    confirmedBy: input.approval.confirmedBy,
    confirmedAt: confirmedAt.toISOString(),
    modelAlias: input.approval.modelAlias
  };
}

export function parseResearchSummaryCheckpoint(value: unknown): ResearchSummaryCheckpoint {
  const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const approval = source.externalApproval && typeof source.externalApproval === "object"
    ? source.externalApproval as Record<string, unknown> : {};
  const policy = approval.policy;
  if (policy !== "require_confirmation" && policy !== "allow_configured") {
    throw new Error("SUMMARY_EXTERNAL_APPROVAL_MISSING");
  }
  const confirmedBy = Number(approval.confirmedBy);
  const confirmedAt = clean(approval.confirmedAt, 80);
  const confirmationVersion = clean(approval.confirmationVersion, 80);
  const modelAlias = clean(approval.modelAlias, 191);
  if (!Number.isInteger(confirmedBy) || confirmedBy <= 0 || !confirmedAt || !confirmationVersion || !modelAlias
    || !Number.isFinite(new Date(confirmedAt).getTime())) {
    throw new Error("SUMMARY_EXTERNAL_APPROVAL_INVALID");
  }
  const completedNodeCount = Number(source.completedNodeCount);
  return {
    schemaVersion: 1,
    externalApproval: { policy, confirmationVersion, confirmedBy, confirmedAt, modelAlias },
    ...(Number.isInteger(completedNodeCount) && completedNodeCount >= 0 ? { completedNodeCount } : {}),
    ...(typeof source.lastNodeKey === "string" && /^[a-f0-9]{64}$/.test(source.lastNodeKey)
      ? { lastNodeKey: source.lastNodeKey } : {}),
    ...(typeof source.treeHash === "string" && /^[a-f0-9]{64}$/.test(source.treeHash)
      ? { treeHash: source.treeHash } : {})
  };
}

function summaryJobInputHash(input: {
  projectId: number;
  corpusSourceId: number;
  snapshotId: number;
  ingestionJobId: number;
  parserVersionId: number;
  chunks: Array<Pick<ResearchSummarySourceChunk, "id" | "chunkKey" | "ordinal" | "sectionPath" | "contentHash">>;
  modelAlias: string;
  modelMode: string;
  externalApproval: ResearchSummaryCheckpoint["externalApproval"];
}): string {
  return sha256(stableJson({
    schemaVersion: 1,
    lineage: {
      projectId: input.projectId,
      corpusSourceId: input.corpusSourceId,
      snapshotId: input.snapshotId,
      ingestionJobId: input.ingestionJobId,
      parserVersionId: input.parserVersionId
    },
    chunks: input.chunks.map((chunk) => ({
      id: chunk.id,
      chunkKey: chunk.chunkKey,
      ordinal: chunk.ordinal,
      sectionPath: chunk.sectionPath,
      contentHash: chunk.contentHash
    })),
    modelAlias: input.modelAlias,
    modelMode: input.modelMode,
    promptVersion: RESEARCH_SUMMARY_PROMPT_VERSION,
    schemaContractVersion: RESEARCH_SUMMARY_SCHEMA_CONTRACT_VERSION,
    skillVersion: RESEARCH_SUMMARY_SKILL_VERSION,
    outboundPolicy: input.externalApproval.policy,
    confirmationVersion: input.externalApproval.confirmationVersion
  }));
}

export async function createOrReuseResearchSummaryJob(input: {
  projectId: number;
  corpusSourceId: number;
  requestKey: string;
  createdBy: number;
  externalApproval: ResearchSummaryExternalApproval;
  environment?: NodeJS.ProcessEnv;
}): Promise<{
  job: { id: number; publicId: string; status: ResearchSummaryJobRow["status"]; version: number };
  idempotent: boolean;
  reused: boolean;
}> {
  const requestKey = clean(input.requestKey, 64);
  if (!requestKey) throw new ResearchSummaryRegistrationError("idempotency_conflict", "摘要作业请求号不能为空");
  let config: ReturnType<typeof loadResearchSummaryConfig>;
  try {
    config = loadResearchSummaryConfig(input.environment ?? process.env);
  } catch {
    throw new ResearchSummaryRegistrationError("configuration", "研究摘要模型配置不可用");
  }
  const externalApproval = normalizeExternalApproval({
    approval: input.externalApproval,
    createdBy: input.createdBy,
    configuredModelAlias: config.modelId,
    environment: input.environment
  });

  return db.transaction(async (tx) => {
    const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
      .where(eq(researchProjects.id, input.projectId)).for("update").limit(1);
    if (!project) throw new ResearchSummaryRegistrationError("not_found", "科研项目不存在");
    if (project.status !== "active") throw new ResearchSummaryRegistrationError("archived", "科研项目已归档");
    if (!await lockActiveSummaryApprover(tx, input.projectId, input.createdBy)) {
      throw new ResearchSummaryRegistrationError("policy", "只有当前项目 owner/editor 可以确认外部摘要处理");
    }
    const [source] = await tx.select({
      corpusId: researchCorpusSources.corpusId,
      snapshotId: researchCorpusSources.snapshotId,
      objectId: researchCorpusSources.objectId,
      status: researchCorpusSources.status,
      revokedAt: researchCorpusSources.revokedAt,
      objectRevokedAt: researchSourceObjects.revokedAt,
      objectDeletedAt: researchSourceObjects.deletedAt,
      ingestionJobId: researchCorpusSourceHeads.ingestionJobId,
      headSnapshotId: researchCorpusSourceHeads.snapshotId,
      parserVersionId: researchIngestionJobs.parserVersionId,
      ingestionStatus: researchIngestionJobs.status
    }).from(researchCorpusSources)
      .innerJoin(researchSourceObjects, and(
        eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
        eq(researchSourceObjects.id, researchCorpusSources.objectId)
      ))
      .innerJoin(researchCorpusSourceHeads, and(
        eq(researchCorpusSourceHeads.projectId, researchCorpusSources.projectId),
        eq(researchCorpusSourceHeads.corpusSourceId, researchCorpusSources.id)
      ))
      .innerJoin(researchIngestionJobs, and(
        eq(researchIngestionJobs.projectId, researchCorpusSourceHeads.projectId),
        eq(researchIngestionJobs.id, researchCorpusSourceHeads.ingestionJobId)
      ))
      .where(and(
        eq(researchCorpusSources.projectId, input.projectId),
        eq(researchCorpusSources.id, input.corpusSourceId)
      )).for("update").limit(1);
    if (!source) throw new ResearchSummaryRegistrationError("not_ready", "语料来源尚无当前可查询解析代");
    if (source.status === "revoked" || source.revokedAt || source.objectRevokedAt || source.objectDeletedAt) {
      throw new ResearchSummaryRegistrationError("revoked", "语料来源已经撤权或删除");
    }
    if (source.status !== "ready" || source.ingestionStatus !== "completed"
      || source.snapshotId !== source.headSnapshotId) {
      throw new ResearchSummaryRegistrationError("not_ready", "语料来源当前解析代尚未完成");
    }
    const chunks = await tx.select({
      id: researchSourceChunks.id,
      chunkKey: researchSourceChunks.chunkKey,
      ordinal: researchSourceChunks.ordinal,
      sectionPath: researchSourceChunks.sectionPath,
      contentHash: researchSourceChunks.contentHash
    }).from(researchSourceChunks).where(and(
      eq(researchSourceChunks.projectId, input.projectId),
      eq(researchSourceChunks.corpusSourceId, input.corpusSourceId),
      eq(researchSourceChunks.snapshotId, source.snapshotId),
      eq(researchSourceChunks.ingestionJobId, source.ingestionJobId),
      eq(researchSourceChunks.status, "active")
    )).orderBy(asc(researchSourceChunks.ordinal));
    if (!chunks.length) throw new ResearchSummaryRegistrationError("not_ready", "当前解析代没有可摘要分片");
    const inputHash = summaryJobInputHash({
      projectId: input.projectId,
      corpusSourceId: input.corpusSourceId,
      snapshotId: source.snapshotId,
      ingestionJobId: source.ingestionJobId,
      parserVersionId: source.parserVersionId,
      chunks,
      modelAlias: config.modelId,
      modelMode: config.mode,
      externalApproval
    });

    const [requestReplay] = await tx.select().from(researchSummaryJobs).where(and(
      eq(researchSummaryJobs.projectId, input.projectId),
      eq(researchSummaryJobs.corpusSourceId, input.corpusSourceId),
      eq(researchSummaryJobs.requestKey, requestKey)
    )).limit(1);
    if (requestReplay) {
      if (requestReplay.inputHash !== inputHash) {
        throw new ResearchSummaryRegistrationError("idempotency_conflict", "同一摘要请求号不能用于不同解析代或模型契约");
      }
      return {
        job: { id: requestReplay.id, publicId: requestReplay.publicId, status: requestReplay.status, version: requestReplay.version },
        idempotent: true,
        reused: true
      };
    }
    const [reusable] = await tx.select().from(researchSummaryJobs).where(and(
      eq(researchSummaryJobs.projectId, input.projectId),
      eq(researchSummaryJobs.ingestionJobId, source.ingestionJobId),
      eq(researchSummaryJobs.inputHash, inputHash)
    )).limit(1);
    if (reusable) {
      return {
        job: { id: reusable.id, publicId: reusable.publicId, status: reusable.status, version: reusable.version },
        idempotent: false,
        reused: true
      };
    }
    const publicId = randomUUID();
    const [created] = await tx.insert(researchSummaryJobs).values({
      publicId,
      projectId: input.projectId,
      corpusId: source.corpusId,
      corpusSourceId: input.corpusSourceId,
      snapshotId: source.snapshotId,
      ingestionJobId: source.ingestionJobId,
      parserVersionId: source.parserVersionId,
      requestKey,
      inputHash,
      checkpoint: { schemaVersion: 1, externalApproval },
      modelAlias: config.modelId,
      modelMode: config.mode,
      promptVersion: RESEARCH_SUMMARY_PROMPT_VERSION,
      schemaContractVersion: RESEARCH_SUMMARY_SCHEMA_CONTRACT_VERSION,
      skillVersion: RESEARCH_SUMMARY_SKILL_VERSION,
      createdBy: input.createdBy
    });
    const actorRole = await lockActiveSummaryApprover(tx, input.projectId, input.createdBy);
    if (!actorRole) throw new ResearchSummaryRegistrationError("policy", "摘要确认人写权限已失效");
    await tx.insert(auditLogs).values({
      actorId: input.createdBy,
      actorRole: `project_${actorRole}`,
      action: "research_summary.disclose_create",
      targetType: "research_summary_job",
      targetId: publicId,
      afterValue: {
        providerAlias: config.modelId,
        policy: externalApproval.policy,
        confirmationVersion: externalApproval.confirmationVersion,
        inputFingerprint: inputHash.slice(0, 16),
        sourceCount: chunks.length
      },
      outcome: "success"
    });
    return {
      job: { id: Number(created.insertId), publicId, status: "queued", version: 1 },
      idempotent: false,
      reused: false
    };
  });
}

export async function findResearchSummaryJob(id: number): Promise<ResearchSummaryJobRow | null> {
  const [row] = await db.select().from(researchSummaryJobs).where(eq(researchSummaryJobs.id, id)).limit(1);
  return row ?? null;
}

export async function findResearchSummaryJobByPublicId(projectId: number, publicId: string): Promise<ResearchSummaryJobRow | null> {
  const [row] = await db.select().from(researchSummaryJobs).where(and(
    eq(researchSummaryJobs.projectId, projectId),
    eq(researchSummaryJobs.publicId, clean(publicId, 36))
  )).limit(1);
  return row ?? null;
}

export async function listResearchSummaryJobs(input: {
  projectId: number;
  corpusSourceId?: number;
  status?: ResearchSummaryJobRow["status"];
  limit?: number;
}): Promise<ResearchSummaryJobRow[]> {
  return db.select().from(researchSummaryJobs).where(and(
    eq(researchSummaryJobs.projectId, input.projectId),
    input.corpusSourceId === undefined ? undefined : eq(researchSummaryJobs.corpusSourceId, input.corpusSourceId),
    input.status === undefined ? undefined : eq(researchSummaryJobs.status, input.status)
  )).orderBy(desc(researchSummaryJobs.createdAt)).limit(Math.max(1, Math.min(100, input.limit ?? 50)));
}

async function deleteBuildingTree(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], jobId: number): Promise<void> {
  const nodeRows = await tx.select({ id: researchSummaryNodes.id }).from(researchSummaryNodes)
    .where(and(eq(researchSummaryNodes.summaryJobId, jobId), eq(researchSummaryNodes.status, "building")));
  const nodeIds = nodeRows.map((row) => row.id);
  if (!nodeIds.length) return;
  await tx.delete(researchContextPacketItems).where(inArray(researchContextPacketItems.summaryNodeId, nodeIds));
  await tx.delete(researchSummaryEvidenceAnchors).where(inArray(researchSummaryEvidenceAnchors.summaryNodeId, nodeIds));
  await tx.delete(researchSummaryInputs).where(inArray(researchSummaryInputs.summaryNodeId, nodeIds));
  await tx.delete(researchSummaryInputs).where(inArray(researchSummaryInputs.childSummaryNodeId, nodeIds));
  // 新节点只允许复用旧代节点，不允许旧代反向引用 building 节点，因此按 id 倒序即可。
  for (const nodeId of [...nodeIds].sort((left, right) => right - left)) {
    await tx.delete(researchSummaryNodes).where(and(
      eq(researchSummaryNodes.id, nodeId),
      eq(researchSummaryNodes.status, "building")
    ));
  }
}

export async function cancelResearchSummaryJob(input: {
  projectId: number;
  jobId: number;
  expectedVersion: number;
  requestedBy: number;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(researchSummaryJobs).where(and(
      eq(researchSummaryJobs.projectId, input.projectId),
      eq(researchSummaryJobs.id, input.jobId)
    )).for("update").limit(1);
    if (!job || job.version !== input.expectedVersion || !["queued", "running", "failed"].includes(job.status)) return false;
    await deleteBuildingTree(tx, job.id);
    const now = new Date();
    const result = await tx.update(researchSummaryJobs).set({
      status: "cancelled",
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: now,
      completedAt: now,
      errorCode: "cancelled_by_user",
      errorMessage: "摘要作业由项目成员取消",
      version: sql`${researchSummaryJobs.version} + 1`
    }).where(and(
      eq(researchSummaryJobs.id, job.id),
      eq(researchSummaryJobs.version, input.expectedVersion)
    ));
    return affectedRows(result) === 1;
  });
}

export async function retryResearchSummaryJob(input: {
  projectId: number;
  jobId: number;
  expectedVersion: number;
  requestedBy: number;
  externalApproval: ResearchSummaryExternalApproval;
  environment?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  let config: ReturnType<typeof loadResearchSummaryConfig>;
  try {
    config = loadResearchSummaryConfig(input.environment ?? process.env);
  } catch {
    throw new ResearchSummaryRegistrationError("configuration", "研究摘要模型配置不可用");
  }
  const externalApproval = normalizeExternalApproval({
    approval: input.externalApproval,
    createdBy: input.requestedBy,
    configuredModelAlias: config.modelId,
    environment: input.environment
  });
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(researchSummaryJobs).where(and(
      eq(researchSummaryJobs.projectId, input.projectId),
      eq(researchSummaryJobs.id, input.jobId)
    )).for("update").limit(1);
    if (!job || job.status !== "failed" || job.version !== input.expectedVersion) return false;
    const actorRole = await lockActiveSummaryApprover(tx, input.projectId, input.requestedBy);
    if (job.modelAlias !== config.modelId || !actorRole) return false;
    await deleteBuildingTree(tx, job.id);
    const result = await tx.update(researchSummaryJobs).set({
      status: "queued",
      phase: "chunk",
      attempt: 0,
      checkpointVersion: sql`${researchSummaryJobs.checkpointVersion} + 1`,
      checkpoint: { schemaVersion: 1, externalApproval },
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      nextAttemptAt: new Date(),
      errorCode: null,
      errorMessage: null,
      completedAt: null,
      version: sql`${researchSummaryJobs.version} + 1`
    }).where(and(eq(researchSummaryJobs.id, job.id), eq(researchSummaryJobs.version, input.expectedVersion)));
    if (affectedRows(result) !== 1) return false;
    await tx.insert(auditLogs).values({
      actorId: input.requestedBy,
      actorRole: `project_${actorRole}`,
      action: "research_summary.disclose_retry",
      targetType: "research_summary_job",
      targetId: job.publicId,
      afterValue: {
        providerAlias: config.modelId,
        policy: externalApproval.policy,
        confirmationVersion: externalApproval.confirmationVersion,
        inputFingerprint: job.inputHash.slice(0, 16)
      },
      outcome: "success"
    });
    return true;
  });
}

async function tryClaimResearchSummaryJob(row: ResearchSummaryJobRow, owner: string, leaseMs: number, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    let approval: ResearchSummaryCheckpoint["externalApproval"];
    try {
      approval = parseResearchSummaryCheckpoint(row.checkpoint).externalApproval;
    } catch {
      await tx.update(researchSummaryJobs).set({
        status: "failed", errorCode: "external_approval_invalid",
        errorMessage: "研究摘要外部处理确认已经失效", completedAt: now,
        version: sql`${researchSummaryJobs.version} + 1`
      }).where(and(eq(researchSummaryJobs.id, row.id), eq(researchSummaryJobs.version, row.version)));
      return false;
    }
    if (approval.modelAlias !== row.modelAlias
      || !await lockActiveSummaryApprover(tx, row.projectId, approval.confirmedBy)) {
      await tx.update(researchSummaryJobs).set({
        status: "failed", errorCode: "external_approval_stale",
        errorMessage: "研究摘要确认人已无当前项目写权限", completedAt: now,
        version: sql`${researchSummaryJobs.version} + 1`
      }).where(and(eq(researchSummaryJobs.id, row.id), eq(researchSummaryJobs.version, row.version)));
      return false;
    }
    const [head] = await tx.select({ ingestionJobId: researchCorpusSourceHeads.ingestionJobId })
      .from(researchCorpusSourceHeads).innerJoin(researchCorpusSources, and(
        eq(researchCorpusSources.projectId, researchCorpusSourceHeads.projectId),
        eq(researchCorpusSources.id, researchCorpusSourceHeads.corpusSourceId)
      )).innerJoin(researchSourceObjects, and(
        eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
        eq(researchSourceObjects.id, researchCorpusSources.objectId)
      )).where(and(
        eq(researchCorpusSourceHeads.projectId, row.projectId),
        eq(researchCorpusSourceHeads.corpusSourceId, row.corpusSourceId),
        eq(researchCorpusSourceHeads.ingestionJobId, row.ingestionJobId),
        eq(researchCorpusSources.status, "ready"),
        isNull(researchCorpusSources.revokedAt),
        isNull(researchSourceObjects.revokedAt),
        isNull(researchSourceObjects.deletedAt)
      )).limit(1);
    if (!head) {
      await tx.update(researchSummaryJobs).set({
        status: "failed",
        errorCode: "source_generation_invalidated",
        errorMessage: "语料当前解析代已变化或来源已撤权",
        completedAt: now,
        version: sql`${researchSummaryJobs.version} + 1`
      }).where(and(eq(researchSummaryJobs.id, row.id), eq(researchSummaryJobs.version, row.version)));
      return false;
    }
    const result = await tx.update(researchSummaryJobs).set({
      status: "running",
      leaseOwner: clean(owner, 191),
      leaseExpiresAt: new Date(now.getTime() + leaseMs),
      heartbeatAt: now,
      startedAt: row.startedAt ?? now,
      attempt: sql`${researchSummaryJobs.attempt} + 1`,
      version: sql`${researchSummaryJobs.version} + 1`
    }).where(and(
      eq(researchSummaryJobs.id, row.id),
      eq(researchSummaryJobs.version, row.version),
      lt(researchSummaryJobs.attempt, researchSummaryJobs.maxAttempts),
      or(
        and(eq(researchSummaryJobs.status, "queued"), or(
          isNull(researchSummaryJobs.nextAttemptAt), lte(researchSummaryJobs.nextAttemptAt, now)
        )),
        and(eq(researchSummaryJobs.status, "running"), or(
          isNull(researchSummaryJobs.leaseExpiresAt), lt(researchSummaryJobs.leaseExpiresAt, now)
        ))
      )
    ));
    return affectedRows(result) === 1;
  });
}

async function deadLetterExhaustedSummaryJobs(now: Date): Promise<void> {
  const rows = await db.select().from(researchSummaryJobs).where(and(
    inArray(researchSummaryJobs.status, ["queued", "running"]),
    sql`${researchSummaryJobs.attempt} >= ${researchSummaryJobs.maxAttempts}`,
    or(eq(researchSummaryJobs.status, "queued"), isNull(researchSummaryJobs.leaseExpiresAt), lt(researchSummaryJobs.leaseExpiresAt, now))
  )).limit(20);
  for (const row of rows) {
    await db.transaction(async (tx) => {
      const [live] = await tx.select().from(researchSummaryJobs).where(eq(researchSummaryJobs.id, row.id)).for("update").limit(1);
      if (!live || !["queued", "running"].includes(live.status) || live.attempt < live.maxAttempts) return;
      await deleteBuildingTree(tx, live.id);
      await tx.update(researchSummaryJobs).set({
        status: "failed",
        errorCode: "max_attempts_exhausted",
        errorMessage: "研究摘要作业已达到最大尝试次数",
        completedAt: now,
        leaseOwner: null,
        leaseExpiresAt: null,
        heartbeatAt: now,
        version: sql`${researchSummaryJobs.version} + 1`
      }).where(and(eq(researchSummaryJobs.id, live.id), eq(researchSummaryJobs.version, live.version)));
    });
  }
}

export async function claimNextResearchSummaryJob(owner: string, leaseMs = 45_000, now = new Date()): Promise<ClaimedResearchSummary | null> {
  await deadLetterExhaustedSummaryJobs(now);
  const candidates = await db.select().from(researchSummaryJobs).where(and(
    lt(researchSummaryJobs.attempt, researchSummaryJobs.maxAttempts),
    or(
      and(eq(researchSummaryJobs.status, "queued"), or(
        isNull(researchSummaryJobs.nextAttemptAt), lte(researchSummaryJobs.nextAttemptAt, now)
      )),
      and(eq(researchSummaryJobs.status, "running"), or(
        isNull(researchSummaryJobs.leaseExpiresAt), lt(researchSummaryJobs.leaseExpiresAt, now)
      ))
    )
  )).orderBy(asc(researchSummaryJobs.createdAt)).limit(20);
  for (const candidate of candidates) {
    if (!await tryClaimResearchSummaryJob(candidate, owner, leaseMs, now)) continue;
    const job = await findResearchSummaryJob(candidate.id);
    if (!job) throw new Error("SUMMARY_JOB_DISAPPEARED");
    return { job, checkpoint: parseResearchSummaryCheckpoint(job.checkpoint) };
  }
  return null;
}

export async function renewResearchSummaryLease(jobId: number, owner: string, leaseMs = 45_000): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(researchSummaryJobs).where(eq(researchSummaryJobs.id, jobId))
      .for("update").limit(1);
    if (!job || job.status !== "running" || job.leaseOwner !== clean(owner, 191)) return false;
    let approval: ResearchSummaryCheckpoint["externalApproval"];
    try {
      approval = parseResearchSummaryCheckpoint(job.checkpoint).externalApproval;
    } catch {
      return false;
    }
    if (approval.modelAlias !== job.modelAlias
      || !await lockActiveSummaryApprover(tx, job.projectId, approval.confirmedBy)) return false;
    const now = new Date();
    const result = await tx.update(researchSummaryJobs).set({
      heartbeatAt: now,
      leaseExpiresAt: new Date(now.getTime() + leaseMs),
      version: sql`${researchSummaryJobs.version} + 1`
    }).where(and(
      eq(researchSummaryJobs.id, jobId),
      eq(researchSummaryJobs.status, "running"),
      eq(researchSummaryJobs.leaseOwner, clean(owner, 191))
    ));
    return affectedRows(result) === 1;
  });
}

export async function checkpointResearchSummary(input: {
  jobId: number;
  owner: string;
  expectedCheckpointVersion: number;
  phase: ResearchSummaryJobRow["phase"];
  checkpoint: ResearchSummaryCheckpoint;
  leaseMs?: number;
}): Promise<ResearchSummaryCheckpointResult> {
  const now = new Date();
  const result = await db.update(researchSummaryJobs).set({
    phase: input.phase,
    checkpoint: input.checkpoint,
    checkpointVersion: input.expectedCheckpointVersion + 1,
    heartbeatAt: now,
    leaseExpiresAt: new Date(now.getTime() + (input.leaseMs ?? 45_000)),
    version: sql`${researchSummaryJobs.version} + 1`
  }).where(and(
    eq(researchSummaryJobs.id, input.jobId),
    eq(researchSummaryJobs.status, "running"),
    eq(researchSummaryJobs.leaseOwner, clean(input.owner, 191)),
    eq(researchSummaryJobs.checkpointVersion, input.expectedCheckpointVersion)
  ));
  if (affectedRows(result) === 1) return { state: "running", checkpointVersion: input.expectedCheckpointVersion + 1 };
  const [live] = await db.select({ status: researchSummaryJobs.status, checkpointVersion: researchSummaryJobs.checkpointVersion })
    .from(researchSummaryJobs).where(eq(researchSummaryJobs.id, input.jobId)).limit(1);
  return {
    state: live?.status === "cancelled" ? "cancelled" : "lease_lost",
    checkpointVersion: live?.checkpointVersion ?? input.expectedCheckpointVersion
  };
}

export async function loadResearchSummaryJobInput(job: ResearchSummaryJobRow): Promise<ResearchSummaryJobInput> {
  const [lineage] = await db.select({
    headJobId: researchCorpusSourceHeads.ingestionJobId,
    sourceStatus: researchCorpusSources.status,
    sourceRevokedAt: researchCorpusSources.revokedAt,
    objectRevokedAt: researchSourceObjects.revokedAt,
    objectDeletedAt: researchSourceObjects.deletedAt,
    ingestionStatus: researchIngestionJobs.status,
    parserStatus: researchParserVersions.status
  }).from(researchCorpusSourceHeads)
    .innerJoin(researchCorpusSources, and(
      eq(researchCorpusSources.projectId, researchCorpusSourceHeads.projectId),
      eq(researchCorpusSources.id, researchCorpusSourceHeads.corpusSourceId)
    ))
    .innerJoin(researchSourceObjects, and(
      eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
      eq(researchSourceObjects.id, researchCorpusSources.objectId)
    ))
    .innerJoin(researchIngestionJobs, and(
      eq(researchIngestionJobs.projectId, job.projectId),
      eq(researchIngestionJobs.id, job.ingestionJobId),
      eq(researchIngestionJobs.parserVersionId, job.parserVersionId)
    ))
    .innerJoin(researchParserVersions, and(
      eq(researchParserVersions.projectId, job.projectId),
      eq(researchParserVersions.id, job.parserVersionId)
    ))
    .where(and(
      eq(researchCorpusSourceHeads.projectId, job.projectId),
      eq(researchCorpusSourceHeads.corpusSourceId, job.corpusSourceId),
      eq(researchCorpusSourceHeads.snapshotId, job.snapshotId),
      eq(researchCorpusSourceHeads.ingestionJobId, job.ingestionJobId)
    )).limit(1);
  if (!lineage || lineage.headJobId !== job.ingestionJobId || lineage.sourceStatus !== "ready"
    || lineage.sourceRevokedAt || lineage.objectRevokedAt || lineage.objectDeletedAt
    || lineage.ingestionStatus !== "completed" || lineage.parserStatus !== "active") {
    throw new Error("SUMMARY_SOURCE_GENERATION_UNAVAILABLE");
  }
  const checkpoint = parseResearchSummaryCheckpoint(job.checkpoint);
  const configuredPolicy = loadResearchSummaryOutboundPolicy();
  if (configuredPolicy === "disabled" || configuredPolicy !== checkpoint.externalApproval.policy
    || checkpoint.externalApproval.modelAlias !== job.modelAlias
    || !await hasActiveSummaryApprover(job.projectId, checkpoint.externalApproval.confirmedBy)) {
    throw new Error("SUMMARY_EXTERNAL_APPROVAL_STALE");
  }
  const chunks = await db.select({
    id: researchSourceChunks.id,
    chunkKey: researchSourceChunks.chunkKey,
    ordinal: researchSourceChunks.ordinal,
    sectionPath: researchSourceChunks.sectionPath,
    content: researchSourceChunks.content,
    contentHash: researchSourceChunks.contentHash
  }).from(researchSourceChunks).where(and(
    eq(researchSourceChunks.projectId, job.projectId),
    eq(researchSourceChunks.corpusSourceId, job.corpusSourceId),
    eq(researchSourceChunks.snapshotId, job.snapshotId),
    eq(researchSourceChunks.ingestionJobId, job.ingestionJobId),
    eq(researchSourceChunks.status, "active")
  )).orderBy(asc(researchSourceChunks.ordinal));
  if (!chunks.length) throw new Error("SUMMARY_SOURCE_CHUNKS_UNAVAILABLE");
  return { job, chunks, checkpoint };
}

export async function findResearchSummaryNode(jobId: number, nodeKey: string): Promise<{
  row: ResearchSummaryNodeRow;
  anchors: Array<typeof researchSummaryEvidenceAnchors.$inferSelect>;
} | null> {
  const [row] = await db.select().from(researchSummaryNodes).where(and(
    eq(researchSummaryNodes.summaryJobId, jobId),
    eq(researchSummaryNodes.nodeKey, clean(nodeKey, 64))
  )).limit(1);
  if (!row) return null;
  const anchors = await db.select().from(researchSummaryEvidenceAnchors)
    .where(eq(researchSummaryEvidenceAnchors.summaryNodeId, row.id))
    .orderBy(asc(researchSummaryEvidenceAnchors.ordinal));
  return { row, anchors };
}

export async function persistResearchSummaryNode(input: PersistResearchSummaryNodeInput): Promise<{
  row: ResearchSummaryNodeRow;
  anchors: Array<typeof researchSummaryEvidenceAnchors.$inferSelect>;
}> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(researchSummaryJobs).where(eq(researchSummaryJobs.id, input.jobId)).for("update").limit(1);
    if (!job || job.status !== "running" || job.leaseOwner !== clean(input.owner, 191)) {
      throw new Error("SUMMARY_LEASE_LOST");
    }
    const approval = parseResearchSummaryCheckpoint(job.checkpoint).externalApproval;
    if (approval.modelAlias !== job.modelAlias
      || !await lockActiveSummaryApprover(tx, job.projectId, approval.confirmedBy)) {
      throw new Error("SUMMARY_EXTERNAL_APPROVAL_STALE");
    }
    const [existing] = await tx.select().from(researchSummaryNodes).where(and(
      eq(researchSummaryNodes.summaryJobId, job.id),
      eq(researchSummaryNodes.nodeKey, clean(input.node.nodeKey, 64))
    )).limit(1);
    if (existing) {
      if (existing.status !== "building" || existing.inputHash !== input.node.inputHash
        || existing.outputHash !== input.node.outputHash || existing.summaryText !== input.node.summaryText) {
        throw new Error("SUMMARY_NODE_IDEMPOTENCY_CONFLICT");
      }
      const anchors = await tx.select().from(researchSummaryEvidenceAnchors)
        .where(eq(researchSummaryEvidenceAnchors.summaryNodeId, existing.id))
        .orderBy(asc(researchSummaryEvidenceAnchors.ordinal));
      return { row: existing, anchors };
    }
    const [created] = await tx.insert(researchSummaryNodes).values({
      publicId: input.node.publicId ?? randomUUID(),
      projectId: job.projectId,
      corpusSourceId: job.corpusSourceId,
      snapshotId: job.snapshotId,
      ingestionJobId: job.ingestionJobId,
      summaryJobId: job.id,
      level: input.node.level,
      nodeKey: clean(input.node.nodeKey, 64),
      ordinal: input.node.ordinal,
      sectionPath: input.node.sectionPath ?? null,
      inputHash: input.node.inputHash,
      outputHash: input.node.outputHash,
      summaryText: input.node.summaryText,
      coverage: Math.max(0, Math.min(1, input.node.coverage)).toFixed(5),
      qualityMetrics: input.node.qualityMetrics,
      inputTokenCount: Math.max(0, input.node.inputTokenCount),
      outputTokenCount: Math.max(0, input.node.outputTokenCount),
      reusedFromNodeId: input.node.reusedFromNodeId ?? null
    });
    const nodeId = Number(created.insertId);
    if (input.inputs.length) {
      await tx.insert(researchSummaryInputs).values(input.inputs.map((item) => ({
        projectId: job.projectId,
        corpusSourceId: job.corpusSourceId,
        snapshotId: job.snapshotId,
        ingestionJobId: job.ingestionJobId,
        summaryNodeId: nodeId,
        ordinal: item.ordinal,
        inputKind: item.inputKind,
        inputChunkId: item.inputChunkId ?? null,
        childSummaryNodeId: item.childSummaryNodeId ?? null,
        inputHash: item.inputHash
      })));
    }
    if (input.anchors.length) {
      await tx.insert(researchSummaryEvidenceAnchors).values(input.anchors.map((anchor) => ({
        projectId: job.projectId,
        corpusSourceId: job.corpusSourceId,
        snapshotId: job.snapshotId,
        ingestionJobId: job.ingestionJobId,
        summaryNodeId: nodeId,
        chunkId: anchor.chunkId,
        anchorKey: clean(anchor.anchorKey, 64),
        ordinal: anchor.ordinal,
        quoteStart: anchor.quoteStart,
        quoteEnd: anchor.quoteEnd,
        quoteHash: anchor.quoteHash,
        claimHint: anchor.claimHint ? clean(anchor.claimHint, 500) : null
      })));
    }
    const [row] = await tx.select().from(researchSummaryNodes).where(eq(researchSummaryNodes.id, nodeId)).limit(1);
    if (!row) throw new Error("SUMMARY_NODE_PERSISTENCE_FAILED");
    const anchors = await tx.select().from(researchSummaryEvidenceAnchors)
      .where(eq(researchSummaryEvidenceAnchors.summaryNodeId, nodeId)).orderBy(asc(researchSummaryEvidenceAnchors.ordinal));
    return { row, anchors };
  });
}

export async function completeResearchSummaryJob(input: {
  jobId: number;
  owner: string;
  expectedCheckpointVersion: number;
  expectedNodeKeys: string[];
  treeHash: string;
  checkpoint: ResearchSummaryCheckpoint;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(researchSummaryJobs).where(eq(researchSummaryJobs.id, input.jobId)).for("update").limit(1);
    if (!job || job.status !== "running" || job.leaseOwner !== clean(input.owner, 191)
      || job.checkpointVersion !== input.expectedCheckpointVersion) return false;
    const approval = parseResearchSummaryCheckpoint(job.checkpoint).externalApproval;
    if (approval.modelAlias !== job.modelAlias
      || !await lockActiveSummaryApprover(tx, job.projectId, approval.confirmedBy)) return false;
    const [head] = await tx.select({ ingestionJobId: researchCorpusSourceHeads.ingestionJobId })
      .from(researchCorpusSourceHeads).where(and(
        eq(researchCorpusSourceHeads.projectId, job.projectId),
        eq(researchCorpusSourceHeads.corpusSourceId, job.corpusSourceId),
        eq(researchCorpusSourceHeads.snapshotId, job.snapshotId),
        eq(researchCorpusSourceHeads.ingestionJobId, job.ingestionJobId)
      )).for("update").limit(1);
    if (!head) return false;
    const nodes = await tx.select({
      key: researchSummaryNodes.nodeKey,
      status: researchSummaryNodes.status,
      outputHash: researchSummaryNodes.outputHash,
      summaryText: researchSummaryNodes.summaryText
    }).from(researchSummaryNodes).where(eq(researchSummaryNodes.summaryJobId, job.id));
    const expected = [...new Set(input.expectedNodeKeys)].sort();
    const actual = nodes.map((node) => node.key).sort();
    if (expected.length === 0 || stableJson(expected) !== stableJson(actual)
      || nodes.some((node) => node.status !== "building" || !node.outputHash || !node.summaryText)) return false;
    const now = new Date();
    await tx.update(researchSummaryNodes).set({ status: "ready" }).where(and(
      eq(researchSummaryNodes.summaryJobId, job.id),
      eq(researchSummaryNodes.status, "building")
    ));
    const result = await tx.update(researchSummaryJobs).set({
      status: "completed",
      phase: "finalize",
      checkpoint: { ...input.checkpoint, treeHash: input.treeHash, completedNodeCount: nodes.length },
      checkpointVersion: job.checkpointVersion + 1,
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: now,
      completedAt: now,
      errorCode: null,
      errorMessage: null,
      version: sql`${researchSummaryJobs.version} + 1`
    }).where(and(
      eq(researchSummaryJobs.id, job.id),
      eq(researchSummaryJobs.status, "running"),
      eq(researchSummaryJobs.leaseOwner, clean(input.owner, 191))
    ));
    if (affectedRows(result) !== 1) throw new Error("SUMMARY_FINALIZE_CAS_FAILED");
    return true;
  });
}

export async function failResearchSummaryJob(input: {
  jobId: number;
  owner: string;
  errorCode: string;
  errorMessage: string;
  retryable: boolean;
  now?: Date;
}): Promise<"retry_scheduled" | "failed" | "lease_lost"> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(researchSummaryJobs).where(eq(researchSummaryJobs.id, input.jobId)).for("update").limit(1);
    if (!job || job.status !== "running" || job.leaseOwner !== clean(input.owner, 191)) return "lease_lost";
    await deleteBuildingTree(tx, job.id);
    const now = input.now ?? new Date();
    const retry = input.retryable && job.attempt < job.maxAttempts;
    await tx.update(researchSummaryJobs).set({
      status: retry ? "queued" : "failed",
      phase: "chunk",
      checkpoint: { schemaVersion: 1, externalApproval: parseResearchSummaryCheckpoint(job.checkpoint).externalApproval },
      checkpointVersion: job.checkpointVersion + 1,
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: now,
      nextAttemptAt: retry ? new Date(now.getTime() + Math.min(60_000, 1_000 * 2 ** Math.max(0, job.attempt - 1))) : null,
      errorCode: clean(input.errorCode, 80),
      errorMessage: clean(input.errorMessage, 4_000),
      completedAt: retry ? null : now,
      version: sql`${researchSummaryJobs.version} + 1`
    }).where(eq(researchSummaryJobs.id, job.id));
    return retry ? "retry_scheduled" : "failed";
  });
}
