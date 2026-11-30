import { and, count, desc, eq, like, or, type SQL } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, journalReviews, subjectDatabases } from "../db/schema.js";
import { notifyUser } from "../db/notify.js";
import { buildAuditRecord } from "../lib/audit.js";
import { handledAtByTarget } from "../lib/submission-result.js";
import { adminProcedure, authedProcedure, publicProcedure, router } from "../trpc.js";
import { idInput, listInput } from "./shared.js";

const reviewInput = z.object({
  databaseId: z.number().int().positive().optional(),
  journalName: z.string().trim().min(1).max(255),
  reviewCycle: z.string().trim().min(1).max(80),
  acceptanceExperience: z.string().trim().min(10).max(5_000),
  pitfalls: z.string().trim().min(5).max(3_000),
  rating: z.number().int().min(1).max(5).default(5)
});
const reviewStatus = z.enum(["pending", "approved", "rejected"]);
const reviewListInput = listInput.extend({
  status: reviewStatus.optional()
});

export const journalReviewsRouter = router({
  published: publicProcedure.input(z.object({ databaseId: z.number().int().positive().optional(), journalName: z.string().optional() })).query(async ({ input }) => {
    const conditions: SQL[] = [eq(journalReviews.status, "approved")];
    if (input.databaseId) conditions.push(eq(journalReviews.databaseId, input.databaseId));
    if (input.journalName) conditions.push(eq(journalReviews.journalName, input.journalName));
    return {
      items: await db.select().from(journalReviews).where(and(...conditions)).orderBy(desc(journalReviews.createdAt))
    };
  }),
  list: adminProcedure.input(reviewListInput.optional()).query(async ({ input }) => {
    const page = input?.page ?? 1;
    const pageSize = input?.pageSize ?? 20;
    const conditions: SQL[] = [];
    if (input?.status) conditions.push(eq(journalReviews.status, input.status));
    if (input?.keyword) {
      conditions.push(or(
        like(journalReviews.journalName, `%${input.keyword}%`),
        like(journalReviews.userName, `%${input.keyword}%`)
      )!);
    }
    const where = and(...conditions);
    const [items, totalRows] = await Promise.all([
      db.select().from(journalReviews).where(where).orderBy(desc(journalReviews.createdAt)).limit(pageSize).offset((page - 1) * pageSize),
      db.select({ value: count() }).from(journalReviews).where(where)
    ]);
    return { items, page, pageSize, total: totalRows[0]?.value ?? 0 };
  }),
  submit: authedProcedure.input(reviewInput).mutation(async ({ input, ctx }) => {
    const [result] = await db.transaction(async (tx) => {
      let journalName = input.journalName;
      if (input.databaseId != null) {
        const [journal] = await tx.select({ name: subjectDatabases.name }).from(subjectDatabases).where(and(
          eq(subjectDatabases.id, input.databaseId),
          eq(subjectDatabases.databaseType, "journal"),
          eq(subjectDatabases.status, "published")
        )).limit(1);
        if (!journal) throw new TRPCError({ code: "NOT_FOUND", message: "期刊不存在或当前不可公开访问" });
        if (journal.name !== input.journalName) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "期刊名称与当前期刊记录不一致，请刷新后重试" });
        }
        journalName = journal.name;
      }
      return tx.insert(journalReviews).values({
        ...input,
        journalName,
        userId: ctx.user.id,
        userName: ctx.user.name,
        status: "pending"
      });
    });
    return { ok: true, id: Number(result.insertId) };
  }),
  // 个人中心：只查自己的投稿评价，用户可据此看到审核状态与驳回原因
  listMine: authedProcedure.query(async ({ ctx }) => {
    const items = await db.select().from(journalReviews).where(eq(journalReviews.userId, ctx.user.id)).orderBy(desc(journalReviews.createdAt));
    const handled = await handledAtByTarget("journal_review", items.map((item) => Number(item.id)), ["journal_review.approve", "journal_review.reject"]);
    return { items: items.map((item) => ({ ...item, handledAt: handled.get(String(item.id)) ?? null })) };
  }),
  approve: adminProcedure.input(idInput.extend({ adminNotes: z.string().optional() })).mutation(async ({ input, ctx }) => {
    // 先取回提交者 userId，更新后无法从 update 结果拿到
    const row = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(journalReviews).where(eq(journalReviews.id, input.id)).for("update").limit(1);
      if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "投稿评价不存在" });
      if (current.status !== "pending") {
        throw new TRPCError({ code: "CONFLICT", message: "仅待审核投稿评价可以通过审核" });
      }
      await tx.update(journalReviews).set({ status: "approved", adminNotes: input.adminNotes }).where(eq(journalReviews.id, input.id));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: "journal_review.approve", targetType: "journal_review", targetId: current.id,
        before: { status: current.status }, after: { status: "approved", hasAdminNotes: Boolean(input.adminNotes) }
      }));
      return current;
    });
    await notifyUser(row?.userId, "投稿评价已通过审核", `你对「${row?.journalName ?? "期刊"}」的投稿评价已通过审核，现已对全站用户可见。`, "journal-review");
    return { ok: true, id: input.id };
  }),
  reject: adminProcedure.input(idInput.extend({ adminNotes: z.string().trim().min(1) })).mutation(async ({ input, ctx }) => {
    const row = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(journalReviews).where(eq(journalReviews.id, input.id)).for("update").limit(1);
      if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "投稿评价不存在" });
      if (current.status !== "pending") {
        throw new TRPCError({ code: "CONFLICT", message: "仅待审核投稿评价可以驳回" });
      }
      await tx.update(journalReviews).set({ status: "rejected", adminNotes: input.adminNotes }).where(eq(journalReviews.id, input.id));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: "journal_review.reject", targetType: "journal_review", targetId: current.id,
        before: { status: current.status }, after: { status: "rejected", hasAdminNotes: true }
      }));
      return current;
    });
    // 驳回时把管理员意见带给提交者，方便修改后重新提交
    await notifyUser(row?.userId, "投稿评价未通过审核", input.adminNotes ? `你对「${row?.journalName ?? "期刊"}」的投稿评价未通过审核：${input.adminNotes}` : `你对「${row?.journalName ?? "期刊"}」的投稿评价未通过审核，可修改后重新提交。`, "journal-review");
    return { ok: true, id: input.id };
  })
});
