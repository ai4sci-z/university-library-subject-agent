import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  agentRunEvents,
  agentRunResearchBindings,
  agentRuns,
  auditLogs,
  claimEvidence,
  evidenceRegions,
  researchClaims,
  researchChunkEmbeddings,
  researchContextPacketItems,
  researchContextPackets,
  researchCorpora,
  researchCorpusSourceHeads,
  researchCorpusSources,
  researchIngestionJobs,
  researchParsedBlocks,
  researchPlanNodeRuns,
  researchSourceChunks,
  researchSourceObjects,
  researchSources,
  researchSummaryEvidenceAnchors,
  researchSummaryInputs,
  researchSummaryJobs,
  researchSummaryNodes
} from "../db/schema.js";
import { buildAuditRecord, writeAudit } from "../lib/audit.js";
import { cancelBoundAgentRunsForAccessChange } from "../lib/agent-run-store.js";
import { researchEmbeddingSpaceHash, resolveResearchEmbeddingConfig, searchResearchCorpus } from "../lib/research-embedding.js";
import { cancelResearchIndex, enqueueResearchIndexes, IndexControlError, indexErrorMessage, listResearchIndexJobs } from "../lib/research-index-store.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import { lockResearchIngestionWriter, ResearchIngestionRegistrationError, researchIngestionPublicationStatus } from "../lib/research-ingestion-store.js";
import { authedProcedure, router, type Context, type SessionUser } from "../trpc.js";

const projectInput = z.object({ projectId: z.number().int().positive() });
const corpusInput = projectInput.extend({ corpusId: z.number().int().positive() });
const ingestionInput = projectInput.extend({ ingestionId: z.number().int().positive() });
const transitionInput = ingestionInput.extend({
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().min(1).max(500).optional()
});

type AuthedContext = Context & { user: SessionUser };
type IngestionStatus = typeof researchIngestionJobs.$inferSelect.status;
type TransitionAction = "pause" | "resume" | "cancel" | "retry";

const transitionContract: Record<TransitionAction, {
  from: readonly IngestionStatus[];
  to: IngestionStatus;
  action: string;
}> = {
  pause: { from: ["queued", "running"], to: "paused", action: "research_ingestion.pause" },
  resume: { from: ["paused"], to: "queued", action: "research_ingestion.resume" },
  cancel: { from: ["queued", "running", "paused", "failed"], to: "cancelled", action: "research_ingestion.cancel" },
  retry: { from: ["failed"], to: "queued", action: "research_ingestion.retry" }
};

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

// 摄取表同时承载 worker 租约、幂等和故障诊断。普通科研成员只需要任务状态与
// 可理解的处理结果；requestKey/inputHash/checkpoint/leaseOwner/内部错误正文等
// 控制面字段不得因 `select()` 整行返回而泄漏到浏览器。
const ingestionClientColumns = {
  id: researchIngestionJobs.id,
  publicId: researchIngestionJobs.publicId,
  projectId: researchIngestionJobs.projectId,
  corpusId: researchIngestionJobs.corpusId,
  corpusSourceId: researchIngestionJobs.corpusSourceId,
  snapshotId: researchIngestionJobs.snapshotId,
  status: researchIngestionJobs.status,
  phase: researchIngestionJobs.phase,
  version: researchIngestionJobs.version,
  processedBytes: researchIngestionJobs.processedBytes,
  processedBlocks: researchIngestionJobs.processedBlocks,
  processedChunks: researchIngestionJobs.processedChunks,
  startedAt: researchIngestionJobs.startedAt,
  completedAt: researchIngestionJobs.completedAt,
  createdAt: researchIngestionJobs.createdAt,
  updatedAt: researchIngestionJobs.updatedAt,
  internalErrorCode: researchIngestionJobs.errorCode,
  internalCheckpoint: researchIngestionJobs.checkpoint
};

function safeIngestionError(status: IngestionStatus, code: string | null) {
  if (status !== "failed") return null;
  if (code === "invalid_utf8" || code === "invalid_text") return "文件文本编码或内容无效，请转换后重新上传";
  if (code === "source_too_large" || code?.includes("limit")) return "文件超过安全解析限制，请拆分或压缩内容后重试";
  if (code === "encrypted_pdf" || code === "encrypted_docx") return "加密文件暂不支持，请解除密码保护后重试";
  if (code === "damaged_pdf" || code === "damaged_docx") return "文件已损坏或格式不完整，无法解析";
  if (code === "no_extractable_text") return "文件中没有可提取文本；扫描型文档暂不支持";
  if (code === "macro_not_allowed" || code === "unsafe_xml" || code === "archive_path_traversal" || code?.startsWith("archive_")) {
    return "文件未通过安全检查，请移除宏、外部内容或异常压缩结构后重试";
  }
  if (code === "not_configured" || code === "rate_limit" || code === "server_error" || code === "timeout" || code === "network" || code?.startsWith("io_")) {
    return "文献处理服务暂时不可用，请稍后重试";
  }
  if (code === "auth" || code === "quota") return "文献处理服务配置异常，请联系管理员";
  if (code === "max_attempts_exhausted") return "文献处理多次失败，请检查文件后手动重试";
  return "文献处理失败，请重试；若持续失败，请联系管理员";
}

