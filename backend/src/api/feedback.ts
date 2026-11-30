import { count, desc, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, feedbacks } from "../db/schema.js";
import { notifyUser } from "../db/notify.js";
import { buildAuditRecord } from "../lib/audit.js";
import { handledAtByTarget } from "../lib/submission-result.js";
import { adminProcedure, authedProcedure, router } from "../trpc.js";
import { idInput, listInput } from "./shared.js";

export const feedbackRouter = router({
  list: adminProcedure.input(listInput.pick({ page: true, pageSize: true })).query(async ({ input }) => {
    const [items, totals] = await Promise.all([
      db.select().from(feedbacks).orderBy(desc(feedbacks.createdAt)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(feedbacks)
    ]);
    return { items, page: input.page, pageSize: input.pageSize, total: totals[0]?.value ?? 0 };
  }),
  listMine: authedProcedure.query(async ({ ctx }) => {
    const items = await db.select().from(feedbacks).where(eq(feedbacks.userId, ctx.user.id)).orderBy(desc(feedbacks.createdAt));
    const handled = await handledAtByTarget("feedback", items.map((item) => Number(item.id)), ["feedback.reply"]);
    return { items: items.map((item) => ({ ...item, handledAt: handled.get(String(item.id)) ?? null })) };
  }),
  submit: authedProcedure.input(z.object({
    feedbackType: z.enum(["suggestion", "bug", "complaint", "praise"]).default("suggestion"),
    title: z.string().optional(),
    content: z.string().min(1)
  })).mutation(async ({ input, ctx }) => {
    const [result] = await db.insert(feedbacks).values({ ...input, userId: ctx.user.id });
    return { ok: true, id: Number(result.insertId) };
  }),
  reply: adminProcedure.input(idInput.extend({ adminReply: z.string().trim().min(1) })).mutation(async ({ input, ctx }) => {
    const row = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(feedbacks).where(eq(feedbacks.id, input.id)).for("update").limit(1);
      if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "反馈记录不存在" });
      if (current.status === "resolved" || current.status === "closed") {
        throw new TRPCError({ code: "CONFLICT", message: "该反馈已处理，不能重复回复" });
      }
      await tx.update(feedbacks).set({ adminReply: input.adminReply, status: "resolved" }).where(eq(feedbacks.id, input.id));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: "feedback.reply", targetType: "feedback", targetId: current.id,
        before: { status: current.status }, after: { status: "resolved", hasAdminReply: true }
      }));
      return current;
    });
    await notifyUser(row.userId, "反馈已回复", "管理员已回复你的反馈，可在个人中心的反馈记录中查看。", "feedback");
    return { ok: true, id: input.id };
  })
});
