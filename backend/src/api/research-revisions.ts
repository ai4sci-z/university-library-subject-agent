import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { buildAuditRecord } from "../lib/audit.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import {
  cancelResearchRevisionJob,
  createOrReuseResearchRevisionJob,
  decideResearchRevisionPatch,
  finalizeResearchRevisionProposal,
  findResearchRevisionJob,
  listResearchRevisionJobs,
  loadResearchRevisionResult,
  refreshResearchRevisionJobCurrent,
  ResearchRevisionStoreError,
  retryResearchRevisionJob,
  type ResearchRevisionJobRow
} from "../lib/research-revision-store.js";
import { validateResearchRevisionModelAvailability } from "../lib/research-revision-model.js";
import { authedProcedure, router } from "../trpc.js";

const projectId = z.number().int().positive();
const manuscriptId = z.number().int().positive();
const jobId = z.string().uuid();
const patchItemId = z.string().uuid();
const requestKey = z.string().trim().min(8).max(48).regex(/^[A-Za-z0-9._:-]+$/);
const expectedVersion = z.number().int().positive();

function jobDto(row: ResearchRevisionJobRow) {
  return {
    id: row.publicId,
    projectId: row.projectId,
    manuscriptId: row.manuscriptId,
    baseRevisionId: row.baseRevisionId,
    targetSectionId: row.targetSectionId,
    targetSectionKey: row.targetSectionKey,
    baseRevisionHash: row.baseRevisionHash,
    baseSectionHash: row.baseSectionHash,
    evidenceSetHash: row.evidenceSetHash,
    objective: row.objective,
    status: row.status,
    phase: row.phase,
    version: row.version,
    attempt: row.attempt,
    maxAttempts: row.maxAttempts,
    generator: { modelAlias: row.generatorModelAlias, promptVersion: row.generatorPromptVersion },
    reviewer: { modelAlias: row.reviewerModelAlias, promptVersion: row.reviewerPromptVersion },
    schemaContractVersion: row.schemaContractVersion,
    rubricVersion: row.rubricVersion,
    processingPolicyVersion: row.processingPolicyVersion,
    usage: { inputTokens: row.usedInputTokens, outputTokens: row.usedOutputTokens, costMicros: row.usedCostMicros },
    outputProposalId: row.outputProposalId,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function safeError(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  if (error instanceof ResearchRevisionStoreError) {
    if (error.category === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "研究修订任务不存在" });
    if (error.category === "forbidden") throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权执行此操作" });
    if (error.category === "policy") throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
    throw new TRPCError({ code: "CONFLICT", message: "研究修订任务或其授权血缘已经变化，请刷新后重试" });
  }
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "研究修订服务暂时不可用" });
}

async function jobOr404(projectIdValue: number, publicId: string) {
  const job = await findResearchRevisionJob(projectIdValue, publicId);
  if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "研究修订任务不存在" });
  return job;
}

async function jobResponse(row: ResearchRevisionJobRow, options: { refresh?: boolean } = {}) {
  if (options.refresh !== false) {
    const freshness = await refreshResearchRevisionJobCurrent(row);
    row = freshness.job;
    if (!freshness.current) return { job: jobDto(row), patchSet: null };
  }
  const result = await loadResearchRevisionResult(row.id);
  if (!result) return { job: jobDto(row), patchSet: null };
  const findings = new Map<string, Array<{ severity: string; category: string; message: string; evidenceKeys: unknown }>>();
  for (const finding of result.findings) {
    const current = findings.get(String(finding.patchItemId)) ?? [];
    current.push({ severity: finding.severity, category: finding.category, message: finding.message, evidenceKeys: finding.evidenceKeys });
    findings.set(String(finding.patchItemId), current);
  }
  return {
    job: jobDto(row),
    patchSet: {
      id: result.patchSet.publicId,
      status: result.patchSet.status,
      version: result.patchSet.version,
      generatorSummary: result.patchSet.generatorSummary,
      patchSetHash: result.patchSet.patchSetHash,
      reviewOverall: result.patchSet.reviewOverall,
      reviewerSummary: result.patchSet.reviewerSummary,
      reviewHash: result.patchSet.reviewHash,
      counts: {
        patches: result.patchSet.patchCount,
        decided: result.patchSet.decisionCount,
        accepted: result.patchSet.acceptedCount,
        rejected: result.patchSet.rejectedCount
      },
      items: result.items.map((item) => ({
        id: item.publicId,
        patchKey: item.patchKey,
        ordinal: item.ordinal,
        range: { start: item.startOffset, end: item.endOffset },
        before: item.beforeText,
        beforeHash: item.beforeHash,
        replacement: item.replacementText,
        replacementHash: item.replacementHash,
        intent: item.intent,
        rationale: item.rationale,
        reviewerRecommendation: item.reviewerRecommendation,
        reviewerReason: item.reviewerReason,
        decision: item.decision,
        version: item.version,
        findings: findings.get(String(item.id)) ?? []
      }))
    }
  };
}