function ingestionClientDto(row: {
  id: number;
  publicId: string;
  projectId: number;
  corpusId: number;
  corpusSourceId: number;
  snapshotId: number;
  status: IngestionStatus;
  phase: typeof researchIngestionJobs.$inferSelect.phase;
  version: number;
  processedBytes: number;
  processedBlocks: number;
  processedChunks: number;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  internalErrorCode: string | null;
  internalCheckpoint: unknown;
}) {
  const { internalErrorCode, internalCheckpoint, ...visible } = row;
  return { ...visible, publicationStatus: researchIngestionPublicationStatus(internalCheckpoint),
    errorMessage: safeIngestionError(row.status, internalErrorCode) };
}

async function lockIngestionWriter(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], projectId: number, actorId: number) {
  try {
    await lockResearchIngestionWriter(tx, projectId, actorId);
  } catch (error) {
    if (!(error instanceof ResearchIngestionRegistrationError)) throw error;
    throw new TRPCError({ code: error.category === "not_found" ? "NOT_FOUND"
      : error.category === "forbidden" ? "FORBIDDEN" : "CONFLICT", message: error.message });
  }
}

function conflict(message = "摄取任务已被其他页面或 worker 修改，请刷新后重试"): never {
  throw new TRPCError({ code: "CONFLICT", message });
}

async function requireCorpus(projectId: number, corpusId: number) {
  const [corpus] = await db.select().from(researchCorpora).where(and(
    eq(researchCorpora.projectId, projectId),
    eq(researchCorpora.id, corpusId)
  )).limit(1);
  if (!corpus) throw new TRPCError({ code: "NOT_FOUND", message: "科研语料库不存在" });
  return corpus;
}

async function requireCorpusSource(projectId: number, corpusSourceId: number, options: { allowRevoked?: boolean } = {}) {
  const [source] = await db.select().from(researchCorpusSources).where(and(
    eq(researchCorpusSources.projectId, projectId),
    eq(researchCorpusSources.id, corpusSourceId)
  )).limit(1);
  if (!source || (!options.allowRevoked && source.status === "revoked")) {
    throw new TRPCError({ code: "NOT_FOUND", message: "语料来源不存在或已撤销" });
  }
  return source;
}

async function transitionIngestion(
  input: z.infer<typeof transitionInput>,
  ctx: AuthedContext,
  transition: TransitionAction
) {
  await requireProjectAccess(input.projectId, ctx.user.id, "write");
  const contract = transitionContract[transition];
  return db.transaction(async (tx) => {
    await lockIngestionWriter(tx, input.projectId, ctx.user.id);
    const [job] = await tx.select().from(researchIngestionJobs).where(and(
      eq(researchIngestionJobs.projectId, input.projectId), eq(researchIngestionJobs.id, input.ingestionId)
    )).for("update").limit(1);
    if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "摄取任务不存在" });
    if (job.version !== input.expectedVersion) conflict();
    if (!contract.from.includes(job.status)) {
      conflict(`摄取任务当前为 ${job.status}，不能执行${transition === "pause" ? "暂停" : transition === "resume" ? "恢复" : transition === "cancel" ? "取消" : "重试"}`);
    }
    if (transition !== "cancel" && ["pending", "invalid"].includes(researchIngestionPublicationStatus(job.checkpoint))) {
      conflict("文件尚未完成发布，请重新上传同一文件或取消任务");
    }
    const now = new Date();
    // running worker 必须保留租约，直到它在 checkpoint 边界观察到请求并安全落盘；
    // queued/paused/failed 没有活跃 worker，可以立即进入目标状态。
    const waitsForWorker = job.status === "running" && (transition === "pause" || transition === "cancel");
    const nextStatus = waitsForWorker ? job.status : contract.to;
    const stateUpdate = transition === "pause"
      ? {
          status: nextStatus,
          pauseRequestedAt: now,
          pauseRequestedBy: ctx.user.id,
          pauseReason: input.reason ?? null,
          ...(waitsForWorker ? {} : { leaseOwner: null, leaseExpiresAt: null }),
          version: sql`${researchIngestionJobs.version} + 1`
        }
      : transition === "resume"
        ? {
            status: contract.to,
            pauseRequestedAt: null,
            pauseRequestedBy: null,
            pauseReason: null,
            leaseOwner: null,
            leaseExpiresAt: null,
            heartbeatAt: null,
            nextAttemptAt: now,
            version: sql`${researchIngestionJobs.version} + 1`
          }
        : transition === "cancel"
          ? {
              status: nextStatus,
              cancelRequestedAt: now,
              cancelRequestedBy: ctx.user.id,
              cancelReason: input.reason ?? null,
              ...(waitsForWorker ? {} : {
                leaseOwner: null,
                leaseExpiresAt: null,
                heartbeatAt: null,
                completedAt: now
              }),
              version: sql`${researchIngestionJobs.version} + 1`
            }
          : {
              status: contract.to,
              attempt: 0,
              nextAttemptAt: now,
              errorCode: null,
              errorMessage: null,
              deadLetteredAt: null,
              completedAt: null,
              leaseOwner: null,
              leaseExpiresAt: null,
              heartbeatAt: null,
              version: sql`${researchIngestionJobs.version} + 1`
            };
    const [updated] = await tx.update(researchIngestionJobs).set(stateUpdate).where(and(
      eq(researchIngestionJobs.projectId, input.projectId),
      eq(researchIngestionJobs.id, input.ingestionId),
      eq(researchIngestionJobs.version, input.expectedVersion),
      inArray(researchIngestionJobs.status, [...contract.from])
    ));
    if (affectedRows(updated) !== 1) conflict();
    if (transition === "retry") {
      await tx.update(researchCorpusSources).set({
        status: "pending",
        version: sql`${researchCorpusSources.version} + 1`
      }).where(and(
        eq(researchCorpusSources.projectId, input.projectId),
        eq(researchCorpusSources.id, job.corpusSourceId),
        eq(researchCorpusSources.status, "failed")
      ));
    }
    if (transition === "cancel" && !waitsForWorker) {
      await tx.delete(researchChunkEmbeddings).where(eq(researchChunkEmbeddings.ingestionJobId, job.id));
      await tx.delete(researchSourceChunks).where(eq(researchSourceChunks.ingestionJobId, job.id));
      await tx.update(researchParsedBlocks).set({ parentBlockId: null })
        .where(eq(researchParsedBlocks.ingestionJobId, job.id));
      await tx.delete(researchParsedBlocks).where(eq(researchParsedBlocks.ingestionJobId, job.id));
      await tx.update(researchCorpusSources).set({
        status: "pending",
        version: sql`${researchCorpusSources.version} + 1`
      }).where(and(
        eq(researchCorpusSources.projectId, input.projectId),
        eq(researchCorpusSources.id, job.corpusSourceId),
        eq(researchCorpusSources.status, "ingesting")
      ));
    }
    await tx.insert(auditLogs).values(buildAuditRecord({
      actor: ctx.user,
      context: ctx,
      action: contract.action,
      targetType: "research_ingestion_job",
      targetId: job.publicId,
      before: { projectId: input.projectId, corpusId: job.corpusId, status: job.status, version: job.version },
      after: {
        status: nextStatus,
        requestedStatus: contract.to,
        pendingWorkerAcknowledgement: waitsForWorker,
        version: job.version + 1,
        reasonProvided: Boolean(input.reason)
      }
    }));
    return {
      id: job.id,
      publicId: job.publicId,
      status: nextStatus,
      requestedStatus: contract.to,
      pendingWorkerAcknowledgement: waitsForWorker,
      version: job.version + 1,
      checkpointVersion: job.checkpointVersion
    };
  });
}

