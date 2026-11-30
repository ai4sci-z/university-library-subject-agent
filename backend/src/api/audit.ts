import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, gte, like, lte, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs } from "../db/schema.js";
import { adminProcedure, router } from "../trpc.js";
import { createCsv } from "../lib/csv.js";
import { writeAudit } from "../lib/audit.js";

const DEFAULT_AUDIT_RETENTION_DAYS = 180;
const MAX_AUDIT_RETENTION_DAYS = 3650;

export interface AuditRetentionPolicy {
  effectiveDays: number;
  minimumDays: number;
  source: "environment" | "default";
  storage: "audit_logs";
  cleanupEnabled: false;
  enforcement: "configuration_only";
}

export function getAuditRetentionPolicy(environment: NodeJS.ProcessEnv = process.env): AuditRetentionPolicy {
  const configured = Number(environment.AUDIT_LOG_RETENTION_DAYS);
  const valid = Number.isSafeInteger(configured)
    && configured >= DEFAULT_AUDIT_RETENTION_DAYS
    && configured <= MAX_AUDIT_RETENTION_DAYS;
  return {
    effectiveDays: valid ? configured : DEFAULT_AUDIT_RETENTION_DAYS,
    minimumDays: DEFAULT_AUDIT_RETENTION_DAYS,
    source: valid ? "environment" : "default",
    storage: "audit_logs",
    cleanupEnabled: false,
    enforcement: "configuration_only"
  };
}

const auditDate = z.union([z.date(), z.iso.datetime({ offset: true }).transform((value) => new Date(value))]);
const auditFilterFields = z.object({
  actorId: z.number().int().positive().optional(),
  actorRole: z.enum(["user", "admin", "expert", "system", "anonymous"]).optional(),
  action: z.string().trim().max(64).optional(),
  targetType: z.string().trim().max(48).optional(),
  outcome: z.enum(["success", "failure"]).optional(),
  from: auditDate.optional(),
  to: auditDate.optional()
}).strict();
const auditFilters = auditFilterFields.superRefine((value, context) => {
  if (value.from && value.to && value.from > value.to) {
    context.addIssue({ code: "custom", path: ["to"], message: "结束日期不能早于开始日期" });
  }
});

export const auditRouter = router({
  list: adminProcedure.input(auditFilterFields.extend({
    page: z.number().int().positive().default(1),
    pageSize: z.number().int().min(1).max(100).default(30),
  }).superRefine((value, context) => {
    if (value.from && value.to && value.from > value.to) context.addIssue({ code: "custom", path: ["to"], message: "结束日期不能早于开始日期" });
  })).query(async ({ input }) => {
    const conditions: SQL[] = [];
    if (input.actorId) conditions.push(eq(auditLogs.actorId, input.actorId));
    if (input.actorRole) conditions.push(eq(auditLogs.actorRole, input.actorRole));
    if (input.action) conditions.push(like(auditLogs.action, `%${input.action}%`));
    if (input.targetType) conditions.push(eq(auditLogs.targetType, input.targetType));
    if (input.outcome) conditions.push(eq(auditLogs.outcome, input.outcome));
    if (input.from) conditions.push(gte(auditLogs.createdAt, input.from));
    if (input.to) conditions.push(lte(auditLogs.createdAt, input.to));
    const where = conditions.length ? and(...conditions) : undefined;
    const [items, totals] = await Promise.all([
      db.select().from(auditLogs).where(where).orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
        .limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(auditLogs).where(where)
    ]);
    return {
      items,
      total: totals[0]?.value ?? 0,
      page: input.page,
      pageSize: input.pageSize,
      retentionPolicy: getAuditRetentionPolicy()
    };
  }),
  export: adminProcedure.input(auditFilters).query(async ({ input, ctx }) => {
    const audit = { actor: ctx.user, context: ctx, action: "audit.export", targetType: "audit_export" };
    try {
      const conditions: SQL[] = [];
      if (input.actorId) conditions.push(eq(auditLogs.actorId, input.actorId));
      if (input.actorRole) conditions.push(eq(auditLogs.actorRole, input.actorRole));
      if (input.action) conditions.push(like(auditLogs.action, `%${input.action}%`));
      if (input.targetType) conditions.push(eq(auditLogs.targetType, input.targetType));
      if (input.outcome) conditions.push(eq(auditLogs.outcome, input.outcome));
      if (input.from) conditions.push(gte(auditLogs.createdAt, input.from));
      if (input.to) conditions.push(lte(auditLogs.createdAt, input.to));
      const rows = await db.select({
        createdAt: auditLogs.createdAt, actorId: auditLogs.actorId, actorRole: auditLogs.actorRole,
        action: auditLogs.action, targetType: auditLogs.targetType, targetId: auditLogs.targetId,
        outcome: auditLogs.outcome, requestId: auditLogs.requestId, reason: auditLogs.reason
      }).from(auditLogs).where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id)).limit(10001);
      if (rows.length > 10000) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "导出结果超过 10000 条上限，请缩小筛选范围。" });
      }
      const exportedAt = new Date();
      const header = ["时间", "操作者", "角色", "操作", "目标类型", "目标标识", "结果", "请求标识", "原因", "导出时间"];
      const csv = createCsv(header, rows.map((row) => [row.createdAt.toISOString(), row.actorId ?? (row.actorRole === "anonymous" ? "匿名" : "系统"), row.actorRole ?? "system", row.action, row.targetType, row.targetId, row.outcome, row.requestId, row.reason, exportedAt]));
      await writeAudit({ ...audit, after: { rowCount: rows.length, actorFiltered: Boolean(input.actorId || input.actorRole), actionFiltered: Boolean(input.action), targetFiltered: Boolean(input.targetType), dateFiltered: Boolean(input.from || input.to) } });
      return csv;
    } catch (error) {
      // Preserve the original failure even if audit storage is also unavailable.
      await writeAudit({ ...audit, outcome: "failure", reason: error instanceof TRPCError ? error.code : "INTERNAL_SERVER_ERROR" }).catch(() => undefined);
      throw error;
    }
  })
});
