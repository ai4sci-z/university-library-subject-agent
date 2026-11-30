import { and, count, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { notifications } from "../db/schema.js";
import { adminProcedure, authedProcedure, router } from "../trpc.js";
import { idInput } from "./shared.js";

export const notificationsRouter = router({
  listMine: authedProcedure.query(async ({ ctx }) => {
    // 面板只展示最近 30 条；未读总数单独统计（徽标要准，但不能靠把全部历史拉下来数）
    const [items, [unreadRow]] = await Promise.all([
      db.select().from(notifications)
        .where(eq(notifications.userId, ctx.user.id))
        .orderBy(desc(notifications.createdAt))
        .limit(30),
      db.select({ value: count() }).from(notifications)
        .where(and(eq(notifications.userId, ctx.user.id), eq(notifications.read, false)))
    ]);
    return { userId: ctx.user.id, items, unreadTotal: unreadRow?.value ?? 0 };
  }),
  listAll: adminProcedure.query(async () => ({
    items: await db.select().from(notifications).orderBy(desc(notifications.createdAt))
  })),
  create: adminProcedure.input(z.object({
    userId: z.number().int().positive().optional(),
    title: z.string().min(1),
    content: z.string().min(1),
    notificationType: z.string().default("system")
  })).mutation(async ({ input }) => {
    const [result] = await db.insert(notifications).values(input);
    return { ok: true, id: Number(result.insertId) };
  }),
  markAllRead: authedProcedure.mutation(async ({ ctx }) => {
    await db
      .update(notifications)
      .set({ read: true })
      .where(and(eq(notifications.userId, ctx.user.id), eq(notifications.read, false)));
    return { ok: true, userId: ctx.user.id };
  }),
  markRead: authedProcedure.input(idInput).mutation(async ({ input, ctx }) => {
    await db
      .update(notifications)
      .set({ read: true })
      .where(and(eq(notifications.id, input.id), eq(notifications.userId, ctx.user.id)));
    return { ok: true, userId: ctx.user.id, id: input.id };
  })
});