const ingestionsRouter = router({
  list: authedProcedure.input(projectInput.extend({
    corpusId: z.number().int().positive().optional(),
    status: z.enum(["queued", "running", "paused", "completed", "failed", "cancelled", "all"]).default("all"),
    limit: z.number().int().min(1).max(100).default(50)
  })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    if (input.corpusId !== undefined) await requireCorpus(input.projectId, input.corpusId);
    const rows = await db.select(ingestionClientColumns).from(researchIngestionJobs).where(and(
      eq(researchIngestionJobs.projectId, input.projectId),
      input.corpusId === undefined ? undefined : eq(researchIngestionJobs.corpusId, input.corpusId),
      input.status === "all" ? undefined : eq(researchIngestionJobs.status, input.status)
    )).orderBy(desc(researchIngestionJobs.updatedAt)).limit(input.limit);
    return { items: rows.map(ingestionClientDto) };
  }),

  byId: authedProcedure.input(ingestionInput).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    const [job] = await db.select(ingestionClientColumns).from(researchIngestionJobs).where(and(
      eq(researchIngestionJobs.projectId, input.projectId),
      eq(researchIngestionJobs.id, input.ingestionId)
    )).limit(1);
    if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "摄取任务不存在" });
    return ingestionClientDto(job);
  }),

  pause: authedProcedure.input(transitionInput).mutation(({ input, ctx }) => transitionIngestion(input, ctx, "pause")),
  resume: authedProcedure.input(transitionInput).mutation(({ input, ctx }) => transitionIngestion(input, ctx, "resume")),
  cancel: authedProcedure.input(transitionInput).mutation(({ input, ctx }) => transitionIngestion(input, ctx, "cancel")),
  retry: authedProcedure.input(transitionInput).mutation(({ input, ctx }) => transitionIngestion(input, ctx, "retry"))
});

