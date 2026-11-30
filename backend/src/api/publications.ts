import { TRPCError } from "@trpc/server";
import { count, desc, eq, getTableColumns } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, localUsers, resources, userPublications } from "../db/schema.js";
import { notifyUser } from "../db/notify.js";
import { buildAuditRecord } from "../lib/audit.js";
import { adminProcedure, authedProcedure, router } from "../trpc.js";
import { idInput, listInput } from "./shared.js";

const publicationInput = z.object({
  title: z.string().trim().min(1).max(255),
  publicationType: z.literal("论文"),
  subject: z.string().trim().min(1).max(40),
  authors: z.string().trim().min(1).max(500),
  journal: z.string().trim().min(1).max(255),
  publicationYear: z.number().int().min(1900).max(2200).optional(),
  doi: z.string().trim().max(160).regex(/^10\.\d{4,9}\/\S+$/i, "DOI 格式不正确"),
  url: z.string().url().max(500).refine((value) => new URL(value).protocol === "https:", "官方落地页必须使用 HTTPS"),
  description: z.string().trim().min(20).max(5_000)
});
const publicationStatus = z.enum(["pending", "approved", "rejected"]);
const publicationReviewInput = idInput.extend({
  expectedStatus: publicationStatus,
  adminNotes: z.string().trim().max(2_000).optional()
}).strict();
const publicationRejectionInput = publicationReviewInput.extend({
  adminNotes: z.string().trim().min(1).max(2_000)
}).strict();

export const publicationsRouter = router({
  list: adminProcedure.input(listInput.pick({ page: true, pageSize: true })).query(async ({ input }) => {
    const [items, totals] = await Promise.all([
      db.select({
        ...getTableColumns(userPublications),
        submitterName: localUsers.displayName,
        submitterUsername: localUsers.username
      }).from(userPublications)
        .leftJoin(localUsers, eq(localUsers.userId, userPublications.userId))
        .orderBy(desc(userPublications.submittedAt))
        .limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(userPublications)
    ]);
    return { items, page: input.page, pageSize: input.pageSize, total: totals[0]?.value ?? 0 };
  }),
  listMine: authedProcedure.query(async ({ ctx }) => ({
    items: await db.select().from(userPublications).where(eq(userPublications.userId, ctx.user.id)).orderBy(desc(userPublications.submittedAt))
  })),
  submit: authedProcedure.input(publicationInput).mutation(async ({ input, ctx }) => {
    const [result] = await db.insert(userPublications).values({ ...input, userId: ctx.user.id, status: "pending" });
    return { ok: true, id: Number(result.insertId) };
  }),
  approve: adminProcedure.input(publicationReviewInput).mutation(async ({ input, ctx }) => {
    const result = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(userPublications).where(eq(userPublications.id, input.id)).for("update").limit(1);
      if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "学术成果不存在" });
      const verifiedAt = new Date();
      const publicValues = {
        title: current.title,
        resourceType: "paper" as const,
        subject: current.subject ?? "交叉学科",
        author: current.authors,
        description: current.description,
        url: current.url,
        tags: ["用户提交", "学术成果"],
        sourceName: current.journal,
        doi: current.doi,
        publicationYear: current.publicationYear,
        status: "published" as const,
        rightsStatus: current.url || current.doi ? "official_link_only" as const : "unknown" as const,
        verifiedAt
      };
      let resourceId = current.publishedResourceId ? Number(current.publishedResourceId) : null;
      let created = false;
      if (resourceId) {
        const [existing] = await tx.select({ id: resources.id, status: resources.status }).from(resources).where(eq(resources.id, resourceId)).for("update").limit(1);
        if (!existing) throw new TRPCError({ code: "CONFLICT", message: "公开资源落点已丢失，请联系管理员核查" });
        if (current.status === "approved" && existing.status === "published") {
          return { resourceId, created: false, changed: false, userId: current.userId };
        }
        if (current.status !== input.expectedStatus) {
          throw new TRPCError({ code: "CONFLICT", message: "学术成果状态已变化，请刷新后重试" });
        }
        await tx.update(resources).set(publicValues).where(eq(resources.id, resourceId));
      } else {
        if (current.status !== input.expectedStatus) {
          throw new TRPCError({ code: "CONFLICT", message: "学术成果状态已变化，请刷新后重试" });
        }
        const [insertResult] = await tx.insert(resources).values(publicValues);
        resourceId = Number(insertResult.insertId);
        created = true;
      }
      await tx.update(userPublications).set({
        status: "approved",
        publishedResourceId: resourceId,
        // 驳回后重新通过时，旧驳回原因不再适用于当前状态；只有本次审批明确提供的说明才保留。
        adminNotes: input.adminNotes || null
      }).where(eq(userPublications.id, current.id));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: "publication.approve", targetType: "user_publication", targetId: current.id,
        before: { status: current.status, publishedResourceId: current.publishedResourceId },
        after: { status: "approved", publishedResourceId: resourceId, publicStatus: "published", hasAdminNotes: Boolean(input.adminNotes) }
      }));
      return { resourceId, created, changed: true, userId: current.userId };
    });
    if (result.changed) {
      await notifyUser(result.userId, "学术成果已通过审核", "你的学术成果已进入公开学科资源，可在个人中心查看审核状态。", "publication");
    }
    return { ok: true, id: input.id, resourceId: result.resourceId, created: result.created };
  }),
  reject: adminProcedure.input(publicationRejectionInput).mutation(async ({ input, ctx }) => {
    const result = await db.transaction(async (tx) => {
      const [row] = await tx.select().from(userPublications).where(eq(userPublications.id, input.id)).for("update").limit(1);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "学术成果不存在" });
      if (row.status === "rejected") return { row, changed: false };
      if (row.status !== input.expectedStatus) {
        throw new TRPCError({ code: "CONFLICT", message: "学术成果状态已变化，请刷新后重试" });
      }
      if (row.publishedResourceId) {
        const [resource] = await tx.select({ status: resources.status }).from(resources)
          .where(eq(resources.id, row.publishedResourceId)).for("update").limit(1);
        if (!resource) throw new TRPCError({ code: "CONFLICT", message: "公开资源落点已丢失，请联系管理员核查" });
        await tx.update(resources).set({ status: "archived" }).where(eq(resources.id, row.publishedResourceId));
      }
      await tx.update(userPublications).set({ status: "rejected", adminNotes: input.adminNotes }).where(eq(userPublications.id, row.id));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: "publication.reject", targetType: "user_publication", targetId: row.id,
        before: { status: row.status, publishedResourceId: row.publishedResourceId },
        after: { status: "rejected", publicStatus: row.publishedResourceId ? "archived" : null, hasAdminNotes: true }
      }));
      return { row, changed: true };
    });
    if (result.changed) {
      await notifyUser(result.row.userId, "学术成果未通过审核", `你的学术成果暂未通过审核：${input.adminNotes}`, "publication");
    }
    return { ok: true, id: input.id, resourceId: result.row.publishedResourceId ? Number(result.row.publishedResourceId) : null };
  })
});
