import { TRPCError } from "@trpc/server";
import { and, asc, count, eq, like, or, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, faqs } from "../db/schema.js";
import { buildAuditRecord } from "../lib/audit.js";
import { adminProcedure, publicProcedure, router } from "../trpc.js";
import { idInput, listInput } from "./shared.js";

const faqCategory = z.enum(["使用指南", "功能介绍", "数据溯源", "账户问题"]);
const httpsUrl = z.string().url().refine((value) => new URL(value).protocol === "https:", "来源入口必须使用 HTTPS");
const boundedLines = z.array(z.string().trim().min(1).max(500)).max(30);
const faqFields = z.object({
  category: faqCategory,
  question: z.string().trim().min(5).max(255),
  answer: z.string().trim().min(20).max(30_000),
  summary: z.string().trim().min(10).max(500),
  steps: boundedLines.optional(),
  sourceName: z.string().trim().min(1).max(160),
  sourceUrl: httpsUrl.optional(),
  relatedQuestions: boundedLines.optional(),
  rightsNote: z.string().trim().min(5).max(500),
  subject: z.string().trim().max(40).optional(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
  published: z.boolean().optional()
}).strict();
const faqFieldNames = Object.keys(faqFields.shape) as Array<keyof typeof faqFields.shape>;
const faqListInput = listInput.extend({ type: faqCategory.optional() });
const publicFaqColumns = {
  id: faqs.id,
  category: faqs.category,
  question: faqs.question,
  answer: faqs.answer,
  summary: faqs.summary,
  steps: faqs.steps,
  relatedQuestions: faqs.relatedQuestions,
  subject: faqs.subject
};

function faqCandidate(value: Record<string, unknown>) {
  return Object.fromEntries(faqFieldNames.map((field) => [field, value[field] ?? undefined]));
}

function faqWhere(input: z.infer<typeof faqListInput>, publishedOnly: boolean) {
  const conditions: SQL[] = publishedOnly ? [eq(faqs.published, true)] : [];
  if (input.type) conditions.push(eq(faqs.category, input.type));
  if (input.subject && input.subject !== "全部学科") conditions.push(eq(faqs.subject, input.subject));
  if (input.keyword) {
    conditions.push(or(
      like(faqs.question, `%${input.keyword}%`),
      like(faqs.answer, `%${input.keyword}%`),
      like(faqs.summary, `%${input.keyword}%`)
    )!);
  }
  return conditions.length ? and(...conditions) : undefined;
}

async function loadPublicFaqs(input: z.infer<typeof faqListInput>) {
  const where = faqWhere(input, true);
  const [items, totalRows] = await Promise.all([
    db.select(publicFaqColumns).from(faqs).where(where).orderBy(asc(faqs.sortOrder), asc(faqs.id)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
    db.select({ value: count() }).from(faqs).where(where)
  ]);
  return { items, page: input.page, pageSize: input.pageSize, total: totalRows[0]?.value ?? 0 };
}

async function loadAdminFaqs(input: z.infer<typeof faqListInput>) {
  const where = faqWhere(input, false);
  const [items, totalRows] = await Promise.all([
    db.select().from(faqs).where(where).orderBy(asc(faqs.sortOrder), asc(faqs.id)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
    db.select({ value: count() }).from(faqs).where(where)
  ]);
  return { items, page: input.page, pageSize: input.pageSize, total: totalRows[0]?.value ?? 0 };
}

export const faqsRouter = router({
  list: publicProcedure.input(faqListInput).query(({ input }) => loadPublicFaqs(input)),
  adminList: adminProcedure.input(faqListInput).query(({ input }) => loadAdminFaqs(input)),
  create: adminProcedure.input(faqFields).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      const value = { ...input, published: input.published ?? true, reviewedAt: new Date() };
      const [result] = await tx.insert(faqs).values(value);
      const id = Number(result.insertId);
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "faq.create", targetType: "faq", targetId: id, after: value }));
      return { ok: true, id };
    });
  }),
  update: adminProcedure.input(idInput.extend(faqFields.partial().shape)).mutation(async ({ input, ctx }) => {
    const { id, ...changes } = input;
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(faqs).where(eq(faqs.id, id)).for("update").limit(1);
      if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "帮助内容不存在" });
      faqFields.parse(faqCandidate({ ...before, ...changes }));
      const reviewFields = ["category", "question", "answer", "summary", "steps", "sourceName", "sourceUrl", "relatedQuestions", "rightsNote", "subject"] as const;
      const contentChanged = reviewFields.some((field) => Object.hasOwn(changes, field));
      const verifiedChanges = { ...changes, ...(contentChanged ? { reviewedAt: new Date() } : {}) };
      await tx.update(faqs).set(verifiedChanges).where(eq(faqs.id, id));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "faq.update", targetType: "faq", targetId: id, before, after: { ...before, ...verifiedChanges } }));
      return { ok: true, id };
    });
  }),
  remove: adminProcedure.input(idInput).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(faqs).where(eq(faqs.id, input.id)).for("update").limit(1);
      if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "帮助内容不存在" });
      await tx.update(faqs).set({ published: false }).where(eq(faqs.id, input.id));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "faq.withdraw", targetType: "faq", targetId: input.id, before, after: { ...before, published: false } }));
      return { ok: true, id: input.id };
    });
  })
});