const sourcesRouter = router({
  list: authedProcedure.input(projectInput.extend({
    corpusId: z.number().int().positive().optional(),
    status: z.enum(["pending", "ingesting", "ready", "failed", "revoked", "all"]).default("all"),
    limit: z.number().int().min(1).max(200).default(100)
  })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    if (input.corpusId !== undefined) await requireCorpus(input.projectId, input.corpusId);
    const items = await db.select({
      id: researchCorpusSources.id,
      publicId: researchCorpusSources.publicId,
      corpusId: researchCorpusSources.corpusId,
      sourceId: researchCorpusSources.sourceId,
      snapshotId: researchCorpusSources.snapshotId,
      objectId: researchCorpusSources.objectId,
      editionLabel: researchCorpusSources.editionLabel,
      ordinal: researchCorpusSources.ordinal,
      status: researchCorpusSources.status,
      version: researchCorpusSources.version,
      revokedAt: researchCorpusSources.revokedAt,
      createdAt: researchCorpusSources.createdAt,
      updatedAt: researchCorpusSources.updatedAt,
      originalFilename: researchSourceObjects.originalFilename,
      mediaType: researchSourceObjects.mediaType,
      detectedFormat: researchSourceObjects.detectedFormat,
      byteSize: researchSourceObjects.byteSize,
      objectRevokedAt: researchSourceObjects.revokedAt,
      objectDeletedAt: researchSourceObjects.deletedAt
    }).from(researchCorpusSources).innerJoin(researchSourceObjects, and(
      eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
      eq(researchSourceObjects.id, researchCorpusSources.objectId)
    )).where(and(
      eq(researchCorpusSources.projectId, input.projectId),
      input.corpusId === undefined ? undefined : eq(researchCorpusSources.corpusId, input.corpusId),
      input.status === "all" ? undefined : eq(researchCorpusSources.status, input.status)
    )).orderBy(desc(researchCorpusSources.updatedAt)).limit(input.limit);
    return { items };
  }),

  revoke: authedProcedure.input(projectInput.extend({
    corpusSourceId: z.number().int().positive(),
    expectedVersion: z.number().int().positive(),
    scope: z.enum(["corpus", "project_object"]).default("corpus"),
    reason: z.string().trim().min(3).max(500)
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    return db.transaction(async (tx) => {
      await lockIngestionWriter(tx, input.projectId, ctx.user.id);
      const [target] = await tx.select().from(researchCorpusSources).where(and(
        eq(researchCorpusSources.projectId, input.projectId),
        eq(researchCorpusSources.id, input.corpusSourceId)
      )).for("update").limit(1);
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "语料来源不存在" });
      if (target.version !== input.expectedVersion) conflict("语料来源已被其他页面修改，请刷新后重试");
      if (target.status === "revoked") conflict("语料来源已经撤销");

      const affectedSources = input.scope === "project_object"
        ? await tx.select().from(researchCorpusSources).where(and(
            eq(researchCorpusSources.projectId, input.projectId),
            eq(researchCorpusSources.objectId, target.objectId)
          )).for("update")
        : [target];
      const sourceIds = affectedSources.map((source) => source.id);
      const now = new Date();
      const affectedEvidence = await tx.select({
        claimId: claimEvidence.claimId,
        evidenceId: claimEvidence.id
      }).from(claimEvidence).innerJoin(evidenceRegions, and(
        eq(evidenceRegions.projectId, claimEvidence.projectId),
        eq(evidenceRegions.id, claimEvidence.evidenceRegionId)
      )).where(and(
        eq(claimEvidence.projectId, input.projectId),
        inArray(evidenceRegions.corpusSourceId, sourceIds)
      ));
      const affectedClaimIds = [...new Set(affectedEvidence.map((item) => item.claimId))];

      if (input.scope === "project_object") {
        await tx.update(researchSourceObjects).set({ revokedAt: now }).where(and(
          eq(researchSourceObjects.projectId, input.projectId),
          eq(researchSourceObjects.id, target.objectId),
          isNull(researchSourceObjects.revokedAt)
        ));
      }
      await tx.update(researchCorpusSources).set({
        status: "revoked",
        revokedAt: now,
        version: sql`${researchCorpusSources.version} + 1`
      }).where(and(
        eq(researchCorpusSources.projectId, input.projectId),
        inArray(researchCorpusSources.id, sourceIds)
      ));

      await tx.update(researchIngestionJobs).set({
        cancelRequestedAt: now,
        cancelRequestedBy: ctx.user.id,
        cancelReason: input.reason,
        version: sql`${researchIngestionJobs.version} + 1`
      }).where(and(
        eq(researchIngestionJobs.projectId, input.projectId),
        inArray(researchIngestionJobs.corpusSourceId, sourceIds),
        eq(researchIngestionJobs.status, "running")
      ));
      await tx.update(researchIngestionJobs).set({
        status: "cancelled",
        cancelRequestedAt: now,
        cancelRequestedBy: ctx.user.id,
        cancelReason: input.reason,
        completedAt: now,
        leaseOwner: null,
        leaseExpiresAt: null,
        heartbeatAt: now,
        version: sql`${researchIngestionJobs.version} + 1`
      }).where(and(
        eq(researchIngestionJobs.projectId, input.projectId),
        inArray(researchIngestionJobs.corpusSourceId, sourceIds),
        inArray(researchIngestionJobs.status, ["queued", "paused", "failed"])
      ));

      // 摘要、上下文包和绑定 Agent 都是来源正文的派生产物。撤权事务必须先切断
      // 这些读取面，再删除 live chunk；否则旧 worker、旧 packet 或终态事件仍可能泄露正文。
      const affectedPacketRows = await tx.select({ id: researchContextPackets.id })
        .from(researchContextPackets)
        .innerJoin(researchContextPacketItems, and(
          eq(researchContextPacketItems.projectId, researchContextPackets.projectId),
          eq(researchContextPacketItems.packetId, researchContextPackets.id)
        )).where(and(
          eq(researchContextPackets.projectId, input.projectId),
          inArray(researchContextPacketItems.corpusSourceId, sourceIds)
        ));
      const affectedPacketIds = [...new Set(affectedPacketRows.map((row) => row.id))];
      const affectedRunRows = affectedPacketIds.length ? await tx.select({ id: agentRuns.id })
        .from(agentRuns)
        .innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
        .where(and(
          eq(agentRunResearchBindings.projectId, input.projectId),
          inArray(agentRunResearchBindings.contextPacketId, affectedPacketIds)
        )).for("update") : [];
      const affectedRunIds = affectedRunRows.map((row) => row.id);
      if (affectedPacketIds.length) {
        await cancelBoundAgentRunsForAccessChange(tx, {
          projectId: input.projectId,
          contextPacketIds: affectedPacketIds,
          actorId: ctx.user.id,
          reason: "科研 Agent 绑定的来源已经撤销"
        });
        await tx.update(researchContextPackets).set({
          status: "invalidated",
          invalidatedAt: now,
          invalidationReason: "source_revoked",
          version: sql`${researchContextPackets.version} + 1`
        }).where(and(
          eq(researchContextPackets.projectId, input.projectId),
          inArray(researchContextPackets.id, affectedPacketIds),
          eq(researchContextPackets.status, "ready")
        ));
      }
      if (affectedRunIds.length) {
        await tx.update(agentRuns).set({
          answer: null,
          errorCategory: "source_revoked",
          version: sql`${agentRuns.version} + 1`
        }).where(inArray(agentRuns.id, affectedRunIds));
        await tx.update(researchPlanNodeRuns).set({
          outputContent: null,
          errorCategory: "source_revoked",
          errorSummary: "绑定来源已撤销",
          version: sql`${researchPlanNodeRuns.version} + 1`
        }).where(inArray(researchPlanNodeRuns.runId, affectedRunIds));
        await tx.update(agentRunEvents).set({
          payload: { redacted: true, reason: "source_revoked" }
        }).where(and(
          inArray(agentRunEvents.runId, affectedRunIds),
          inArray(agentRunEvents.eventType, ["delta", "replace"])
        ));
      }
      await tx.update(researchSummaryJobs).set({
        status: "cancelled",
        leaseOwner: null,
        leaseExpiresAt: null,
        heartbeatAt: now,
        completedAt: now,
        errorCode: "source_revoked",
        errorMessage: "来源撤销，摘要作业已取消",
        version: sql`${researchSummaryJobs.version} + 1`
      }).where(and(
        eq(researchSummaryJobs.projectId, input.projectId),
        inArray(researchSummaryJobs.corpusSourceId, sourceIds),
        inArray(researchSummaryJobs.status, ["queued", "running", "failed"])
      ));
      await tx.update(researchSummaryNodes).set({
        status: "invalidated",
        summaryText: null,
        invalidatedAt: now,
        invalidationReason: "source_revoked"
      }).where(and(
        eq(researchSummaryNodes.projectId, input.projectId),
        inArray(researchSummaryNodes.corpusSourceId, sourceIds),
        inArray(researchSummaryNodes.status, ["building", "ready", "failed"])
      ));
      if (affectedPacketIds.length) {
        await tx.delete(researchContextPacketItems).where(and(
          eq(researchContextPacketItems.projectId, input.projectId),
          inArray(researchContextPacketItems.packetId, affectedPacketIds)
        ));
      }
      await tx.delete(researchSummaryEvidenceAnchors).where(and(
        eq(researchSummaryEvidenceAnchors.projectId, input.projectId),
        inArray(researchSummaryEvidenceAnchors.corpusSourceId, sourceIds)
      ));
      await tx.delete(researchSummaryInputs).where(and(
        eq(researchSummaryInputs.projectId, input.projectId),
        inArray(researchSummaryInputs.corpusSourceId, sourceIds),
        eq(researchSummaryInputs.inputKind, "chunk")
      ));
      await tx.delete(researchCorpusSourceHeads).where(and(
        eq(researchCorpusSourceHeads.projectId, input.projectId),
        inArray(researchCorpusSourceHeads.corpusSourceId, sourceIds)
      ));

      await tx.delete(researchChunkEmbeddings).where(and(
        eq(researchChunkEmbeddings.projectId, input.projectId),
        inArray(researchChunkEmbeddings.corpusSourceId, sourceIds)
      ));
      await tx.delete(researchSourceChunks).where(and(
        eq(researchSourceChunks.projectId, input.projectId),
        inArray(researchSourceChunks.corpusSourceId, sourceIds)
      ));
      await tx.update(researchParsedBlocks).set({ parentBlockId: null }).where(and(
        eq(researchParsedBlocks.projectId, input.projectId),
        inArray(researchParsedBlocks.corpusSourceId, sourceIds)
      ));
      await tx.delete(researchParsedBlocks).where(and(
        eq(researchParsedBlocks.projectId, input.projectId),
        inArray(researchParsedBlocks.corpusSourceId, sourceIds)
      ));

      // 删除 live chunk 后，evidence_regions 的五列复合外键会原子 SET NULL。
      // 历史定位与 claim link 保留，但已经撤销的全文证据不能继续把主张标成“已支持”。
      if (affectedClaimIds.length) {
        const remainingEvidence = await tx.select({
          claimId: claimEvidence.claimId,
          evidenceKind: claimEvidence.evidenceKind,
          supportType: claimEvidence.supportType,
          originChunkId: evidenceRegions.originChunkId
        }).from(claimEvidence)
          .leftJoin(evidenceRegions, eq(evidenceRegions.id, claimEvidence.evidenceRegionId))
          .where(inArray(claimEvidence.claimId, affectedClaimIds));
        for (const claimId of affectedClaimIds) {
          const available = remainingEvidence.filter((item) => item.claimId === claimId
            && (item.evidenceKind !== "fulltext" || item.originChunkId !== null));
          const supportTypes = new Set(available.map((item) => item.supportType));
          const status = supportTypes.has("contradicts") ? "contested" : supportTypes.has("supports") ? "supported" : "unsupported";
          await tx.update(researchClaims).set({ status }).where(and(
            eq(researchClaims.projectId, input.projectId),
            eq(researchClaims.id, claimId)
          ));
        }
      }

      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "research_corpus_source.revoke",
        targetType: "research_corpus_source",
        targetId: target.publicId,
        before: { projectId: input.projectId, status: target.status, version: target.version },
        after: {
          status: "revoked",
          version: target.version + 1,
          scope: input.scope,
          affectedSourceCount: sourceIds.length,
          objectRevoked: input.scope === "project_object",
          invalidatedEvidenceCount: affectedEvidence.length,
          invalidatedSummarySourceCount: sourceIds.length,
          invalidatedContextPacketCount: affectedPacketIds.length,
          redactedAgentRunCount: affectedRunIds.length,
          recomputedClaimCount: affectedClaimIds.length,
          reasonProvided: true
        }
      }));
      return {
        id: target.id,
        publicId: target.publicId,
        status: "revoked" as const,
        version: target.version + 1,
        scope: input.scope,
        affectedSourceCount: sourceIds.length,
        pendingWorkerAcknowledgement: affectedSources.some((source) => source.status === "ingesting")
      };
    });
  })
});

