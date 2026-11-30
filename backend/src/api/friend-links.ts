import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { friendLinks } from "../db/schema.js";
import { adminProcedure, publicProcedure, router } from "../trpc.js";
import { idInput } from "./shared.js";

const linkInput = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  description: z.string().optional(),
  sortOrder: z.number().int().optional(),
  visible: z.boolean().optional()
});

export const friendLinksRouter = router({
  list: publicProcedure.query(async () => ({
    items: await db.select().from(friendLinks).where(eq(friendLinks.visible, true)).orderBy(asc(friendLinks.sortOrder))
  })),
  // 后台需要看到全部链接（含已隐藏的）才能做两态切换，公开 list 只返回可见项不够用
  adminList: adminProcedure.query(async () => {
    const items = await db.select().from(friendLinks).orderBy(asc(friendLinks.sortOrder));
    return { items, total: items.length };
  }),
  create: adminProcedure.input(linkInput).mutation(async ({ input }) => {
    const [result] = await db.insert(friendLinks).values(input);
    return { ok: true, id: Number(result.insertId) };
  }),
  update: adminProcedure.input(idInput.extend(linkInput.partial().shape)).mutation(async ({ input }) => {
    const { id, ...changes } = input;
    await db.update(friendLinks).set(changes).where(eq(friendLinks.id, id));
    return { ok: true, id };
  }),
  // 隐藏已由 update({visible}) 承担，remove 若仍是软删会与隐藏语义重复，改为真删除
  remove: adminProcedure.input(idInput).mutation(async ({ input }) => {
    await db.delete(friendLinks).where(eq(friendLinks.id, input.id));
    return { ok: true, id: input.id };
  })
});
