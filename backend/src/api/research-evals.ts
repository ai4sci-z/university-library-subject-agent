import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { loadResearchEvalRuntimeIdentity } from "../lib/research-eval-canary.js";
import {
  cancelResearchEvalRun,
  createOrReuseResearchEvalRun,
  describeResearchEvalCanary,
  findResearchEvalRunView,
  listEligibleResearchEvalSeedRuns,
  listEligibleResearchEvalProductBatchRuns,
  listResearchEvalRunViews,
  loadResearchEvalReport,
  ResearchEvalStoreError,
  retryResearchEvalRun,
  type ResearchEvalRunView
} from "../lib/research-eval-store.js";
import { RESEARCH_EVAL_SEED_DATASET_VERSION } from "../lib/research-eval-seed-dataset.js";
import {
  isResearchEvalJudgeCanaryEnvironmentAllowed,
  RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION
} from "../lib/research-eval-judge-canary.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import { authedProcedure, router } from "../trpc.js";

const projectId = z.number().int().positive();
const runPublicId = z.string().uuid();
const expectedVersion = z.number().int().positive();
const requestKey = z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9._:-]+$/);

const projectInput = z.object({ projectId }).strict();
const runInput = z.object({ projectId, runPublicId }).strict();
const transitionInput = z.object({ projectId, runPublicId, expectedVersion }).strict();
const createInput = z.union([
  z.object({
    projectId,
    requestKey,
    datasetKind: z.literal("seed"),
    agentRunPublicId: z.string().uuid()
  }).strict(),
  z.object({
    projectId,
    requestKey,
    datasetKind: z.literal("product_trace_batch"),
    agentRunPublicIds: z.array(z.string().uuid()).min(2).max(120)
      .refine((values) => new Set(values).size === values.length, "不能重复选择同一科研 Agent 运行")
  }).strict(),
  z.object({
    projectId,
    requestKey,
    datasetKind: z.literal("judge_canary")
  }).strict(),
  z.object({
    projectId,
    requestKey,
    datasetKind: z.literal("canary").optional()
  }).strict()
]);

function runDto(view: ResearchEvalRunView) {
  const row = view.run;
  return {
    publicId: row.publicId,
    projectId: row.projectId,
    status: row.status,
    phase: row.phase,
    version: row.version,
    ...view.dataset,
    progress: view.progress,
    budget: {
      maxCandidateCalls: row.maxCandidateCalls,
      maxJudgeCalls: row.maxJudgeCalls,
      maxInputTokens: row.maxInputTokens,
      maxOutputTokens: row.maxOutputTokens,
      maxCostMicros: row.maxCostMicros,
      maxWallTimeMs: row.maxWallTimeMs,
      usedCandidateCalls: row.usedCandidateCalls,
      usedJudgeCalls: row.usedJudgeCalls,
      usedInputTokens: row.usedInputTokens,
      usedOutputTokens: row.usedOutputTokens,
      usedCostMicros: row.usedCostMicros,
      activeWallTimeMs: row.activeWallTimeMs
    },
    usedCandidateCalls: row.usedCandidateCalls,
    usedJudgeCalls: row.usedJudgeCalls,
    usedInputTokens: row.usedInputTokens,
    usedOutputTokens: row.usedOutputTokens,
    usedCostMicros: row.usedCostMicros,
    activeWallTimeMs: row.activeWallTimeMs,
    failureCategory: row.errorCategory,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function safeError(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  if (error instanceof ResearchEvalStoreError) {
    if (error.category === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "科研评测运行不存在" });
    if (error.category === "forbidden") throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权执行科研评测" });
    if (error.category === "archived" || error.category === "conflict" || error.category === "lease_lost") {
      throw new TRPCError({ code: "CONFLICT", message: "科研评测状态已经变化，请刷新后重试" });
    }
  }
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "科研评测服务暂时不可用" });
}

