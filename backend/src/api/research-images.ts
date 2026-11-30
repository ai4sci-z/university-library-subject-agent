import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  cancelResearchImageObservationRun,
  createOrReuseResearchImageObservationRun,
  findResearchImageAttachmentByPublicId,
  findResearchImageObservationRunByPublicId,
  listReadyResearchImageObservations,
  listResearchImageAttachments,
  listResearchImageObservationRuns,
  loadResearchImageObservationConfig,
  ResearchImageStoreError,
  revokeResearchImageAttachment,
  retryResearchImageObservationRun,
  type ResearchImageAttachmentRow,
  type ResearchImageObservationRow,
  type ResearchImageObservationRunRow,
  type ResearchImagePageRow
} from "../lib/research-image-store.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import { authedProcedure, router } from "../trpc.js";

const projectId = z.number().int().positive();
const publicId = z.string().uuid();
const requestKey = z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9._:-]+$/);
const expectedVersion = z.number().int().positive();

const listInput = z.object({ projectId, limit: z.number().int().min(1).max(100).default(30) }).strict();
const byIdInput = z.object({ projectId, attachmentId: publicId }).strict();
const startInput = z.object({
  projectId,
  attachmentId: publicId,
  pageId: publicId,
  capability: z.enum(["ocr", "vlm", "document_vision"]),
  requestKey,
  confirmExternalProcessing: z.literal(true)
}).strict();
const transitionInput = z.object({ projectId, runId: publicId, expectedVersion }).strict();
const retryInput = transitionInput.extend({ confirmExternalProcessing: z.literal(true) }).strict();
const revokeInput = z.object({ projectId, attachmentId: publicId, expectedVersion }).strict();

function attachmentDto(row: ResearchImageAttachmentRow) {
  return {
    publicId: row.publicId,
    projectId: row.projectId,
    kind: row.kind,
    title: row.title,
    sourceMimeType: row.sourceMimeType,
    sourceFormat: row.sourceFormat,
    displayWidth: row.displayWidth,
    displayHeight: row.displayHeight,
    pixelCount: row.pixelCount,
    status: row.status,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function pageDto(row: ResearchImagePageRow) {
  return {
    publicId: row.publicId,
    pageIndex: row.pageIndex,
    status: row.status,
    mediaType: row.mediaType,
    width: row.width,
    height: row.height,
    pixelCount: row.pixelCount,
    createdAt: row.createdAt
  };
}

function runDto(row: ResearchImageObservationRunRow) {
  return {
    publicId: row.publicId,
    capability: row.capability,
    status: row.status,
    phase: row.phase,
    version: row.version,
    modelAlias: row.modelAlias,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function observationDto(row: ResearchImageObservationRow) {
  return {
    publicId: row.publicId,
    ordinal: row.ordinal,
    kind: row.kind,
    content: row.content,
    confidence: row.confidencePpm / 1_000_000,
    bbox: {
      x: row.bboxX, y: row.bboxY, width: row.bboxWidth, height: row.bboxHeight,
      pageWidth: row.pageWidth, pageHeight: row.pageHeight
    },
    trust: row.trust,
    reviewRequired: row.reviewRequired,
    reviewState: row.reviewState,
    createdAt: row.createdAt
  };
}

export function researchImageProcessingDto(environment: NodeJS.ProcessEnv = process.env) {
  try {
    const config = loadResearchImageObservationConfig(environment);
    return {
      enabled: true,
      confirmationRequired: true,
      providerAlias: config.providerAlias,
      modelAlias: config.modelAlias
    };
  } catch {
    return { enabled: false, confirmationRequired: true, providerAlias: null, modelAlias: null };
  }
}

function safeStoreError(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  if (error instanceof ResearchImageStoreError) {
    if (error.category === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "图片附件或观察任务不存在" });
    if (error.category === "forbidden") throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权执行此操作" });
    if (error.category === "invalid" || error.category === "policy") {
      throw new TRPCError({ code: "BAD_REQUEST", message: error.category === "policy"
        ? "需要明确确认图片将由外部模型处理" : "图片观察请求不合法" });
    }
    if (error.category === "conflict" || error.category === "stale") {
      throw new TRPCError({ code: "CONFLICT", message: "图片附件或观察任务已经变化，请刷新后重试" });
    }
  }
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "图片观察服务暂时不可用" });
}

async function requireRun(projectIdValue: number, runPublicId: string) {
  const run = await findResearchImageObservationRunByPublicId(projectIdValue, runPublicId);
  if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "图片观察任务不存在" });
  return run;
}