const blocksRouter = router({
  sample: authedProcedure.input(projectInput.extend({
    corpusSourceId: z.number().int().positive(),
    ingestionId: z.number().int().positive().optional(),
    afterOrdinal: z.number().int().min(-1).default(-1),
    limit: z.number().int().min(1).max(100).default(20)
  })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    await requireCorpusSource(input.projectId, input.corpusSourceId);
    if (input.ingestionId !== undefined) {
      const [job] = await db.select({ id: researchIngestionJobs.id }).from(researchIngestionJobs).where(and(
        eq(researchIngestionJobs.projectId, input.projectId),
        eq(researchIngestionJobs.corpusSourceId, input.corpusSourceId),
        eq(researchIngestionJobs.id, input.ingestionId)
      )).limit(1);
      if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "摄取任务不存在" });
    }
    const rows = await db.select({
      id: researchParsedBlocks.id,
      publicId: researchParsedBlocks.publicId,
      snapshotId: researchParsedBlocks.snapshotId,
      ingestionId: researchParsedBlocks.ingestionJobId,
      blockKind: researchParsedBlocks.blockKind,
      ordinal: researchParsedBlocks.ordinal,
      pageStart: researchParsedBlocks.pageStart,
      pageEnd: researchParsedBlocks.pageEnd,
      sectionPath: researchParsedBlocks.sectionPath,
      bbox: researchParsedBlocks.bbox,
      relations: researchParsedBlocks.relations,
      content: researchParsedBlocks.content,
      contentHash: researchParsedBlocks.contentHash,
      confidence: researchParsedBlocks.confidence
    }).from(researchParsedBlocks).where(and(
      eq(researchParsedBlocks.projectId, input.projectId),
      eq(researchParsedBlocks.corpusSourceId, input.corpusSourceId),
      input.ingestionId === undefined ? undefined : eq(researchParsedBlocks.ingestionJobId, input.ingestionId),
      sql`${researchParsedBlocks.ordinal} > ${input.afterOrdinal}`
    )).orderBy(asc(researchParsedBlocks.ordinal)).limit(input.limit + 1);
    const hasMore = rows.length > input.limit;
    const items = hasMore ? rows.slice(0, input.limit) : rows;
    return { items, hasMore, nextOrdinal: items.at(-1)?.ordinal ?? null };
  })
});

