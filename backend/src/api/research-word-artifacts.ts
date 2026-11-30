import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { safeWordFailureCode } from "../lib/research-word-errors.js";
import {
  cancelWordJob,
  createOrReuseWordExportJob,
  findWordJobByPublicId,
  listWordArtifactVersions,
  listWordJobs,
  ResearchWordStoreError,
  retryWordJob,
  wordExportNeedsRegeneration,
  WORD_TOOLCHAIN_CHANGED_MESSAGE,
  type ResearchWordJobRow,
  type ResearchWordVersionRow
} from "../lib/research-word-store.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import { authedProcedure, router } from "../trpc.js";

const projectId = z.number().int().positive();
const manuscriptId = z.number().int().positive();
const revisionId = z.number().int().positive();
const jobPublicId = z.string().uuid();
const requestKey = z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9._:-]+$/);
const expectedVersion = z.number().int().positive();

function jobDto(row: ResearchWordJobRow) {
  return {
    publicId: row.publicId,
    projectId: row.projectId,
    manuscriptId: row.manuscriptId,
    revisionId: row.revisionId,
    direction: row.direction,
    status: row.status,
    phase: row.phase,
    version: row.version,
    provenance: {
      generatorVersion: row.generatorVersion,
      presetVersion: row.presetVersion,
      schemaVersion: row.schemaVersion,
      equationPolicy: row.equationPolicy,
      toolchainVersion: row.toolchainVersion
    },
    gates: row.status === "completed" ? {
      package: row.packageGateStatus,
      reopen: row.reopenGateStatus,
      render: row.renderGateStatus
    } : null,
    outputProposalId: row.direction === "import" && row.status === "completed" ? row.outputProposalId : null,
    failure: row.status === "failed" ? {
      code: wordExportNeedsRegeneration(row) ? "word_toolchain_changed" : safeWordFailureCode(row.errorCode),
      message: wordExportNeedsRegeneration(row) ? WORD_TOOLCHAIN_CHANGED_MESSAGE : "Word 处理失败，未发布任何产物版本"
    } : null,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function versionDto(row: ResearchWordVersionRow) {
  return {
    publicId: row.publicId,
    projectId: row.projectId,
    manuscriptId: row.manuscriptId,
    revisionId: row.revisionId,
    versionNo: row.versionNo,
    filename: row.filename,
    byteSize: row.byteSize,
    mimeType: row.mimeType,
    provenance: {
      generatorVersion: row.generatorVersion,
      presetVersion: row.presetVersion,
      schemaVersion: row.schemaVersion,
      equationPolicy: row.equationPolicy,
      toolchainVersion: row.toolchainVersion
    },
    gates: {
      package: row.packageGateStatus,
      reopen: row.reopenGateStatus,
      render: row.renderGateStatus,
      pageCount: row.pageCount,
      warningCount: row.warningCount
    },
    downloadUrl: `/api/research-word/versions/${encodeURIComponent(row.publicId)}/download?projectId=${row.projectId}`,
    createdAt: row.createdAt
  };
}

function safeError(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  if (error instanceof ResearchWordStoreError) {
    if (error.category === "toolchain_changed") throw new TRPCError({ code: "PRECONDITION_FAILED", message: WORD_TOOLCHAIN_CHANGED_MESSAGE });
    if (error.category === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "Word 产物不存在" });
    if (error.category === "forbidden") throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权执行此操作" });
    if (error.category === "conflict" || error.category === "stale") {
      throw new TRPCError({ code: "CONFLICT", message: "Word 作业已经变化，请刷新后重试" });
    }
    if (error.category === "invalid") throw new TRPCError({ code: "BAD_REQUEST", message: "Word 导出请求不合法" });
  }
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Word 产物服务暂时不可用" });
}

async function requiredJob(project: number, publicId: string) {
  const job = await findWordJobByPublicId(project, publicId);
  if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "Word 产物不存在" });
  return job;
}

export const researchWordArtifactsRouter = router({
  createExport: authedProcedure.input(z.object({
    projectId, manuscriptId, revisionId, requestKey
  }).strict()).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      const result = await createOrReuseWordExportJob({ ...input, createdBy: ctx.user.id, auditContext: ctx });
      return { item: jobDto(result.job), idempotent: result.idempotent, reused: result.reused };
    } catch (error) {
      safeError(error);
    }
  }),

  listJobs: authedProcedure.input(z.object({
    projectId, manuscriptId: manuscriptId.optional(), limit: z.number().int().min(1).max(100).default(30)
  }).strict()).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    return { items: (await listWordJobs(input)).map(jobDto) };
  }),

  byJobId: authedProcedure.input(z.object({ projectId, jobPublicId }).strict()).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    return { item: jobDto(await requiredJob(input.projectId, input.jobPublicId)) };
  }),

  listVersions: authedProcedure.input(z.object({
    projectId, manuscriptId, limit: z.number().int().min(1).max(100).default(30)
  }).strict()).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    return { items: (await listWordArtifactVersions(input)).map(versionDto) };
  }),

  cancel: authedProcedure.input(z.object({ projectId, jobPublicId, expectedVersion }).strict())
    .mutation(async ({ input, ctx }) => {
      await requireProjectAccess(input.projectId, ctx.user.id, "write");
      const job = await requiredJob(input.projectId, input.jobPublicId);
      try {
        const changed = await cancelWordJob({
          projectId: input.projectId, jobId: job.id,
          expectedVersion: input.expectedVersion, requestedBy: ctx.user.id, auditContext: ctx
        });
        if (!changed) throw new TRPCError({ code: "CONFLICT", message: "Word 作业已经变化，请刷新后重试" });
        return { item: jobDto(await requiredJob(input.projectId, input.jobPublicId)) };
      } catch (error) {
        safeError(error);
      }
    }),

  retry: authedProcedure.input(z.object({ projectId, jobPublicId, expectedVersion }).strict())
    .mutation(async ({ input, ctx }) => {
      await requireProjectAccess(input.projectId, ctx.user.id, "write");
      const job = await requiredJob(input.projectId, input.jobPublicId);
      try {
        const changed = await retryWordJob({
          projectId: input.projectId, jobId: job.id,
          expectedVersion: input.expectedVersion, requestedBy: ctx.user.id, auditContext: ctx
        });
        if (!changed) throw new TRPCError({ code: "CONFLICT", message: "Word 作业已经变化，请刷新后重试" });
        return { item: jobDto(await requiredJob(input.projectId, input.jobPublicId)) };
      } catch (error) {
        safeError(error);
      }
    })
});
