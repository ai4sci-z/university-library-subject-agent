import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { auditLogs, localUsers, projectMembers, researchCorpora, researchCorpusSourceHeads,
  researchCorpusSources, researchIndexJobs, researchIngestionJobs, researchProjects,
  researchSourceChunks, researchSourceObjects, users } from "../db/schema.js";
import { buildAuditRecord } from "./audit.js";
import { researchEmbeddingSpaceHash, resolveResearchEmbeddingConfig, type ResearchEmbeddingConfig } from "./research-embedding.js";
import type { SessionUser } from "../trpc.js";

export type IndexTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type IndexJob = typeof researchIndexJobs.$inferSelect;
export const INDEX_LEASE_MS = 60_000;
export const INDEX_MAX_ATTEMPTS = 3;
export const INDEX_DEADLINE_MS = 15 * 60_000;
const ACTIVE = ["queued", "running"] as const;

export function indexConfigHash(config: ResearchEmbeddingConfig) {
  return researchEmbeddingSpaceHash(config);
}

export class IndexControlError extends Error {
  constructor(readonly code: "lease_lost" | "access_changed" | "source_changed" | "config_changed" | "execution_timeout") {
    super(code);
  }
}

export function indexErrorMessage(code: string | null) {
  if (!code) return null;
  const messages: Record<string, string> = {
    not_configured: "向量服务尚未配置，请联系管理员后重试",
    config_changed: "向量服务配置已变更，请重新提交构建",
    access_changed: "发起人的项目权限或账号状态已变更",
    source_changed: "来源已撤销或解析版本已变更，请刷新后重新构建",
    execution_timeout: "本次构建超过时间限制，可重试并复用已完成向量",
    max_attempts: "任务多次中断，可重新提交并复用已完成向量",
    auth: "向量服务认证异常，请联系管理员",
    quota: "向量服务额度不足，请联系管理员",
    rate_limit: "向量服务暂时限流，请稍后重试",
    timeout: "向量服务响应超时，可重新提交并复用已完成向量",
    network: "向量服务连接中断，可重新提交并复用已完成向量",
    bad_response: "向量服务返回无效数据，请检查服务后重试",
    cancelled: "构建已取消，已完成的向量仍然保留"
  };
  return messages[code] ?? "向量构建暂时失败，请稍后重试";
}

export function indexJobDto(job: IndexJob) {
  return { id: job.id, publicId: job.publicId, corpusId: job.corpusId, ingestionJobId: job.ingestionJobId,
    status: job.status, version: job.version, totalChunks: job.totalChunks, processedChunks: job.processedChunks,
    embeddedChunks: job.embeddedChunks, reusedChunks: job.reusedChunks, failedChunks: job.failedChunks,
    errorMessage: indexErrorMessage(job.errorCode), createdAt: job.createdAt, startedAt: job.startedAt, completedAt: job.completedAt };
}

async function assertWriter(tx: IndexTransaction, projectId: number, actorId: number) {
  const [project] = await tx.select().from(researchProjects).where(eq(researchProjects.id, projectId)).for("update");
  const [member] = await tx.select().from(projectMembers).where(and(
    eq(projectMembers.projectId, projectId), eq(projectMembers.userId, actorId)
  )).for("share");
  const [actor] = await tx.select({ id: users.id }).from(users).where(eq(users.id, actorId)).for("share");
  const accounts = await tx.select({ status: localUsers.status }).from(localUsers).where(eq(localUsers.userId, actorId)).for("share");
  if (!actor || !project || project.status !== "active" || !member || !["owner", "editor"].includes(member.role)
    || accounts.some((account) => account.status !== "active")) throw new IndexControlError("access_changed");
}

async function assertSource(tx: IndexTransaction, job: Pick<IndexJob, "projectId" | "corpusId" | "ingestionJobId">) {
  const [corpus] = await tx.select().from(researchCorpora).where(and(
    eq(researchCorpora.projectId, job.projectId), eq(researchCorpora.id, job.corpusId)
  )).for("share");
  const [ingestion] = await tx.select().from(researchIngestionJobs).where(and(
    eq(researchIngestionJobs.id, job.ingestionJobId), eq(researchIngestionJobs.projectId, job.projectId),
    eq(researchIngestionJobs.corpusId, job.corpusId)
  )).for("share");
  if (!ingestion || ingestion.status !== "completed" || corpus?.status !== "active") throw new IndexControlError("source_changed");
  const [source] = await tx.select().from(researchCorpusSources).where(eq(researchCorpusSources.id, ingestion.corpusSourceId)).for("share");
  const [head] = await tx.select().from(researchCorpusSourceHeads).where(and(
    eq(researchCorpusSourceHeads.projectId, job.projectId), eq(researchCorpusSourceHeads.corpusSourceId, ingestion.corpusSourceId)
  )).for("share");
  if (!source || source.status !== "ready" || head?.ingestionJobId !== job.ingestionJobId || head.snapshotId !== ingestion.snapshotId) {
    throw new IndexControlError("source_changed");
  }
  const [object] = await tx.select({ revokedAt: researchSourceObjects.revokedAt, deletedAt: researchSourceObjects.deletedAt })
    .from(researchSourceObjects).where(eq(researchSourceObjects.id, source.objectId)).for("share");
  if (!object || object.revokedAt || object.deletedAt) throw new IndexControlError("source_changed");
}

