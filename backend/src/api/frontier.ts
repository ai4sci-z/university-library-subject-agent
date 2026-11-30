import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, like, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, frontierNews } from "../db/schema.js";
import { adminProcedure, publicProcedure, router } from "../trpc.js";
import { buildAuditRecord } from "../lib/audit.js";
import { idInput, listInput } from "./shared.js";

const frontierType = z.enum(["conference", "report", "news", "standard", "trend"]);
const httpsUrl = z.string().trim().url().refine((value) => new URL(value).protocol === "https:", "只允许 HTTPS 官方链接");
const lines = z.array(z.string().trim().min(1).max(500)).min(1).max(30);
const frontierFields = z.object({
  title: z.string().trim().min(1).max(255),
  subject: z.string().trim().min(1).max(40),
  newsType: frontierType,
  sourceName: z.string().trim().min(1).max(160),
  sourceUrl: httpsUrl,
  author: z.string().trim().max(255).optional(),
  coverImage: httpsUrl.optional(),
  summary: z.string().trim().min(1).max(5_000),
  body: z.string().trim().min(1).max(100_000),
  highlights: lines,
  officialDocumentUrl: httpsUrl.optional(),
  documentNumber: z.string().trim().max(120).optional(),
  versionLabel: z.string().trim().max(120).optional(),
  issuingBody: z.string().trim().max(255).optional(),
  effectiveAt: z.coerce.date().optional(),
  methodology: z.string().trim().max(10_000).optional(),
  dataSources: lines.optional(),
  relatedEventTitle: z.string().trim().max(255).optional(),
  relatedEventUrl: httpsUrl.optional(),
  correctionNotice: z.string().trim().max(5_000).optional(),
  evidenceSources: lines.optional(),
  rightsNote: z.string().trim().min(1).max(500),
  status: z.enum(["draft", "pending", "published", "rejected", "archived"]).optional(),
  hot: z.boolean().optional(),
  publishedAt: z.coerce.date()
});

function validateTypeSpecific(input: z.infer<typeof frontierFields>, ctx: z.RefinementCtx) {
  const required = (value: unknown, path: string, message: string) => {
    if (value === undefined || value === null || value === "") ctx.addIssue({ code: "custom", path: [path], message });
  };
  if (input.newsType === "conference") {
    required(input.relatedEventTitle, "relatedEventTitle", "会议动态必须说明关联会议");
    required(input.relatedEventUrl, "relatedEventUrl", "会议动态必须提供会议官方入口");
  }
  if (input.newsType === "report") {
    required(input.author, "author", "研究报告必须填写作者或编写组");
    required(input.documentNumber, "documentNumber", "研究报告必须填写报告号或版本标识");
    required(input.methodology, "methodology", "研究报告必须说明方法或数据基础");
    required(input.officialDocumentUrl, "officialDocumentUrl", "研究报告必须提供官方报告入口");
  }
  if (input.newsType === "news") required(input.author, "author", "行业新闻必须填写作者或编辑");
  if (input.newsType === "standard") {
    required(input.documentNumber, "documentNumber", "行业标准必须填写标准号");
    required(input.issuingBody, "issuingBody", "行业标准必须填写发布机构");
    required(input.effectiveAt, "effectiveAt", "行业标准必须填写实施日期");
    required(input.officialDocumentUrl, "officialDocumentUrl", "行业标准必须提供官方全文或购买入口");
  }
  if (input.newsType === "trend") {
    required(input.author, "author", "前沿趋势必须填写策展作者或编辑");
    required(input.methodology, "methodology", "前沿趋势必须说明分析方法");
    if ((input.evidenceSources?.length ?? 0) < 2) ctx.addIssue({ code: "custom", path: ["evidenceSources"], message: "前沿趋势至少需要两条证据来源" });
  }
}

const frontierInput = frontierFields.superRefine(validateTypeSpecific);
const frontierUpdateInput = idInput.extend({
  ...frontierFields.partial().shape,
  author: frontierFields.shape.author.unwrap().nullable().optional(),
  coverImage: frontierFields.shape.coverImage.unwrap().nullable().optional(),
  highlights: lines.nullable().optional(),
  officialDocumentUrl: frontierFields.shape.officialDocumentUrl.unwrap().nullable().optional(),
  documentNumber: frontierFields.shape.documentNumber.unwrap().nullable().optional(),
  versionLabel: frontierFields.shape.versionLabel.unwrap().nullable().optional(),
  issuingBody: frontierFields.shape.issuingBody.unwrap().nullable().optional(),
  effectiveAt: z.coerce.date().nullable().optional(),
  methodology: frontierFields.shape.methodology.unwrap().nullable().optional(),
  dataSources: lines.nullable().optional(),
  relatedEventTitle: frontierFields.shape.relatedEventTitle.unwrap().nullable().optional(),
  relatedEventUrl: frontierFields.shape.relatedEventUrl.unwrap().nullable().optional(),
  correctionNotice: frontierFields.shape.correctionNotice.unwrap().nullable().optional(),
  evidenceSources: lines.nullable().optional(),
  rightsNote: frontierFields.shape.rightsNote.nullable().optional()
});