export const researchImagesRouter = router({
  list: authedProcedure.input(listInput).query(async ({ ctx, input }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const items = await listResearchImageAttachments(input);
    return { items: items.map(attachmentDto), processing: researchImageProcessingDto() };
  }),

  byId: authedProcedure.input(byIdInput).query(async ({ ctx, input }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const bundle = await findResearchImageAttachmentByPublicId(input.projectId, input.attachmentId);
    if (!bundle || bundle.attachment.status !== "ready" || bundle.page.status !== "ready") {
      throw new TRPCError({ code: "NOT_FOUND", message: "图片附件不存在" });
    }
    const runs = await listResearchImageObservationRuns({
      projectId: input.projectId, attachmentId: bundle.attachment.id
    });
    const items = await Promise.all(runs.map(async (run) => ({
      ...runDto(run),
      observations: run.status === "completed"
        ? (await listReadyResearchImageObservations({
          projectId: input.projectId,
          attachmentId: bundle.attachment.id,
          pageId: bundle.page.id,
          runId: run.id
        })).map(observationDto)
        : []
    })));
    // 派生正文查询完成后再做一次成员复核，撤权请求赢得提交后不得把已加载正文发回浏览器。
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    return {
      item: attachmentDto(bundle.attachment),
      page: pageDto(bundle.page),
      runs: items,
      processing: researchImageProcessingDto()
    };
  }),

  startObservation: authedProcedure.input(startInput).mutation(async ({ ctx, input }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      const result = await createOrReuseResearchImageObservationRun({
        projectId: input.projectId,
        attachmentPublicId: input.attachmentId,
        pagePublicId: input.pageId,
        capability: input.capability,
        requestKey: input.requestKey,
        createdBy: ctx.user.id,
        confirmed: input.confirmExternalProcessing
      });
      return { item: runDto(result.run), idempotent: result.idempotent, reused: result.reused };
    } catch (error) {
      safeStoreError(error);
    }
  }),

  cancel: authedProcedure.input(transitionInput).mutation(async ({ ctx, input }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const run = await requireRun(input.projectId, input.runId);
    const changed = await cancelResearchImageObservationRun({
      projectId: input.projectId, runId: run.id,
      expectedVersion: input.expectedVersion, requestedBy: ctx.user.id
    });
    if (!changed) throw new TRPCError({ code: "CONFLICT", message: "图片观察任务已经变化，请刷新后重试" });
    return { ok: true };
  }),

  retry: authedProcedure.input(retryInput).mutation(async ({ ctx, input }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const run = await requireRun(input.projectId, input.runId);
    try {
      const changed = await retryResearchImageObservationRun({
        projectId: input.projectId, runId: run.id,
        expectedVersion: input.expectedVersion, requestedBy: ctx.user.id,
        confirmed: input.confirmExternalProcessing
      });
      if (!changed) throw new TRPCError({ code: "CONFLICT", message: "图片观察任务已经变化，请刷新后重试" });
      return { ok: true };
    } catch (error) {
      safeStoreError(error);
    }
  }),

  revoke: authedProcedure.input(revokeInput).mutation(async ({ ctx, input }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      const changed = await revokeResearchImageAttachment({
        projectId: input.projectId, attachmentPublicId: input.attachmentId,
        expectedVersion: input.expectedVersion, requestedBy: ctx.user.id
      });
      if (!changed) throw new TRPCError({ code: "CONFLICT", message: "图片附件已经变化，请刷新后重试" });
      return { ok: true };
    } catch (error) {
      safeStoreError(error);
    }
  })
});