const chunksRouter = router({
  search: authedProcedure.input(projectInput.extend({
    corpusId: z.number().int().positive().optional(),
    query: z.string().trim().max(500).optional(),
    queryChunkId: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(50).default(10)
  }).superRefine((value, refinement) => {
    if (!value.query && value.queryChunkId === undefined) {
      refinement.addIssue({ code: "custom", path: ["query"], message: "请输入检索问题或选择一个语料片段" });
    }
  })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    if (input.corpusId !== undefined) await requireCorpus(input.projectId, input.corpusId);
    const audit = {
      actor: ctx.user,
      context: ctx,
      action: "research_corpus.search",
      targetType: input.corpusId === undefined ? "research_project" : "research_corpus",
      targetId: input.corpusId ?? input.projectId
    };
    const summary = {
      projectId: input.projectId,
      corpusId: input.corpusId ?? null,
      queryPresent: Boolean(input.query),
      queryChunkId: input.queryChunkId ?? null,
      limit: input.limit,
      // Retrieval may fail before determining its actual mode or result count.
      mode: null as Awaited<ReturnType<typeof searchResearchCorpus>>["mode"] | null,
      resultCount: null as number | null
    };
    try {
      const result = await searchResearchCorpus({
        projectId: input.projectId,
        corpusId: input.corpusId,
        query: input.query,
        queryChunkId: input.queryChunkId,
        limit: input.limit
      });
      summary.mode = result.mode;
      summary.resultCount = result.items.length;
      const sourceRows = result.items.length ? await db.select({
        chunkId: researchSourceChunks.id,
        sourceTitle: researchSources.title,
        originalFilename: researchSourceObjects.originalFilename
      }).from(researchSourceChunks)
        .innerJoin(researchCorpusSources, and(
          eq(researchCorpusSources.projectId, researchSourceChunks.projectId),
          eq(researchCorpusSources.id, researchSourceChunks.corpusSourceId)
        ))
        .innerJoin(researchSources, and(
          eq(researchSources.projectId, researchCorpusSources.projectId),
          eq(researchSources.id, researchCorpusSources.sourceId)
        ))
        .innerJoin(researchSourceObjects, and(
          eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
          eq(researchSourceObjects.id, researchCorpusSources.objectId)
        ))
        .where(and(
          eq(researchSourceChunks.projectId, input.projectId),
          inArray(researchSourceChunks.id, result.items.map((item) => item.chunkId))
        )) : [];
      const sourcesByChunk = new Map(sourceRows.map((row) => [row.chunkId, row]));
      const items = result.items.map((item) => ({
        ...item,
        sourceTitle: sourcesByChunk.get(item.chunkId)?.sourceTitle ?? "未命名文献",
        originalFilename: sourcesByChunk.get(item.chunkId)?.originalFilename ?? "未知文件"
      }));
      await writeAudit({ ...audit, after: summary });
      return { ...result, items };
    } catch (error) {
      await writeAudit({ ...audit, after: summary, outcome: "failure",
        reason: error instanceof TRPCError ? error.code : "INTERNAL_SERVER_ERROR"
      }).catch(() => undefined);
      // Audit unavailability must neither hide the original failure nor return success.
      throw error;
    }
  })
});