export const researchRevisionsRouter = router({
  processing: authedProcedure.input(z.strictObject({ projectId })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    try {
      const availability = validateResearchRevisionModelAvailability();
      return {
        enabled: true,
        confirmationRequired: true,
        generatorModelAlias: availability.generator.modelAlias,
        reviewerModelAlias: availability.reviewer.modelAlias
      };
    } catch {
      return { enabled: false, confirmationRequired: true, generatorModelAlias: null, reviewerModelAlias: null };
    }
  }),

  create: authedProcedure.input(z.strictObject({
    projectId,
    manuscriptId,
    baseRevisionId: z.number().int().positive(),
    targetSectionId: z.number().int().positive(),
    evidenceIds: z.array(z.number().int().positive()).min(1).max(200),
    objective: z.string().trim().min(1).max(2_000),
    requestKey,
    confirmExternalProcessing: z.literal(true),
    confirmedGeneratorModelAlias: z.string().trim().min(1).max(160),
    confirmedReviewerModelAlias: z.string().trim().min(1).max(160)
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      const result = await createOrReuseResearchRevisionJob({
        ...input,
        createdBy: ctx.user.id,
        auditRecord: buildAuditRecord({
          actor: ctx.user,
          context: ctx,
          action: "research_revision.disclose_create",
          targetType: "research_revision_job",
          after: { disclosureConfirmed: true }
        })
      });
      return { ...(await jobResponse(result.job, { refresh: false })), idempotent: result.idempotent };
    } catch (error) { return safeError(error); }
  }),

  list: authedProcedure.input(z.strictObject({
    projectId,
    manuscriptId: manuscriptId.optional(),
    limit: z.number().int().min(1).max(100).default(30)
  })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const rows = await listResearchRevisionJobs(input);
    return { items: rows.map(jobDto) };
  }),

  byId: authedProcedure.input(z.strictObject({ projectId, jobId })).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    return jobResponse(await jobOr404(input.projectId, input.jobId));
  }),

  cancel: authedProcedure.input(z.strictObject({ projectId, jobId, expectedVersion })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      if (!await cancelResearchRevisionJob({ projectId: input.projectId, publicId: input.jobId, actorId: ctx.user.id, expectedVersion: input.expectedVersion,
        auditRecord: buildAuditRecord({ actor: ctx.user, context: ctx, action: "research_revision.cancel", targetType: "research_revision_job" }) })) {
        throw new TRPCError({ code: "CONFLICT", message: "研究修订任务已变化，无法取消" });
      }
      const job = await jobOr404(input.projectId, input.jobId);
      return { job: jobDto(job) };
    } catch (error) { return safeError(error); }
  }),

  retry: authedProcedure.input(z.strictObject({
    projectId, jobId, expectedVersion, requestKey, confirmExternalProcessing: z.literal(true),
    confirmedGeneratorModelAlias: z.string().trim().min(1).max(160),
    confirmedReviewerModelAlias: z.string().trim().min(1).max(160)
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      if (!await retryResearchRevisionJob({ projectId: input.projectId, publicId: input.jobId, actorId: ctx.user.id,
        expectedVersion: input.expectedVersion, requestKey: input.requestKey, confirmExternalProcessing: true,
        confirmedGeneratorModelAlias: input.confirmedGeneratorModelAlias,
        confirmedReviewerModelAlias: input.confirmedReviewerModelAlias,
        auditRecord: buildAuditRecord({
          actor: ctx.user,
          context: ctx,
          action: "research_revision.disclose_retry",
          targetType: "research_revision_job",
          targetId: input.jobId,
          after: { disclosureConfirmed: true }
        })
      })) {
        throw new TRPCError({ code: "CONFLICT", message: "研究修订任务已变化，无法重试" });
      }
      const job = await jobOr404(input.projectId, input.jobId);
      return { job: jobDto(job) };
    } catch (error) { return safeError(error); }
  }),

  decidePatch: authedProcedure.input(z.strictObject({
    projectId, jobId, patchItemId, expectedJobVersion: expectedVersion,
    expectedPatchSetVersion: expectedVersion, expectedPatchItemVersion: expectedVersion,
    decision: z.enum(["accept", "reject"]), requestKey,
    reason: z.string().trim().min(1).max(500).optional()
  }).superRefine((value, context) => {
    if (value.decision === "reject" && !value.reason) context.addIssue({ code: "custom", path: ["reason"], message: "拒绝补丁时必须说明原因" });
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      const result = await decideResearchRevisionPatch({ ...input, jobPublicId: input.jobId, patchItemPublicId: input.patchItemId, actorId: ctx.user.id,
        auditRecord: buildAuditRecord({ actor: ctx.user, context: ctx, action: "research_revision.patch_decide", targetType: "research_revision_job" }) });
      return { ...(await jobResponse(result.job, { refresh: false })), idempotent: result.idempotent };
    } catch (error) { return safeError(error); }
  }),

  finalize: authedProcedure.input(z.strictObject({
    projectId, jobId, expectedJobVersion: expectedVersion, expectedPatchSetVersion: expectedVersion,
    requestKey, title: z.string().trim().min(1).max(255)
  })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      const proposalRequestKey = `rr-${createHash("sha256").update(`${input.jobId}:${input.requestKey}`).digest("hex").slice(0, 48)}`;
      const result = await finalizeResearchRevisionProposal({ projectId: input.projectId, jobPublicId: input.jobId,
        actorId: ctx.user.id, expectedJobVersion: input.expectedJobVersion,
        expectedPatchSetVersion: input.expectedPatchSetVersion, requestKey: proposalRequestKey, title: input.title,
        auditRecord: buildAuditRecord({ actor: ctx.user, context: ctx, action: "research_revision.finalize_proposal", targetType: "research_revision_job" }) });
      return { job: jobDto(result.job), outputProposalId: result.proposalId, proposalOnly: true, idempotent: result.idempotent };
    } catch (error) { return safeError(error); }
  })
});
