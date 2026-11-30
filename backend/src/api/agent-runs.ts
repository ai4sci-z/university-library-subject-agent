import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { authedProcedure, router } from "../trpc.js";
import { planToolsByRule } from "../lib/agent-tools.js";
import { kickAgentRun } from "../lib/agent-loop.js";
import { buildAuditRecord } from "../lib/audit.js";
import { createOrReuseGeneration, cancelGeneration, listOwnedGenerations } from "../lib/research-replan-generation-store.js";
import { kickReplanGeneration } from "../lib/research-replan-generation-worker.js";
import {
  listOwnedResearchModelCalls, reconcileOwnedResearchModelCall,
  researchModelCallsInput, researchModelReconciliationInput
} from "../lib/research-node-reconciliation-store.js";
import {
  decideOwnedResearchAgentReplan,
  listOwnedResearchAgentReplans,
  proposeOwnedResearchAgentReplan
} from "../lib/research-agent-replan-store.js";
import {
  agentEventsAfter,
  cancelOwnedAgentRun,
  decideOwnedAgentNode,
  findOwnedAgentRun,
  findOwnedWritableAgentRun,
  listOwnedAgentRuns,
  pauseOwnedResearchAgentRun,
  resumeOwnedResearchAgentRun,
  retryOwnedResearchAgentNode,
  startAgentRun,
  toAgentRunControlView,
  toAgentRunView
} from "../lib/agent-run-store.js";

const runIdSchema = z.string().uuid();
const terminalStatuses = new Set(["completed", "partial", "failed", "cancelled"]);
const controlBaseSchema = z.object({
  id: runIdSchema,
  expectedRunVersion: z.number().int().min(0),
  requestKey: z.string().uuid()
});

function reasonAudit(reason?: string) {
  const normalized = reason?.trim() ?? "";
  return {
    reasonProvided: Boolean(normalized),
    reasonHash: normalized ? createHash("sha256").update(normalized).digest("hex") : null
  };
}

async function ownedRunOrThrow(id: string, userId: number) {
  const row = await findOwnedAgentRun(id, userId);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
  return row;
}

