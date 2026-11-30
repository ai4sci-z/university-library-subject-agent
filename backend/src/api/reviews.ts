import { and, count, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { db } from "../db/client.js";
import { notifyUser } from "../db/notify.js";
import { auditLogs, reviewLikes, userReviews } from "../db/schema.js";
import { buildAuditRecord } from "../lib/audit.js";
import { adminProcedure, authedProcedure, publicProcedure, router } from "../trpc.js";
import { idInput, listInput } from "./shared.js";

const publicReviewFields = {
  id: userReviews.id,
  userName: userReviews.userName,
  rating: userReviews.rating,
  content: userReviews.content,
  likes: userReviews.likes,
  createdAt: userReviews.createdAt
};

function notFound() {
  return new TRPCError({ code: "NOT_FOUND", message: "评价不存在" });
}

function stateConflict(message: string) {
  return new TRPCError({ code: "CONFLICT", message });
}

function internalWriteFailure(message: string) {
  return new TRPCError({ code: "INTERNAL_SERVER_ERROR", message });
}

function rethrowReviewWriteError(error: unknown, publicMessage: string): never {
  if (error instanceof TRPCError) throw error;
  // createCaller 测试、开发环境和非 HTTP 调用也不能看到驱动消息、表名或 SQL；
  // 生产 errorFormatter 是第二道防线，不应成为评价写接口唯一的脱敏边界。
  throw internalWriteFailure(publicMessage);
}

export const reviewsRouter = router({
  featured: publicProcedure.query(async () => ({
    // 精选只是发布态之上的展示标记；撤回或待审核记录即便脏数据里仍有标记，也不能公开。
    items: await db.select(publicReviewFields).from(userReviews).where(and(
      eq(userReviews.status, "published"),
      eq(userReviews.isFeatured, true)
    )).orderBy(desc(userReviews.likes), desc(userReviews.createdAt), desc(userReviews.id))
  })),
  list: adminProcedure.input(listInput.pick({ page: true, pageSize: true })).query(async ({ input }) => {
    const [items, totals] = await Promise.all([
      db.select().from(userReviews).orderBy(desc(userReviews.createdAt), desc(userReviews.id)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(userReviews)
    ]);
    return { items, page: input.page, pageSize: input.pageSize, total: totals[0]?.value ?? 0 };
  }),
  submit: authedProcedure.input(z.object({
    rating: z.number().int().min(1).max(5),
    content: z.string().trim().min(1).max(300)
  }).strict()).mutation(async ({ input, ctx }) => {
    const [result] = await db.insert(userReviews).values({
      userId: ctx.user.id,
      userName: ctx.user.name,
      rating: input.rating,
      content: input.content,
      status: "pending",
      isFeatured: false
    });
    return { ok: true, id: Number(result.insertId) };
  }),
  approve: adminProcedure.input(idInput).mutation(async ({ input, ctx }) => {
    let current: typeof userReviews.$inferSelect;
    try {
      current = await db.transaction(async (tx) => {
        const [before] = await tx.select().from(userReviews).where(eq(userReviews.id, input.id)).for("update").limit(1);
        if (!before) throw notFound();
        if (before.status !== "pending" || before.isFeatured) {
          throw stateConflict(before.status === "archived" ? "已撤回评价不能重新发布" : "仅待审核评价可以通过审核");
        }
        await tx.update(userReviews).set({ status: "published", isFeatured: false }).where(eq(userReviews.id, input.id));
        const [actualAfter] = await tx.select().from(userReviews).where(eq(userReviews.id, input.id)).limit(1);
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user, context: ctx, action: "review.approve", targetType: "user_review", targetId: before.id,
          before, after: actualAfter
        }));
        return before;
      });
    } catch (error) {
      rethrowReviewWriteError(error, "评价审核失败，请稍后重试");
    }
    // 通知是提交后的辅助副作用。notifyUser 自身 fail-closed；即便通知存储故障，
    // 已提交的审核和审计也必须继续向调用方返回成功，避免管理员重复审批。
    await notifyUser(current.userId, "平台评价已通过审核", "你的平台评价已通过审核；管理员设为精选后会在首页展示。", "platform-review");
    return { ok: true, id: input.id };
  }),
  feature: adminProcedure.input(idInput.extend({ featured: z.boolean() })).mutation(async ({ input, ctx }) => {
    try {
      await db.transaction(async (tx) => {
        const [before] = await tx.select().from(userReviews).where(eq(userReviews.id, input.id)).for("update").limit(1);
        if (!before) throw notFound();
        if (before.status !== "published") throw stateConflict("仅已发布评价可以调整精选状态");
        if (before.isFeatured === input.featured) throw stateConflict(input.featured ? "评价已经是精选状态" : "评价当前未被精选");
        await tx.update(userReviews).set({ isFeatured: input.featured }).where(eq(userReviews.id, input.id));
        const [actualAfter] = await tx.select().from(userReviews).where(eq(userReviews.id, input.id)).limit(1);
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user, context: ctx, action: input.featured ? "review.feature" : "review.unfeature",
          targetType: "user_review", targetId: before.id, before, after: actualAfter
        }));
      });
    } catch (error) {
      rethrowReviewWriteError(error, "评价精选状态更新失败，请稍后重试");
    }
    return { ok: true, id: input.id };
  }),
  like: authedProcedure.input(idInput).mutation(async ({ input, ctx }) => {
    try {
      await db.transaction(async (tx) => {
        const [review] = await tx.select({ id: userReviews.id, status: userReviews.status }).from(userReviews)
          .where(eq(userReviews.id, input.id)).for("update").limit(1);
        if (!review) throw notFound();
        if (review.status !== "published") throw stateConflict("仅已发布评价可以点赞");
        await tx.insert(reviewLikes).values({ reviewId: input.id, userId: ctx.user.id });
        await tx.update(userReviews).set({ likes: sql`${userReviews.likes} + 1` }).where(eq(userReviews.id, input.id));
      });
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      const cause = (error as { cause?: { code?: string } }).cause;
      const code = (error as { code?: string }).code ?? cause?.code;
      if (code === "ER_DUP_ENTRY") throw stateConflict("你已经赞过这条评价");
      rethrowReviewWriteError(error, "点赞写入失败，请稍后重试");
    }
    const [updated] = await db.select({ likes: userReviews.likes }).from(userReviews).where(eq(userReviews.id, input.id)).limit(1);
    return { ok: true, id: input.id, likes: updated?.likes ?? 0 };
  }),
  remove: adminProcedure.input(idInput).mutation(async ({ input, ctx }) => {
    let current: typeof userReviews.$inferSelect;
    try {
      current = await db.transaction(async (tx) => {
        const [before] = await tx.select().from(userReviews).where(eq(userReviews.id, input.id)).for("update").limit(1);
        if (!before) throw notFound();
        if (before.status !== "published") {
          throw stateConflict(before.status === "archived" ? "评价已经撤回" : "仅已发布评价可以撤回");
        }
        await tx.update(userReviews).set({ status: "archived", isFeatured: false }).where(eq(userReviews.id, input.id));
        const [actualAfter] = await tx.select().from(userReviews).where(eq(userReviews.id, input.id)).limit(1);
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user, context: ctx, action: "review.archive", targetType: "user_review", targetId: before.id,
          before, after: actualAfter
        }));
        return before;
      });
    } catch (error) {
      rethrowReviewWriteError(error, "评价撤回失败，请稍后重试");
    }
    await notifyUser(current.userId, "平台评价已撤回", "你的平台评价已从公开展示中撤回，既有点赞记录将保留。", "platform-review");
    return { ok: true, id: input.id };
  })
});