export async function enqueueResearchIndexes(input: {
  projectId: number; corpusId: number; corpusSourceId?: number; requestKey: string;
}, actor: SessionUser, config = resolveResearchEmbeddingConfig()) {
  if (!config) throw new TRPCError({ code: "PRECONDITION_FAILED", message: indexErrorMessage("not_configured")! });
  return db.transaction(async (tx) => {
    await assertWriter(tx, input.projectId, actor.id);
    const heads = await tx.select({ ingestionJobId: researchCorpusSourceHeads.ingestionJobId })
      .from(researchCorpusSourceHeads).innerJoin(researchCorpusSources, and(
        eq(researchCorpusSources.projectId, researchCorpusSourceHeads.projectId),
        eq(researchCorpusSources.id, researchCorpusSourceHeads.corpusSourceId)
      )).where(and(eq(researchCorpusSources.projectId, input.projectId), eq(researchCorpusSources.corpusId, input.corpusId),
        eq(researchCorpusSources.status, "ready"), input.corpusSourceId === undefined ? undefined : eq(researchCorpusSources.id, input.corpusSourceId)))
      .orderBy(asc(researchCorpusSourceHeads.ingestionJobId)).limit(201);
    if (!heads.length) throw new TRPCError({ code: "BAD_REQUEST", message: "当前范围内没有已解析的文献" });
    if (heads.length > 200) throw new TRPCError({ code: "BAD_REQUEST", message: "批量构建每次最多200篇，请按单篇提交" });
    const configHash = indexConfigHash(config);
    const [pending] = await tx.select({ value: count() }).from(researchIndexJobs).where(and(
      eq(researchIndexJobs.projectId, input.projectId), inArray(researchIndexJobs.status, [...ACTIVE])
    ));
    let pendingCount = pending!.value;
    const jobs: ReturnType<typeof indexJobDto>[] = [];
    for (const head of heads) {
      const scope = { projectId: input.projectId, corpusId: input.corpusId, ingestionJobId: head.ingestionJobId };
      await assertSource(tx, scope);
      const [replay] = await tx.select().from(researchIndexJobs).where(and(
        eq(researchIndexJobs.ingestionJobId, head.ingestionJobId), eq(researchIndexJobs.createdBy, actor.id),
        eq(researchIndexJobs.requestKey, input.requestKey)
      ));
      if (replay) {
        if (replay.configHash !== configHash) throw new TRPCError({ code: "CONFLICT", message: "请求配置已变更，请重新提交" });
        jobs.push(indexJobDto(replay));
        continue;
      }
      const activeKey = `${head.ingestionJobId}:${configHash}`;
      const [active] = await tx.select().from(researchIndexJobs).where(eq(researchIndexJobs.activeKey, activeKey));
      if (active) { jobs.push(indexJobDto(active)); continue; }
      if (pendingCount >= 200) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "项目待构建任务已达200项，请等待或取消后再提交" });
      const [total] = await tx.select({ value: count() }).from(researchSourceChunks).where(and(
        eq(researchSourceChunks.ingestionJobId, head.ingestionJobId), eq(researchSourceChunks.status, "active")
      ));
      const [inserted] = await tx.insert(researchIndexJobs).values({ ...scope, publicId: randomUUID(), createdBy: actor.id,
        requestKey: input.requestKey, configHash, activeKey, totalChunks: total!.value });
      const id = Number(inserted.insertId);
      const [row] = await tx.select().from(researchIndexJobs).where(eq(researchIndexJobs.id, id));
      jobs.push(indexJobDto(row!));
      pendingCount += 1;
      await tx.insert(auditLogs).values(buildAuditRecord({ actor, action: "research_index.enqueue", targetType: "research_index",
        targetId: id, after: { projectId: input.projectId, corpusId: input.corpusId, totalChunks: total!.value } }));
    }
    return { items: jobs };
  });
}

export function indexLeaseCondition(job: IndexJob) {
  return and(eq(researchIndexJobs.id, job.id), eq(researchIndexJobs.status, "running"),
    eq(researchIndexJobs.leaseOwner, job.leaseOwner!), eq(researchIndexJobs.attempt, job.attempt),
    gt(researchIndexJobs.leaseExpiresAt, new Date()));
}

