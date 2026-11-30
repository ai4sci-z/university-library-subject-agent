import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { browseRecords } from "../db/schema.js";
import { authedProcedure, router } from "../trpc.js";

// 个人中心「浏览记录」：前台各详情页访问时写入；同一条目重复访问只刷新时间。
export const browseRouter = router({
  record: authedProcedure
    .input(z.object({
      module: z.enum(["学科资源", "期刊导航", "学术活动", "专家学者", "前沿动态"]),
      itemId: z.string().min(1).max(60),
      title: z.string().min(1).max(200),
      subject: z.string().max(40).optional()
    }))
    .mutation(async ({ input, ctx }) => {
      await db
        .insert(browseRecords)
        .values({ userId: ctx.user.id, module: input.module, itemId: input.itemId, title: input.title, subject: input.subject })
        .onDuplicateKeyUpdate({ set: { title: input.title, subject: input.subject, createdAt: sql`CURRENT_TIMESTAMP` } });
      return { ok: true };
    }),
  listMine: authedProcedure.query(async ({ ctx }) => ({
    items: await db
      .select()
      .from(browseRecords)
      .where(eq(browseRecords.userId, ctx.user.id))
      .orderBy(desc(browseRecords.createdAt))
      .limit(30)
  }))
});