const indexesRouter = router({
  status: authedProcedure.input(corpusInput.extend({ page: z.number().int().min(1).max(100_000).default(1),
    pageSize: z.number().int().min(1).max(50).default(20) })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    await requireCorpus(input.projectId, input.corpusId);
    const config = resolveResearchEmbeddingConfig();
    // Keep the status counts aligned with the finite, nonzero array validation used by retrieval.
    const validVector = sql`(
      JSON_TYPE(${researchChunkEmbeddings.embedding}) = 'ARRAY'
      AND ${researchChunkEmbeddings.dimensions} BETWEEN 1 AND 65536
      AND JSON_LENGTH(${researchChunkEmbeddings.embedding}) = ${researchChunkEmbeddings.dimensions}
      AND NOT EXISTS (SELECT 1 FROM JSON_TABLE(COALESCE(${researchChunkEmbeddings.embedding}, JSON_ARRAY()),
        '$[*]' COLUMNS(component JSON PATH '$')) AS components
        WHERE JSON_TYPE(component) IS NULL OR JSON_TYPE(component) NOT IN ('INTEGER', 'DOUBLE'))
      AND EXISTS (SELECT 1 FROM JSON_TABLE(COALESCE(${researchChunkEmbeddings.embedding}, JSON_ARRAY()),
        '$[*]' COLUMNS(component JSON PATH '$')) AS nonzero_components
        WHERE CASE WHEN JSON_TYPE(component) IN ('INTEGER', 'DOUBLE') THEN CAST(component AS DOUBLE) <> 0 ELSE FALSE END)
    )`;
    const [totals] = await db.select({
      total: sql<number>`count(*)`.mapWith(Number),
      ready: sql<number>`coalesce(sum(${researchChunkEmbeddings.status} = 'ready' AND ${validVector}), 0)`.mapWith(Number),
      failed: sql<number>`coalesce(sum(${researchChunkEmbeddings.status} = 'failed'
        OR (${researchChunkEmbeddings.status} = 'ready' AND NOT COALESCE(${validVector}, FALSE))), 0)`.mapWith(Number)
    }).from(researchSourceChunks)
      .innerJoin(researchCorpusSources, and(eq(researchCorpusSources.id, researchSourceChunks.corpusSourceId),
        eq(researchCorpusSources.projectId, researchSourceChunks.projectId)))
      .innerJoin(researchCorpusSourceHeads, and(eq(researchCorpusSourceHeads.projectId, researchSourceChunks.projectId),
        eq(researchCorpusSourceHeads.corpusSourceId, researchSourceChunks.corpusSourceId),
        eq(researchCorpusSourceHeads.ingestionJobId, researchSourceChunks.ingestionJobId),
        eq(researchCorpusSourceHeads.snapshotId, researchSourceChunks.snapshotId)))
      .innerJoin(researchIngestionJobs, eq(researchIngestionJobs.id, researchSourceChunks.ingestionJobId))
      .leftJoin(researchChunkEmbeddings, and(eq(researchChunkEmbeddings.chunkId, researchSourceChunks.id),
        config ? and(eq(researchChunkEmbeddings.provider, config.provider), eq(researchChunkEmbeddings.model, config.model),
          eq(researchChunkEmbeddings.modelVersion, config.modelVersion),
          eq(researchChunkEmbeddings.spaceHash, researchEmbeddingSpaceHash(config))) : sql`false`))
      .where(and(eq(researchSourceChunks.projectId, input.projectId), eq(researchCorpusSources.corpusId, input.corpusId),
        eq(researchCorpusSources.status, "ready"), eq(researchIngestionJobs.status, "completed"), eq(researchSourceChunks.status, "active")));
    const summary = { total: totals!.total, ready: totals!.ready, failed: totals!.failed,
      pending: totals!.total - totals!.ready - totals!.failed };
    return { configured: Boolean(config), summary, ...await listResearchIndexJobs(input) };
  }),
  enqueue: authedProcedure.input(corpusInput.extend({
    corpusSourceId: z.number().int().positive().optional(), requestKey: z.string().uuid()
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    await requireCorpus(input.projectId, input.corpusId);
    try { return await enqueueResearchIndexes(input, ctx.user); }
    catch (error) {
      if (error instanceof IndexControlError) throw new TRPCError({ code: "CONFLICT", message: indexErrorMessage(error.code)! });
      throw error;
    }
  }),
  cancel: authedProcedure.input(projectInput.extend({
    jobId: z.number().int().positive(), expectedVersion: z.number().int().positive()
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try { return await cancelResearchIndex(input, ctx.user); }
    catch (error) {
      if (error instanceof IndexControlError) throw new TRPCError({ code: "CONFLICT", message: indexErrorMessage(error.code)! });
      throw error;
    }
  })
});

export const researchCorporaRouter = router({
  list: authedProcedure.input(projectInput.extend({
    status: z.enum(["active", "archived", "all"]).default("active")
  })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    const items = await db.select().from(researchCorpora).where(and(
      eq(researchCorpora.projectId, input.projectId),
      input.status === "all" ? undefined : eq(researchCorpora.status, input.status)
    )).orderBy(desc(researchCorpora.updatedAt));
    return { items };
  }),

  create: authedProcedure.input(projectInput.extend({
    name: z.string().trim().min(1).max(255),
    description: z.string().trim().max(5_000).optional()
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    return db.transaction(async (tx) => {
      const publicId = randomUUID();
      const [inserted] = await tx.insert(researchCorpora).values({
        publicId,
        projectId: input.projectId,
        name: input.name,
        description: input.description || null,
        createdBy: ctx.user.id
      });
      const id = Number(inserted.insertId);
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "research_corpus.create",
        targetType: "research_corpus",
        targetId: publicId,
        after: { projectId: input.projectId, id, version: 1, status: "active" }
      }));
      return { id, publicId, version: 1, status: "active" as const };
    });
  }),

  archive: authedProcedure.input(corpusInput.extend({
    expectedVersion: z.number().int().positive()
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const corpus = await requireCorpus(input.projectId, input.corpusId);
    if (corpus.version !== input.expectedVersion) {
      throw new TRPCError({ code: "CONFLICT", message: "语料库已被其他页面修改，请刷新后重试" });
    }
    if (corpus.status !== "active") {
      throw new TRPCError({ code: "CONFLICT", message: "语料库已经归档" });
    }
    return db.transaction(async (tx) => {
      const [updated] = await tx.update(researchCorpora).set({
        status: "archived",
        archivedAt: new Date(),
        version: sql`${researchCorpora.version} + 1`
      }).where(and(
        eq(researchCorpora.projectId, input.projectId),
        eq(researchCorpora.id, input.corpusId),
        eq(researchCorpora.status, "active"),
        eq(researchCorpora.version, input.expectedVersion)
      ));
      if (affectedRows(updated) !== 1) {
        throw new TRPCError({ code: "CONFLICT", message: "语料库已被其他页面修改，请刷新后重试" });
      }
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "research_corpus.archive",
        targetType: "research_corpus",
        targetId: corpus.publicId,
        before: { projectId: input.projectId, status: corpus.status, version: corpus.version },
        after: { status: "archived", version: corpus.version + 1 }
      }));
      return { id: corpus.id, publicId: corpus.publicId, status: "archived" as const, version: corpus.version + 1 };
    });
  }),

  ingestions: ingestionsRouter,
  indexes: indexesRouter,
  sources: sourcesRouter,
  blocks: blocksRouter,
  chunks: chunksRouter
});
