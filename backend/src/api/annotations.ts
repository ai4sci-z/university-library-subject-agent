import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { resources, userResourceAnnotations } from "../db/schema.js";
import { authedProcedure, router } from "../trpc.js";

const annotationContent = z.string().trim().min(1, "标注内容不能为空").max(4_000, "标注内容不能超过 4000 字");
const resourceInput = z.object({ resourceId: z.number().int().positive() }).strict();
const listInput = z.object({ page: z.number().int().positive().default(1), pageSize: z.number().int().min(1).max(50).default(20) }).strict();

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

export const annotationsRouter = router({
  listMine: authedProcedure.input(resourceInput).query(async ({ input, ctx }) => ({
    items: await db.select({
      id: userResourceAnnotations.id,
      resourceId: userResourceAnnotations.resourceId,
      content: userResourceAnnotations.content,
      createdAt: userResourceAnnotations.createdAt,
      updatedAt: userResourceAnnotations.updatedAt
    }).from(userResourceAnnotations)
      .where(and(eq(userResourceAnnotations.userId, ctx.user.id), eq(userResourceAnnotations.resourceId, input.resourceId)))
      .orderBy(desc(userResourceAnnotations.updatedAt))
  })),
  listAllMine: authedProcedure.input(listInput).query(async ({ input, ctx }) => {
    const where = eq(userResourceAnnotations.userId, ctx.user.id);
    return db.transaction(async (tx) => {
      const items = await tx.select({
        id: userResourceAnnotations.id,
        resourceId: userResourceAnnotations.resourceId,
        resourceTitle: resources.title,
        subject: resources.subject,
        availability: sql<"available" | "unavailable">`case when ${resources.id} is not null then 'available' else 'unavailable' end`,
        content: userResourceAnnotations.content,
        createdAt: userResourceAnnotations.createdAt,
        updatedAt: userResourceAnnotations.updatedAt
      }).from(userResourceAnnotations).leftJoin(resources, and(
        eq(resources.id, userResourceAnnotations.resourceId), eq(resources.status, "published")
      ))
        .where(where).orderBy(desc(userResourceAnnotations.updatedAt), desc(userResourceAnnotations.id))
        .limit(input.pageSize).offset((input.page - 1) * input.pageSize);
      const totals = await tx.select({ value: count() }).from(userResourceAnnotations).where(where);
      return { items, page: input.page, pageSize: input.pageSize, total: totals[0]?.value ?? 0 };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }),
  create: authedProcedure.input(resourceInput.extend({ content: annotationContent }).strict()).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      // Keep publication stable until the new personal annotation commits.
      const [resource] = await tx.select({ id: resources.id }).from(resources)
        .where(and(eq(resources.id, input.resourceId), eq(resources.status, "published"))).limit(1).for("update");
      if (!resource) throw new TRPCError({ code: "NOT_FOUND", message: "资源不存在或尚未公开" });
      const [result] = await tx.insert(userResourceAnnotations).values({
        userId: ctx.user.id,
        resourceId: input.resourceId,
        content: input.content
      });
      return { ok: true, id: Number(result.insertId) };
    });
  }),
  update: authedProcedure.input(z.object({ id: z.number().int().positive(), content: annotationContent }).strict()).mutation(async ({ input, ctx }) => {
    const [current] = await db.select({ id: userResourceAnnotations.id }).from(userResourceAnnotations)
      .where(and(eq(userResourceAnnotations.id, input.id), eq(userResourceAnnotations.userId, ctx.user.id))).limit(1);
    if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "标注不存在" });
    const updated = await db.update(userResourceAnnotations).set({ content: input.content }).where(and(
      eq(userResourceAnnotations.id, input.id), eq(userResourceAnnotations.userId, ctx.user.id)
    ));
    if (affectedRows(updated) === 0) throw new TRPCError({ code: "NOT_FOUND", message: "标注不存在" });
    return { ok: true, id: input.id };
  }),
  remove: authedProcedure.input(z.object({ id: z.number().int().positive() }).strict()).mutation(async ({ input, ctx }) => {
    const deleted = await db.delete(userResourceAnnotations).where(and(
      eq(userResourceAnnotations.id, input.id), eq(userResourceAnnotations.userId, ctx.user.id)
    ));
    if (affectedRows(deleted) === 0) throw new TRPCError({ code: "NOT_FOUND", message: "标注不存在" });
    return { ok: true, id: input.id };
  })
});
