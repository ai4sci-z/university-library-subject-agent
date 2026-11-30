import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  createResearchCodeArtifact,
  createResearchCodeArtifactRevision,
  findResearchCodeArtifact,
  listResearchCodeArtifacts,
  ResearchCodeArtifactStoreError,
  type ResearchCodeArtifactView
} from "../lib/research-code-artifact-store.js";
import {
  researchPythonCodeArtifactInputSchema,
  researchPythonCodeArtifactSchema,
  type ResearchPythonCodeValidationResult
} from "../lib/research-code-artifact.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import { authedProcedure, router } from "../trpc.js";

const projectId = z.number().int().positive();
const artifactPublicId = z.string().uuid();
const revisionPublicId = z.string().uuid();
const requestKey = z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9._:-]+$/);
const title = z.string().trim().min(1).max(255).regex(/^[^\u0000-\u001f\u007f]+$/u);

function dto(item: ResearchCodeArtifactView) {
  const artifact = researchPythonCodeArtifactSchema.parse(item.currentRevision.artifactDocument);
  const stored = item.currentRevision.validationDocument as ResearchPythonCodeValidationResult;
  const validation = {
    schemaVersion: stored.schemaVersion,
    artifactHash: stored.artifactHash,
    validationHash: stored.validationHash,
    status: stored.status,
    riskLevel: stored.riskLevel,
    executionPerformed: false as const,
    executableClaimAllowed: false as const,
    syntax: {
      engine: stored.syntax.engine, engineVersion: stored.syntax.engineVersion, status: stored.syntax.status,
      diagnostics: stored.syntax.diagnostics.map((entry) => ({ code: entry.code, line: entry.line, column: entry.column, message: entry.message }))
    },
    dependencies: {
      importedModules: [...stored.dependencies.importedModules], declaredImportNames: [...stored.dependencies.declaredImportNames],
      undeclaredImports: [...stored.dependencies.undeclaredImports], unusedDeclarations: [...stored.dependencies.unusedDeclarations],
      relativeImports: [...stored.dependencies.relativeImports]
    },
    io: {
      observedInputs: [...stored.io.observedInputs], observedOutputs: [...stored.io.observedOutputs],
      undeclaredInputs: [...stored.io.undeclaredInputs], undeclaredOutputs: [...stored.io.undeclaredOutputs],
      unobservedRequiredInputs: [...stored.io.unobservedRequiredInputs]
    },
    findings: stored.findings.map((entry) => ({
      code: entry.code, category: entry.category, severity: entry.severity, line: entry.line,
      column: entry.column, symbol: entry.symbol, message: entry.message
    })),
    provenance: {
      modelAlias: stored.provenance.modelAlias, promptVersion: stored.provenance.promptVersion,
      toolVersion: stored.provenance.toolVersion, sourceRevisionIds: [...stored.provenance.sourceRevisionIds],
      generationRequestHash: stored.provenance.generationRequestHash, validatorVersion: stored.provenance.validatorVersion,
      syntaxEngine: stored.provenance.syntaxEngine, syntaxEngineVersion: stored.provenance.syntaxEngineVersion
    }
  };
  return {
    publicId: item.artifact.publicId,
    projectId: item.artifact.projectId,
    title: item.artifact.title,
    language: item.artifact.language,
    status: item.artifact.status,
    version: item.artifact.version,
    currentRevision: {
      publicId: item.currentRevision.publicId,
      revisionNo: item.currentRevision.revisionNo,
      artifact,
      validation,
      artifactHash: item.currentRevision.artifactHash,
      validationHash: item.currentRevision.validationHash,
      riskLevel: item.currentRevision.riskLevel,
      validationStatus: item.currentRevision.validationStatus,
      executionPerformed: false as const,
      executableClaimAllowed: false as const,
      provenance: {
        artifactSchemaVersion: item.currentRevision.artifactSchemaVersion,
        validationSchemaVersion: item.currentRevision.validationSchemaVersion,
        validatorVersion: item.currentRevision.validatorVersion,
        modelAlias: item.currentRevision.modelAlias,
        promptVersion: item.currentRevision.promptVersion,
        toolVersion: item.currentRevision.toolVersion
      },
      changeSummary: item.currentRevision.changeSummary,
      createdAt: item.currentRevision.createdAt
    },
    createdAt: item.artifact.createdAt,
    updatedAt: item.artifact.updatedAt
  };
}

function safeError(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  if (error instanceof ResearchCodeArtifactStoreError) {
    if (error.category === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "代码产物不存在" });
    if (error.category === "forbidden") throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权执行此操作" });
    if (error.category === "conflict") throw new TRPCError({ code: "CONFLICT", message: "代码产物已变化，请刷新后重试" });
    throw new TRPCError({ code: "BAD_REQUEST", message: "代码产物未通过静态验证" });
  }
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "代码产物服务暂时不可用" });
}

export const researchCodeArtifactsRouter = router({
  create: authedProcedure.input(z.object({
    projectId,
    title,
    requestKey,
    artifact: researchPythonCodeArtifactInputSchema
  }).strict()).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      const result = await createResearchCodeArtifact({ ...input, createdBy: ctx.user.id });
      return { item: dto(result.item), idempotent: result.idempotent };
    } catch (error) { safeError(error); }
  }),

  list: authedProcedure.input(z.object({
    projectId,
    limit: z.number().int().min(1).max(100).default(30)
  }).strict()).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    return { items: (await listResearchCodeArtifacts({ ...input, userId: ctx.user.id })).map(dto) };
  }),

  byId: authedProcedure.input(z.object({ projectId, artifactPublicId }).strict()).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    const item = await findResearchCodeArtifact({ ...input, userId: ctx.user.id });
    if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "代码产物不存在" });
    return { item: dto(item) };
  }),

  createRevision: authedProcedure.input(z.object({
    projectId,
    artifactPublicId,
    expectedCurrentRevisionPublicId: revisionPublicId,
    requestKey,
    artifact: researchPythonCodeArtifactInputSchema,
    changeSummary: z.string().trim().min(1).max(1_000).refine((value) => !value.includes("\0"), "修订说明不能包含 NUL").optional()
  }).strict()).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      const result = await createResearchCodeArtifactRevision({ ...input, createdBy: ctx.user.id });
      return { item: dto(result.item), idempotent: result.idempotent };
    } catch (error) { safeError(error); }
  })
});