export const agentRunsRouter = router({
  generateReplan: authedProcedure.input(controlBaseSchema.extend({
    nodeId: runIdSchema,
    expectedNodeVersion: z.number().int().positive().max(2_147_483_647),
    expectedPlanVersionId: runIdSchema,
    expectedPlanContentHash: z.string().regex(/^[a-f0-9]{64}$/),
    expectedDraftOutputHash: z.string().regex(/^[a-f0-9]{64}$/),
    feedback: z.string().min(1).max(200)
  }).strict()).mutation(async ({ input, ctx }) => {
    const result = await createOrReuseGeneration(input, ctx.user.id, buildAuditRecord({
      actor: ctx.user, context: ctx, action: "research_agent.replan_generation_create",
      targetType: "agent_run", targetId: input.id,
      before: { runVersion: input.expectedRunVersion, nodeVersion: input.expectedNodeVersion },
      after: { feedbackProvided: true, feedbackHash: createHash("sha256").update(input.feedback).digest("hex") }
    }));
    void kickReplanGeneration();
    return result;
  }),
  replanGenerations: authedProcedure.input(z.object({
    id: runIdSchema, afterId: z.number().int().min(0).max(2_147_483_647).optional(),
    limit: z.number().int().min(1).max(20).optional()
  }).strict()).query(({ input, ctx }) => listOwnedGenerations(input, ctx.user.id)),
  cancelReplanGeneration: authedProcedure.input(controlBaseSchema.extend({
    generationId: runIdSchema,
    expectedGenerationVersion: z.number().int().positive().max(2_147_483_647)
  }).strict()).mutation(({ input, ctx }) => cancelGeneration(input, ctx.user.id, buildAuditRecord({
    actor: ctx.user, context: ctx, action: "research_agent.replan_generation_cancel",
    targetType: "research_replan_generation", targetId: input.generationId,
    before: { runVersion: input.expectedRunVersion, generationVersion: input.expectedGenerationVersion },
    after: { cancelled: true }
  }))),
  modelCalls: authedProcedure.input(researchModelCallsInput).query(({ input, ctx }) =>
    listOwnedResearchModelCalls(input, ctx.user.id)),
  reconcileModelCall: authedProcedure.input(researchModelReconciliationInput).mutation(async ({ input, ctx }) => {
    const result = await reconcileOwnedResearchModelCall(input, ctx.user, ctx);
    return { run: toAgentRunControlView(result.row), idempotent: result.idempotent };
  }),
  start: authedProcedure.input(z.object({
    requestKey: z.string().uuid(),
    sessionId: z.string().min(1).max(120).refine((value) => !value.startsWith("expert-"), { message: "非法的会话标识" }),
    goal: z.string().trim().min(1).max(4_000),
    subject: z.string().trim().min(1).max(60).optional()
  }).strict()).mutation(async ({ input, ctx }) => {
    const started = await startAgentRun({
      userId: ctx.user.id,
      requestKey: input.requestKey,
      sessionId: input.sessionId,
      goal: input.goal,
      subject: input.subject,
      plannedTools: planToolsByRule(input.goal)
    });
    void kickAgentRun(started.row.id);
    return { run: await toAgentRunView(started.row), created: started.created };
  }),

  status: authedProcedure.input(z.object({ id: runIdSchema })).query(async ({ input, ctx }) => ({
    run: await toAgentRunView(await ownedRunOrThrow(input.id, ctx.user.id))
  })),

  events: authedProcedure.input(z.object({
    id: runIdSchema,
    afterId: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(200).default(100)
  })).query(async ({ input, ctx }) => {
    const run = await ownedRunOrThrow(input.id, ctx.user.id);
    const items = await agentEventsAfter(run.id, input.afterId, input.limit);
    return {
      items,
      cursor: items.at(-1)?.id ?? input.afterId,
      terminal: terminalStatuses.has(run.status)
    };
  }),

  cancel: authedProcedure.input(z.object({ id: runIdSchema })).mutation(async ({ input, ctx }) => {
    const readable = await ownedRunOrThrow(input.id, ctx.user.id);
    const writable = await findOwnedWritableAgentRun(input.id, ctx.user.id);
    if (!writable && readable) {
      throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权取消该科研 Agent 任务" });
    }
    const cancelled = await cancelOwnedAgentRun(input.id, ctx.user.id);
    if (!cancelled.row) throw new TRPCError({ code: "NOT_FOUND", message: "Agent 任务不存在" });
    return { run: await toAgentRunView(cancelled.row), cancelled: cancelled.cancelled };
  }),

  pause: authedProcedure.input(controlBaseSchema.extend({
    reason: z.string().trim().max(500).optional()
  }).strict()).mutation(async ({ input, ctx }) => {
    const readable = await ownedRunOrThrow(input.id, ctx.user.id);
    const writable = await findOwnedWritableAgentRun(input.id, ctx.user.id);
    if (!writable && readable) throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权暂停该科研 Agent 任务" });
    const result = await pauseOwnedResearchAgentRun({
      runPublicId: input.id, userId: ctx.user.id, requestKey: input.requestKey,
      expectedRunVersion: input.expectedRunVersion, reason: input.reason,
      auditRecord: buildAuditRecord({
        actor: ctx.user, context: ctx, action: "research_agent.run_pause",
        targetType: "agent_run", targetId: input.id,
        before: { runVersion: input.expectedRunVersion }, after: reasonAudit(input.reason)
      })
    });
    return {
      run: toAgentRunControlView(result.row),
      command: { id: result.commandId, type: "pause" as const, status: "applied" as const, idempotent: result.idempotent }
    };
  }),

  resume: authedProcedure.input(controlBaseSchema.strict()).mutation(async ({ input, ctx }) => {
    const readable = await ownedRunOrThrow(input.id, ctx.user.id);
    const writable = await findOwnedWritableAgentRun(input.id, ctx.user.id);
    if (!writable && readable) throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权恢复该科研 Agent 任务" });
    const result = await resumeOwnedResearchAgentRun({
      runPublicId: input.id, userId: ctx.user.id, requestKey: input.requestKey,
      expectedRunVersion: input.expectedRunVersion,
      auditRecord: buildAuditRecord({
        actor: ctx.user, context: ctx, action: "research_agent.run_resume",
        targetType: "agent_run", targetId: input.id,
        before: { runVersion: input.expectedRunVersion }, after: { resumed: true }
      })
    });
    if (result.row.status === "pending") void kickAgentRun(result.row.id);
    return {
      run: toAgentRunControlView(result.row),
      command: { id: result.commandId, type: "resume" as const, status: "applied" as const, idempotent: result.idempotent }
    };
  }),

  retryFromNode: authedProcedure.input(controlBaseSchema.extend({
    nodeId: runIdSchema,
    expectedNodeVersion: z.number().int().positive(),
    reason: z.string().trim().max(500).optional()
  }).strict()).mutation(async ({ input, ctx }) => {
    const readable = await ownedRunOrThrow(input.id, ctx.user.id);
    const writable = await findOwnedWritableAgentRun(input.id, ctx.user.id);
    if (!writable && readable) throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权重试该科研 Agent 节点" });
    const result = await retryOwnedResearchAgentNode({
      runPublicId: input.id, nodePublicId: input.nodeId, userId: ctx.user.id,
      requestKey: input.requestKey, expectedRunVersion: input.expectedRunVersion,
      expectedNodeVersion: input.expectedNodeVersion, reason: input.reason,
      auditRecord: buildAuditRecord({
        actor: ctx.user, context: ctx, action: "research_agent.node_retry",
        targetType: "research_plan_node_run", targetId: input.nodeId,
        before: { runVersion: input.expectedRunVersion, nodeVersion: input.expectedNodeVersion },
        after: reasonAudit(input.reason)
      })
    });
    void kickAgentRun(result.row.id);
    return {
      run: toAgentRunControlView(result.row),
      command: { id: result.commandId, type: "retry_node" as const, status: "applied" as const, idempotent: result.idempotent }
    };
  }),

  proposeReplan: authedProcedure.input(z.union([
    controlBaseSchema.extend({
      scope: z.literal("node").optional(), nodeId: runIdSchema,
      expectedNodeVersion: z.number().int().positive(), constraint: z.string().trim().min(1).max(500)
    }).strict(),
    controlBaseSchema.extend({
      scope: z.literal("plan"), expectedPlanVersionId: runIdSchema,
      expectedPlanContentHash: z.string().regex(/^[a-f0-9]{64}$/), constraint: z.string().trim().min(1).max(500)
    }).strict(),
    controlBaseSchema.extend({
      scope: z.literal("plan"), operation: z.literal("replace"), expectedPlanVersionId: runIdSchema,
      expectedPlanContentHash: z.string().regex(/^[a-f0-9]{64}$/), targetReplanId: runIdSchema,
      expectedTargetConstraintHash: z.string().regex(/^[a-f0-9]{64}$/), constraint: z.string().trim().min(1).max(500)
    }).strict()
  ])).mutation(async ({ input, ctx }) => {
    await ownedRunOrThrow(input.id, ctx.user.id);
    const constraintHash = createHash("sha256").update(input.constraint.normalize("NFKC").trim().replace(/\s+/gu, " ")).digest("hex");
    const result = await proposeOwnedResearchAgentReplan({
      runPublicId: input.id, userId: ctx.user.id, expectedRunVersion: input.expectedRunVersion,
      ...("operation" in input ? {
        scope: "plan" as const, operation: "replace" as const, expectedPlanVersionId: input.expectedPlanVersionId,
        expectedPlanContentHash: input.expectedPlanContentHash, targetReplanId: input.targetReplanId,
        expectedTargetConstraintHash: input.expectedTargetConstraintHash
      } : input.scope === "plan" ? {
        scope: "plan" as const, expectedPlanVersionId: input.expectedPlanVersionId,
        expectedPlanContentHash: input.expectedPlanContentHash
      } : { scope: "node" as const, nodePublicId: input.nodeId, expectedNodeVersion: input.expectedNodeVersion }),
      requestKey: input.requestKey, constraint: input.constraint,
      auditRecord: buildAuditRecord({
        actor: ctx.user, context: ctx, action: "research_agent.replan_propose",
        targetType: "agent_run", targetId: input.id,
        before: { runVersion: input.expectedRunVersion,
          ...(input.scope === "plan" ? { planVersionId: input.expectedPlanVersionId, planContentHash: input.expectedPlanContentHash }
            : { nodeVersion: input.expectedNodeVersion }) },
        after: { scope: input.scope ?? "node", constraintHash, constraintProvided: true,
          ...("operation" in input ? { operation: "replace", targetReplanId: input.targetReplanId,
            targetConstraintHash: input.expectedTargetConstraintHash } : {}) }
      })
    });
    return result;
  }),

  replans: authedProcedure.input(z.object({ id: runIdSchema }).strict()).query(async ({ input, ctx }) => ({
    items: await listOwnedResearchAgentReplans({ runPublicId: input.id, userId: ctx.user.id })
  })),

  decideReplan: authedProcedure.input(controlBaseSchema.extend({
    replanId: runIdSchema,
    decision: z.enum(["approve", "reject"]),
    expectedReplanVersion: z.number().int().positive(),
    previewHash: z.string().regex(/^[a-f0-9]{64}$/),
    reason: z.string().trim().max(500).optional()
  }).strict().superRefine((value, refinement) => {
    if (value.decision === "reject" && !value.reason?.trim()) {
      refinement.addIssue({ code: "custom", path: ["reason"], message: "拒绝约束修订时必须填写理由" });
    }
  })).mutation(async ({ input, ctx }) => {
    await ownedRunOrThrow(input.id, ctx.user.id);
    const result = await decideOwnedResearchAgentReplan({
      runPublicId: input.id, replanPublicId: input.replanId, userId: ctx.user.id,
      decision: input.decision, expectedRunVersion: input.expectedRunVersion,
      expectedReplanVersion: input.expectedReplanVersion, previewHash: input.previewHash,
      requestKey: input.requestKey, reason: input.reason,
      auditRecord: buildAuditRecord({
        actor: ctx.user, context: ctx, action: `research_agent.replan_${input.decision}`,
        targetType: "agent_run_replan", targetId: input.replanId,
        before: { runVersion: input.expectedRunVersion, replanVersion: input.expectedReplanVersion, previewHash: input.previewHash },
        after: { decision: input.decision, ...reasonAudit(input.reason) }
      })
    });
    return {
      replan: result.replan,
      command: { id: result.commandId, type: "replan" as const, decision: input.decision, status: "applied" as const, idempotent: result.idempotent }
    };
  }),

  decideNode: authedProcedure.input(z.object({
    id: runIdSchema,
    nodeId: runIdSchema,
    decision: z.enum(["approve", "reject"]),
    requestKey: z.string().uuid(),
    expectedRunVersion: z.number().int().positive(),
    expectedNodeVersion: z.number().int().positive(),
    approvalHash: z.string().length(64).regex(/^[a-f0-9]+$/),
    reason: z.string().trim().max(500).optional()
  }).strict().superRefine((value, ctx) => {
    if (value.decision === "reject" && !value.reason?.trim()) {
      ctx.addIssue({ code: "custom", path: ["reason"], message: "拒绝节点时必须填写理由" });
    }
  })).mutation(async ({ input, ctx }) => {
    const readable = await ownedRunOrThrow(input.id, ctx.user.id);
    const writable = await findOwnedWritableAgentRun(input.id, ctx.user.id);
    if (!writable && readable) throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权决定计划节点" });
    const result = await decideOwnedAgentNode({
      runPublicId: input.id,
      nodePublicId: input.nodeId,
      userId: ctx.user.id,
      decision: input.decision,
      requestKey: input.requestKey,
      expectedRunVersion: input.expectedRunVersion,
      expectedNodeVersion: input.expectedNodeVersion,
      approvalHash: input.approvalHash,
      reason: input.reason,
      auditRecord: buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: input.decision === "approve" ? "research_agent.node_approve" : "research_agent.node_reject",
        targetType: "research_plan_node_run",
        targetId: input.nodeId,
        before: { runVersion: input.expectedRunVersion, nodeVersion: input.expectedNodeVersion },
        after: {
          decision: input.decision,
          approvalHash: input.approvalHash,
          reasonProvided: Boolean(input.reason?.trim()),
          reasonHash: input.reason ? createHash("sha256").update(input.reason).digest("hex") : null
        }
      })
    });
    if (input.decision === "approve") void kickAgentRun(result.row.id);
    return {
      run: await toAgentRunView(result.row),
      command: { id: result.commandId, decision: input.decision, status: "applied" as const, idempotent: result.idempotent }
    };
  }),

  list: authedProcedure.input(z.object({
    sessionId: z.string().min(1).max(120).optional(),
    cursor: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(50).default(20)
  }).optional()).query(async ({ input, ctx }) => {
    const limit = input?.limit ?? 20;
    const rows = await listOwnedAgentRuns({
      userId: ctx.user.id, sessionId: input?.sessionId, cursor: input?.cursor, limit: limit + 1
    });
    const page = rows.slice(0, limit);
    return {
      items: await Promise.all(page.map(toAgentRunView)),
      nextCursor: rows.length > limit ? page.at(-1)?.id : undefined
    };
  })
});
