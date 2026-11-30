import { TRPCError } from "@trpc/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { resourceFavorites, resources } from "../db/schema.js";
import { authedProcedure, router } from "../trpc.js";
import { idInput } from "./shared.js";

export const favoritesRouter = router({
  listMine: authedProcedure.query(async ({ ctx }) => ({
    items: await db
      .select({
        id: resourceFavorites.id,
        resourceId: resourceFavorites.resourceId,
        title: resources.title,
        subject: resources.subject,
        resourceType: resources.resourceType,
        author: resources.author,
        createdAt: resourceFavorites.createdAt
      })
      .from(resourceFavorites)
      .innerJoin(resources, eq(resources.id, resourceFavorites.resourceId))
      .where(and(eq(resourceFavorites.userId, ctx.user.id), eq(resources.status, "published")))
      .orderBy(desc(resourceFavorites.createdAt))
  })),
  add: authedProcedure.input(idInput).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      // Serialize additions with unpublishing and duplicate additions to this resource.
      const [resource] = await tx.select({ id: resources.id }).from(resources)
        .where(and(eq(resources.id, input.id), eq(resources.status, "published"))).limit(1).for("update");
      if (!resource) throw new TRPCError({ code: "NOT_FOUND", message: "资源不存在" });

      // The resource lock already serializes same-resource adds; avoid locking empty favorite index gaps.
      const [existing] = await tx
        .select({ id: resourceFavorites.id })
        .from(resourceFavorites)
        .where(and(eq(resourceFavorites.userId, ctx.user.id), eq(resourceFavorites.resourceId, input.id)))
        .limit(1);
      if (existing) return { ok: true, id: existing.id, alreadyExisted: true };

      const [result] = await tx.insert(resourceFavorites).values({
        userId: ctx.user.id,
        resourceId: input.id
      });
      return { ok: true, id: Number(result.insertId), alreadyExisted: false };
    });
  }),
  remove: authedProcedure.input(idInput).mutation(async ({ input, ctx }) => {
    await db
      .delete(resourceFavorites)
      .where(and(eq(resourceFavorites.userId, ctx.user.id), eq(resourceFavorites.resourceId, input.id)));
    return { ok: true, id: input.id };
  })
});
