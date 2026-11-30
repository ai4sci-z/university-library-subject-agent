import { and, count, desc, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, resourceReports, resources } from "../db/schema.js";
import { notifyUser } from "../db/notify.js";
import { buildAuditRecord } from "../lib/audit.js";
import { handledAtByTarget } from "../lib/submission-result.js";
import { adminProcedure, authedProcedure, router } from "../trpc.js";
import { idInput, listInput } from "./shared.js";

export const reportsRouter = router({
  list: adminProcedure.input(listInput.pick({ page: true, pageSize: true })).query(async ({ input }) => {
    const [items, totals] = await Promise.all([
      db.select().from(resourceReports).orderBy(desc(resourceReports.createdAt)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(resourceReports)
    ]);
    return { items, page: input.page, pageSize: input.pageSize, total: totals[0]?.value ?? 0 };
  }),
  // 供个人中心查看自己提交的举报及管理员回复，不暴露他人举报
  listMine: authedProcedure.query(async ({ ctx }) => {
    const items = await db.select().from(resourceReports).where(eq(resourceReports.reporterId, ctx.user.id)).orderBy(desc(resourceReports.createdAt));
    const handled = await handledAtByTarget("resource_report", items.map((item) => Number(item.id)), ["resource_report.resolve"]);
    return { items: items.map((item) => ({ ...item, handledAt: handled.get(String(item.id)) ?? null })) };
  }),
  submit: authedProcedure.input(z.object({
    resourceId: z.number().int().positive(),
    reason: z.string().trim().min(1).max(255),
    description: z.string().trim().max(4_000).optional()
  }).strict()).mutation(async ({ input, ctx }) => {
    const [result] = await db.transaction(async (tx) => {
      // 举报只能挂在当前公开目录中的资源上；否则会产生无法核验的孤儿工单，
      // 也会让攻击者用不存在的 ID 污染管理端队列。
      const [resource] = await tx.select({ id: resources.id }).from(resources).where(and(
        eq(resources.id, input.resourceId),
        eq(resources.status, "published")
      )).limit(1);
      if (!resource) throw new TRPCError({ code: "NOT_FOUND", message: "资源不存在或当前不可公开访问" });
      return tx.insert(resourceReports).values({ ...input, reporterId: ctx.user.id });
    });
    return { ok: true, id: Number(result.insertId) };
  }),
  resolve: adminProcedure.input(idInput.extend({ adminReply: z.string().trim().min(1) })).mutation(async ({ input, ctx }) => {
    // 先查出举报人，处理完成后站内通知，让举报人知道结果而不用反复回来查
    const row = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(resourceReports).where(eq(resourceReports.id, input.id)).for("update").limit(1);
      if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "资源举报不存在" });
      if (current.status === "resolved" || current.status === "closed") {
        throw new TRPCError({ code: "CONFLICT", message: "该举报已处理，不能重复处理" });
      }
      await tx.update(resourceReports).set({ status: "resolved", adminReply: input.adminReply }).where(eq(resourceReports.id, input.id));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: "resource_report.resolve", targetType: "resource_report", targetId: current.id,
        before: { status: current.status }, after: { status: "resolved", hasAdminReply: true }
      }));
      return current;
    });
    await notifyUser(row.reporterId, "举报已处理", "管理员已处理你提交的资源举报，可在个人中心的举报记录中查看结果。", "report");
    return { ok: true, id: input.id };
  })
});