export const researchEvalsRouter = router({
  processing: authedProcedure.input(projectInput).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    try {
      const identity = loadResearchEvalRuntimeIdentity();
      const judgeCanaryAvailable = isResearchEvalJudgeCanaryEnvironmentAllowed();
      return {
        enabled: true,
        ...describeResearchEvalCanary(),
        datasetOptions: [{
          kind: "canary" as const,
          label: "基础设施金丝雀",
          datasetVersion: describeResearchEvalCanary().datasetVersion,
          maturity: "canary" as const,
          caseCount: describeResearchEvalCanary().caseCount,
          externalProcessing: false,
          requiresAgentRun: false,
          available: true,
          disclaimer: describeResearchEvalCanary().disclaimer
        }, {
          kind: "seed" as const,
          label: "范围约束保持·产品运行回放（独立 S1）",
          datasetVersion: RESEARCH_EVAL_SEED_DATASET_VERSION,
          maturity: "seed" as const,
          caseCount: 1,
          externalProcessing: false,
          requiresAgentRun: true,
          available: true,
          disclaimer: "仅评估已完成真实科研 Agent 运行对范围约束的保持；不新增模型外发、不代表专家金标，也不核销原多轮澄清题。"
        }, {
          kind: "product_trace_batch" as const,
          label: "范围约束保持·真实产品批量回放（S6）",
          datasetVersion: null,
          maturity: "seed" as const,
          caseCount: null,
          caseCountRange: { min: 2, max: 120 },
          externalProcessing: false,
          requiresAgentRun: true,
          requiresAgentRuns: true,
          available: true,
          disclaimer: "仅批量回放 2–120 个本人同项目、已终态且具完整产品血缘的真实运行；固定零外发、真实 Judge 0，不代表专家金标或原 32 题覆盖。"
        }, {
          kind: "judge_canary" as const,
          label: "Judge A/B+B/A 零外发账本金丝雀",
          datasetVersion: RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
          maturity: "canary" as const,
          caseCount: 1,
          externalProcessing: false,
          requiresAgentRun: false,
          available: judgeCanaryAvailable,
          disclaimer: "仅验证合成 candidate 锚点与双顺序 receipt/pair 账本；外部模型 0、真实 Judge 0、Token/费用 0，非专家金标且不评价模型质量。"
        }],
        sourceCommit: identity.sourceCommit,
        migrationHead: identity.migrationHead,
        runtimeImageDigest: identity.runtimeImageDigest
      };
    } catch {
      return {
        enabled: false,
        ...describeResearchEvalCanary(),
        datasetOptions: [{
          kind: "canary" as const,
          label: "基础设施金丝雀",
          datasetVersion: describeResearchEvalCanary().datasetVersion,
          maturity: "canary" as const,
          caseCount: describeResearchEvalCanary().caseCount,
          externalProcessing: false,
          requiresAgentRun: false,
          available: false,
          disclaimer: describeResearchEvalCanary().disclaimer
        }, {
          kind: "seed" as const,
          label: "范围约束保持·产品运行回放（独立 S1）",
          datasetVersion: RESEARCH_EVAL_SEED_DATASET_VERSION,
          maturity: "seed" as const,
          caseCount: 1,
          externalProcessing: false,
          requiresAgentRun: true,
          available: false,
          disclaimer: "仅评估已完成真实科研 Agent 运行对范围约束的保持；不新增模型外发、不代表专家金标，也不核销原多轮澄清题。"
        }, {
          kind: "product_trace_batch" as const,
          label: "范围约束保持·真实产品批量回放（S6）",
          datasetVersion: null,
          maturity: "seed" as const,
          caseCount: null,
          caseCountRange: { min: 2, max: 120 },
          externalProcessing: false,
          requiresAgentRun: true,
          requiresAgentRuns: true,
          available: false,
          disclaimer: "仅批量回放 2–120 个本人同项目、已终态且具完整产品血缘的真实运行；固定零外发、真实 Judge 0，不代表专家金标或原 32 题覆盖。"
        }, {
          kind: "judge_canary" as const,
          label: "Judge A/B+B/A 零外发账本金丝雀",
          datasetVersion: RESEARCH_EVAL_JUDGE_CANARY_DATASET_VERSION,
          maturity: "canary" as const,
          caseCount: 1,
          externalProcessing: false,
          requiresAgentRun: false,
          available: false,
          disclaimer: "仅验证合成 candidate 锚点与双顺序 receipt/pair 账本；外部模型 0、真实 Judge 0、Token/费用 0，非专家金标且不评价模型质量。"
        }],
        sourceCommit: null,
        migrationHead: null,
        runtimeImageDigest: null
      };
    }
  }),

  eligibleSeedRuns: authedProcedure.input(projectInput.extend({
    limit: z.number().int().min(1).max(100).default(50)
  }).strict()).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    return {
      items: await listEligibleResearchEvalSeedRuns({
        projectId: input.projectId,
        actorId: ctx.user.id,
        limit: input.limit
      })
    };
  }),

  eligibleProductBatchRuns: authedProcedure.input(projectInput.extend({
    limit: z.number().int().min(2).max(120).default(120)
  }).strict()).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    return {
      items: await listEligibleResearchEvalProductBatchRuns({
        projectId: input.projectId,
        actorId: ctx.user.id,
        limit: input.limit
      })
    };
  }),

  create: authedProcedure.input(createInput).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      if (input.datasetKind === "judge_canary" && !isResearchEvalJudgeCanaryEnvironmentAllowed()) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Judge 账本金丝雀仅允许本地零外发环境"
        });
      }
      const result = await createOrReuseResearchEvalRun({
        projectId: input.projectId,
        actorId: ctx.user.id,
        requestKey: input.requestKey,
        datasetKind: input.datasetKind ?? "canary",
        agentRunPublicId: input.datasetKind === "seed" ? input.agentRunPublicId : undefined,
        agentRunPublicIds: input.datasetKind === "product_trace_batch" ? input.agentRunPublicIds : undefined,
        audit: {
          actor: ctx.user,
          context: ctx,
          action: "research_eval.create",
          targetType: "research_eval_run"
        }
      });
      const view = await findResearchEvalRunView(input.projectId, result.run.publicId);
      if (!view) throw new ResearchEvalStoreError("not_found", "评测运行不存在");
      return { run: runDto(view), replayed: result.replayed };
    } catch (error) {
      safeError(error);
    }
  }),

  list: authedProcedure.input(projectInput.extend({ limit: z.number().int().min(1).max(100).default(50) }))
    .query(async ({ input, ctx }) => {
      await requireProjectAccess(input.projectId, ctx.user.id, "read");
      return { items: (await listResearchEvalRunViews(input.projectId, input.limit)).map(runDto) };
    }),

  byId: authedProcedure.input(runInput).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    const view = await findResearchEvalRunView(input.projectId, input.runPublicId);
    if (!view) throw new TRPCError({ code: "NOT_FOUND", message: "科研评测运行不存在" });
    return { run: runDto(view) };
  }),

  report: authedProcedure.input(runInput).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read");
    try {
      const result = await loadResearchEvalReport(input.projectId, input.runPublicId);
      if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "科研评测报告不存在" });
      return {
        run: runDto(result.view),
        reportHash: result.reportHash,
        cases: result.cases,
        summary: result.summary
      };
    } catch (error) {
      safeError(error);
    }
  }),

  cancel: authedProcedure.input(transitionInput).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      const row = await cancelResearchEvalRun({
        projectId: input.projectId,
        runPublicId: input.runPublicId,
        expectedVersion: input.expectedVersion,
        actorId: ctx.user.id,
        audit: {
          actor: ctx.user,
          context: ctx,
          action: "research_eval.cancel",
          targetType: "research_eval_run",
          targetId: input.runPublicId,
          before: { version: input.expectedVersion },
          after: { status: "cancelled" }
        }
      });
      const view = await findResearchEvalRunView(input.projectId, row.publicId);
      if (!view) throw new ResearchEvalStoreError("not_found", "评测运行不存在");
      return { run: runDto(view) };
    } catch (error) {
      safeError(error);
    }
  }),

  retry: authedProcedure.input(transitionInput.extend({ requestKey })).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      const result = await retryResearchEvalRun({
        projectId: input.projectId,
        runPublicId: input.runPublicId,
        expectedVersion: input.expectedVersion,
        actorId: ctx.user.id,
        requestKey: input.requestKey,
        audit: {
          actor: ctx.user,
          context: ctx,
          action: "research_eval.retry",
          targetType: "research_eval_run",
          targetId: input.runPublicId,
          before: { version: input.expectedVersion },
          after: { createsNewImmutableRun: true }
        }
      });
      const view = await findResearchEvalRunView(input.projectId, result.run.publicId);
      if (!view) throw new ResearchEvalStoreError("not_found", "评测运行不存在");
      return { run: runDto(view), replayed: result.replayed };
    } catch (error) {
      safeError(error);
    }
  })
});