function irrelevantTypeFields(newsType: z.infer<typeof frontierType>) {
  const common = {
    ...(newsType === "report" || newsType === "standard" ? {} : { officialDocumentUrl: null, documentNumber: null }),
    ...(newsType === "standard" ? {} : { issuingBody: null, effectiveAt: null }),
    ...(newsType === "report" || newsType === "trend" ? {} : { methodology: null }),
    ...(newsType === "report" ? {} : { dataSources: null }),
    ...(newsType === "conference" ? {} : { relatedEventTitle: null, relatedEventUrl: null }),
    ...(newsType === "trend" ? {} : { evidenceSources: null })
  };
  return common;
}

export const frontierRouter = router({
  list: publicProcedure.input(listInput).query(async ({ input }) => {
    const conditions: SQL[] = [];
    if (input.subject && input.subject !== "全部学科") conditions.push(eq(frontierNews.subject, input.subject));
    if (input.type && input.type !== "全部") conditions.push(eq(frontierNews.newsType, frontierType.parse(input.type)));
    conditions.push(eq(frontierNews.status, "published"));
    if (input.keyword) conditions.push(like(frontierNews.title, `%${input.keyword}%`));
    const where = conditions.length ? and(...conditions) : undefined;
    const [items, totalRows] = await Promise.all([
      db.select().from(frontierNews).where(where).orderBy(desc(frontierNews.publishedAt)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(frontierNews).where(where)
    ]);
    return { items, page: input.page, pageSize: input.pageSize, total: totalRows[0]?.value ?? 0 };
  }),
  adminList: adminProcedure.input(listInput).query(async ({ input }) => {
    const conditions: SQL[] = [];
    if (input.subject && input.subject !== "全部学科") conditions.push(eq(frontierNews.subject, input.subject));
    if (input.type && input.type !== "全部") conditions.push(eq(frontierNews.newsType, frontierType.parse(input.type)));
    if (input.keyword) conditions.push(like(frontierNews.title, `%${input.keyword}%`));
    const where = conditions.length ? and(...conditions) : undefined;
    const [items, totalRows] = await Promise.all([
      db.select().from(frontierNews).where(where).orderBy(desc(frontierNews.publishedAt)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(frontierNews).where(where)
    ]);
    return { items, page: input.page, pageSize: input.pageSize, total: totalRows[0]?.value ?? 0 };
  }),
  byId: publicProcedure.input(idInput).query(async ({ input }) => {
    const [item] = await db.select().from(frontierNews).where(eq(frontierNews.id, input.id)).limit(1);
    if (!item || item.status !== "published") throw new TRPCError({ code: "NOT_FOUND", message: "前沿动态不存在" });
    return item;
  }),
  create: adminProcedure.input(frontierInput).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      const [result] = await tx.insert(frontierNews).values({ ...input, metadataVerifiedAt: new Date() });
      const id = Number(result.insertId);
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "frontier.create", targetType: "frontier", targetId: id, after: input }));
      return { ok: true, id };
    });
  }),
  update: adminProcedure.input(frontierUpdateInput).mutation(async ({ input, ctx }) => {
    const { id, ...changes } = input;
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(frontierNews).where(eq(frontierNews.id, id)).for("update").limit(1);
      if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "前沿动态不存在" });
      const merged = Object.fromEntries(Object.entries({ ...before, ...changes }).map(([key, value]) => [key, value ?? undefined]));
      const complete = frontierInput.safeParse(merged);
      const nextStatus = changes.status ?? before.status;
      const requiresComplete = before.metadataVerifiedAt !== null
        || (before.status !== "published" && nextStatus === "published")
        || (changes.newsType !== undefined && changes.newsType !== before.newsType);
      if (requiresComplete && !complete.success) frontierInput.parse(merged);

      // 0036 以前的 published 行没有详情字段。允许管理员逐次补齐这些旧记录，
      // 但只有完整通过当前发布契约后才写 metadataVerifiedAt；已核验记录、类型
      // 切换和重新发布始终执行完整校验，不能借“兼容旧数据”降级新契约。
      const updateValues = complete.success
        ? {
            ...complete.data,
            ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value === null)),
            ...irrelevantTypeFields(complete.data.newsType),
            metadataVerifiedAt: new Date()
          }
        : { ...changes, ...irrelevantTypeFields((changes.newsType ?? before.newsType) as z.infer<typeof frontierType>), metadataVerifiedAt: null };
      await tx.update(frontierNews).set(updateValues).where(eq(frontierNews.id, id));
      const actualAfter = { ...before, ...updateValues };
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "frontier.update", targetType: "frontier", targetId: id, before, after: actualAfter }));
      return { ok: true, id };
    });
  }),
  remove: adminProcedure.input(idInput).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(frontierNews).where(eq(frontierNews.id, input.id)).for("update").limit(1);
      if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "前沿动态不存在" });
      // 归档只是可见性状态变化，不能把尚未补齐的 0036 前存量行伪标为
      // “详情已核验”。保留原核验时间，后续管理员仍可在归档态逐项修复。
      await tx.update(frontierNews).set({ status: "archived" }).where(eq(frontierNews.id, input.id));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "frontier.archive", targetType: "frontier", targetId: input.id, before, after: { status: "archived" } }));
      return { ok: true, id: input.id };
    });
  })
});
