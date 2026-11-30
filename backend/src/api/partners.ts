import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { partners } from "../db/schema.js";
import { adminProcedure, publicProcedure, router } from "../trpc.js";
import { idInput } from "./shared.js";

const partnerInput = z.object({
  name: z.string().min(1),
  partnerType: z.string().optional(),
  description: z.string().optional(),
  logoUrl: z.string().url().optional(),
  websiteUrl: z.string().url().optional(),
  subject: z.string().optional(),
  address: z.string().optional(),
  contact: z.string().optional(),
  sortOrder: z.number().int().optional(),
  visible: z.boolean().optional()
});

export const partnersRouter = router({
  list: publicProcedure.query(async () => ({
    items: await db.select().from(partners).where(eq(partners.visible, true)).orderBy(asc(partners.sortOrder))
  })),
  // 管理端全量列表：不过滤 visible，后台需要看到已隐藏的伙伴才能恢复展示
  adminList: adminProcedure.query(async () => {
    const items = await db.select().from(partners).orderBy(asc(partners.sortOrder));
    return { items, total: items.length };
  }),
  create: adminProcedure.input(partnerInput).mutation(async ({ input }) => {
    const [result] = await db.insert(partners).values(input);
    return { ok: true, id: Number(result.insertId) };
  }),
  update: adminProcedure.input(idInput.extend(partnerInput.partial().shape)).mutation(async ({ input }) => {
    const { id, ...changes } = input;
    await db.update(partners).set(changes).where(eq(partners.id, id));
    return { ok: true, id };
  }),
  remove: adminProcedure.input(idInput).mutation(async ({ input }) => {
    await db.update(partners).set({ visible: false }).where(eq(partners.id, input.id));
    return { ok: true, id: input.id };
  })
});