export async function claimResearchIndex(owner: string, runId?: number): Promise<IndexJob | null> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(researchIndexJobs).where(and(
      runId === undefined ? undefined : eq(researchIndexJobs.id, runId),
      or(eq(researchIndexJobs.status, "queued"), and(eq(researchIndexJobs.status, "running"),
        or(isNull(researchIndexJobs.leaseExpiresAt), lte(researchIndexJobs.leaseExpiresAt, new Date()))))
    )).orderBy(asc(researchIndexJobs.id)).limit(1).for("update", { skipLocked: true });
    if (!job) return null;
    if (job.attempt >= INDEX_MAX_ATTEMPTS) {
      await tx.update(researchIndexJobs).set({ status: "failed", activeKey: null, errorCode: "max_attempts", completedAt: new Date(),
        leaseOwner: null, leaseExpiresAt: null, version: job.version + 1 }).where(eq(researchIndexJobs.id, job.id));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: null, actorRole: "system", action: "research_index.failed",
        targetType: "research_index", targetId: job.id, outcome: "failure", reason: "max_attempts" }));
      return null;
    }
    const updated = { ...job, status: "running" as const, attempt: job.attempt + 1, version: job.version + 1,
      leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + INDEX_LEASE_MS), startedAt: job.startedAt ?? new Date() };
    await tx.update(researchIndexJobs).set({ status: updated.status, attempt: updated.attempt, version: updated.version,
      leaseOwner: owner, leaseExpiresAt: updated.leaseExpiresAt, startedAt: updated.startedAt }).where(eq(researchIndexJobs.id, job.id));
    return updated;
  });
}

export async function assertResearchIndexLease(tx: IndexTransaction, job: IndexJob) {
  await assertWriter(tx, job.projectId, job.createdBy);
  await assertSource(tx, job);
  const [current] = await tx.select().from(researchIndexJobs).where(indexLeaseCondition(job)).for("update");
  if (!current) throw new IndexControlError("lease_lost");
  if (current.startedAt && Date.now() - current.startedAt.getTime() > INDEX_DEADLINE_MS) throw new IndexControlError("execution_timeout");
  return current;
}

export async function finishResearchIndex(job: IndexJob, status: "completed" | "failed", errorCode: string | null = null) {
  return db.transaction(async (tx) => {
    if (status === "completed") {
      const current = await assertResearchIndexLease(tx, job);
      if (current.failedChunks > 0 || current.processedChunks !== current.totalChunks) {
        throw new Error("Index progress is incomplete");
      }
    }
    const [written] = await tx.update(researchIndexJobs).set({ status, errorCode, activeKey: null, completedAt: new Date(),
      leaseOwner: null, leaseExpiresAt: null, version: sql`${researchIndexJobs.version} + 1` }).where(indexLeaseCondition(job));
    if (written.affectedRows !== 1) return false;
    await tx.insert(auditLogs).values(buildAuditRecord({ actor: null, actorRole: "system", action: `research_index.${status}`,
      targetType: "research_index", targetId: job.id, outcome: status === "failed" ? "failure" : "success", reason: errorCode ?? undefined }));
    return true;
  });
}

export async function cancelResearchIndex(input: { projectId: number; jobId: number; expectedVersion: number }, actor: SessionUser) {
  return db.transaction(async (tx) => {
    await assertWriter(tx, input.projectId, actor.id);
    const [written] = await tx.update(researchIndexJobs).set({ status: "cancelled", errorCode: "cancelled", activeKey: null,
      leaseOwner: null, leaseExpiresAt: null, completedAt: new Date(), version: sql`${researchIndexJobs.version} + 1` }).where(and(
      eq(researchIndexJobs.id, input.jobId), eq(researchIndexJobs.projectId, input.projectId),
      eq(researchIndexJobs.version, input.expectedVersion), inArray(researchIndexJobs.status, [...ACTIVE])
    ));
    if (written.affectedRows !== 1) throw new TRPCError({ code: "CONFLICT", message: "索引任务状态已变更，请刷新后重试" });
    await tx.insert(auditLogs).values(buildAuditRecord({ actor, action: "research_index.cancel", targetType: "research_index", targetId: input.jobId }));
    return { cancelled: true };
  });
}

export async function listResearchIndexJobs(input: { projectId: number; corpusId: number; page?: number; pageSize?: number }) {
  const page = input.page ?? 1;
  const pageSize = input.pageSize ?? 20;
  const rows = await db.select({ job: researchIndexJobs, filename: researchSourceObjects.originalFilename,
    corpusSourceId: researchIngestionJobs.corpusSourceId }).from(researchIndexJobs)
    .innerJoin(researchIngestionJobs, eq(researchIngestionJobs.id, researchIndexJobs.ingestionJobId))
    .innerJoin(researchCorpusSources, eq(researchCorpusSources.id, researchIngestionJobs.corpusSourceId))
    .innerJoin(researchSourceObjects, eq(researchSourceObjects.id, researchCorpusSources.objectId))
    .where(and(eq(researchIndexJobs.projectId, input.projectId), eq(researchIndexJobs.corpusId, input.corpusId)))
    .orderBy(desc(researchIndexJobs.id)).limit(pageSize).offset((page - 1) * pageSize);
  const [total] = await db.select({ value: count(),
    active: sql<number>`coalesce(sum(${researchIndexJobs.status} in ('queued', 'running')), 0)`.mapWith(Number)
  }).from(researchIndexJobs).where(and(
    eq(researchIndexJobs.projectId, input.projectId), eq(researchIndexJobs.corpusId, input.corpusId)
  ));
  return { items: rows.map((row) => ({ ...indexJobDto(row.job), filename: row.filename, corpusSourceId: row.corpusSourceId })),
    total: total!.value, activeCount: total!.active, page, pageSize };
}
