import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { browseRecords, journalReviews, registrations, resourceFavorites, resourceReports, userPublications, userResourceAnnotations } from "../db/schema.js";
import { authedProcedure, router } from "../trpc.js";

export const statsRouter = router({
  overview: authedProcedure.query(async ({ ctx }) => {
    // One statement uses one pool slot and one read snapshot, even during a classroom-wide refresh.
    const [counts] = await db.select({
      favorites: db.$count(resourceFavorites, eq(resourceFavorites.userId, ctx.user.id)),
      annotations: db.$count(userResourceAnnotations, eq(userResourceAnnotations.userId, ctx.user.id)),
      browsed: db.$count(browseRecords, eq(browseRecords.userId, ctx.user.id)),
      publications: db.$count(userPublications, eq(userPublications.userId, ctx.user.id)),
      registrations: db.$count(registrations, eq(registrations.userId, ctx.user.id)),
      reports: db.$count(resourceReports, eq(resourceReports.reporterId, ctx.user.id)),
      journalReviews: db.$count(journalReviews, eq(journalReviews.userId, ctx.user.id))
    }).from(sql`dual`);
    return counts!;
  })
});
