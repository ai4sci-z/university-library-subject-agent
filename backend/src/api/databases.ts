import { TRPCError } from "@trpc/server";
import { and, asc, count, eq, like, or, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, subjectDatabases } from "../db/schema.js";
import { adminProcedure, publicProcedure, router } from "../trpc.js";
import { buildAuditRecord } from "../lib/audit.js";
import { idInput, listInput } from "./shared.js";

const databaseType = z.enum(["database", "journal", "repository", "platform"]);
const accessType = z.enum(["campus", "public", "subscription"]);
const journalAccessMode = z.enum(["open_access", "hybrid", "subscription", "unknown"]);
const publishStatus = z.enum(["draft", "pending", "published", "rejected", "archived"]);
const httpsUrl = z.string().url().refine((value) => new URL(value).protocol === "https:", "期刊入口必须使用 HTTPS");
const latestIssueItem = z.object({
  title: z.string().trim().min(2).max(500),
  authors: z.string().trim().max(500).optional(),
  landingUrl: httpsUrl,
  access: z.enum(["open", "restricted", "unknown"])
}).strict();
const databaseFields = z.object({
  name: z.string().trim().min(1).max(160),
  englishName: z.string().trim().max(255).optional(),
  subject: z.string().trim().min(1).max(40),
  databaseType,
  issn: z.string().trim().max(40).optional(),
  eissn: z.string().trim().max(40).optional(),
  cn: z.string().trim().max(40).optional(),
  publisher: z.string().trim().max(160).optional(),
  publicationPeriod: z.string().trim().max(80).optional(),
  language: z.string().trim().max(40).optional(),
  journalScope: z.string().trim().max(8_000).optional(),
  authorGuidelinesUrl: httpsUrl.optional(),
  indexingInfo: z.string().trim().max(500).optional(),
  openAccessPolicy: z.string().trim().max(255).optional(),
  journalAccessMode: journalAccessMode.optional(),
  licenseName: z.string().trim().max(160).nullable().optional(),
  licenseUrl: httpsUrl.nullable().optional(),
  accessNote: z.string().trim().max(500).optional(),
  latestIssueLabel: z.string().trim().max(160).optional(),
  latestIssuePublishedAt: z.coerce.date().optional(),
  latestIssueUrl: httpsUrl.optional(),
  latestIssueContents: z.array(latestIssueItem).max(30).nullable().optional(),
  metadataSourceName: z.string().trim().max(160).optional(),
  metadataSourceUrl: httpsUrl.optional(),
  rightsNote: z.string().trim().max(500).optional(),
  description: z.string().trim().max(30_000).optional(),
  url: httpsUrl.optional(),
  submissionUrl: httpsUrl.optional(),
  logoUrl: httpsUrl.optional(),
  accessType: accessType.optional(),
  isCore: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
  status: publishStatus.optional()
}).strict();
const databaseInput = databaseFields.superRefine((value, context) => {
  if (value.databaseType !== "journal") return;
  const required = [
    ["englishName", "英文名称"], ["issn", "ISSN"], ["publisher", "出版机构"],
    ["publicationPeriod", "出版周期"], ["language", "语种"], ["description", "期刊简介"],
    ["journalScope", "收稿范围"], ["url", "期刊官网"], ["submissionUrl", "投稿入口"],
    ["authorGuidelinesUrl", "作者指南"], ["indexingInfo", "收录与索引"], ["openAccessPolicy", "开放获取政策"],
    ["accessNote", "访问说明"], ["latestIssueLabel", "最新期次"], ["latestIssueUrl", "最新期次目录"],
    ["metadataSourceName", "元数据来源"], ["metadataSourceUrl", "元数据来源链接"], ["rightsNote", "权利说明"]
  ] as const;
  for (const [field, label] of required) {
    if (!value[field] || (typeof value[field] === "string" && !value[field].trim())) {
      context.addIssue({ code: "custom", path: [field], message: `${label}不能为空` });
    }
  }
  if (!value.latestIssuePublishedAt) context.addIssue({ code: "custom", path: ["latestIssuePublishedAt"], message: "最新期次发布日期不能为空" });
  if (!value.journalAccessMode) context.addIssue({ code: "custom", path: ["journalAccessMode"], message: "访问许可状态不能为空" });
  if (value.journalAccessMode === "open_access" && !value.licenseName) {
    context.addIssue({ code: "custom", path: ["licenseName"], message: "开放获取期刊必须标明许可证或明确写明未核验" });
  }
});
const databaseFieldNames = Object.keys(databaseFields.shape) as Array<keyof typeof databaseFields.shape>;
function databaseCandidate(value: Record<string, unknown>) {
  return Object.fromEntries(databaseFieldNames.map((field) => [field, value[field] ?? undefined]));
}

function validateCompleteJournal(value: Record<string, unknown>) {
  const parsed = databaseInput.safeParse(databaseCandidate(value));
  return { parsed, complete: parsed.success };
}

const publicColumns = {
  id: subjectDatabases.id,
  name: subjectDatabases.name,
  englishName: subjectDatabases.englishName,
  subject: subjectDatabases.subject,
  issn: subjectDatabases.issn,
  eissn: subjectDatabases.eissn,
  cn: subjectDatabases.cn,
  publisher: subjectDatabases.publisher,
  publicationPeriod: subjectDatabases.publicationPeriod,
  language: subjectDatabases.language,
  journalScope: subjectDatabases.journalScope,
  authorGuidelinesUrl: subjectDatabases.authorGuidelinesUrl,
  indexingInfo: subjectDatabases.indexingInfo,
  openAccessPolicy: subjectDatabases.openAccessPolicy,
  journalAccessMode: subjectDatabases.journalAccessMode,
  licenseName: subjectDatabases.licenseName,
  licenseUrl: subjectDatabases.licenseUrl,
  accessNote: subjectDatabases.accessNote,
  latestIssueLabel: subjectDatabases.latestIssueLabel,
  latestIssuePublishedAt: subjectDatabases.latestIssuePublishedAt,
  latestIssueUrl: subjectDatabases.latestIssueUrl,
  latestIssueContents: subjectDatabases.latestIssueContents,
  metadataSourceName: subjectDatabases.metadataSourceName,
  metadataSourceUrl: subjectDatabases.metadataSourceUrl,
  rightsNote: subjectDatabases.rightsNote,
  metadataVerifiedAt: subjectDatabases.metadataVerifiedAt,
  databaseType: subjectDatabases.databaseType,
  description: subjectDatabases.description,
  url: subjectDatabases.url,
  submissionUrl: subjectDatabases.submissionUrl,
  logoUrl: subjectDatabases.logoUrl,
  accessType: subjectDatabases.accessType,
  isCore: subjectDatabases.isCore
};

function listWhere(input: z.infer<typeof listInput>, includeUnpublished: boolean) {
  const conditions: SQL[] = includeUnpublished ? [] : [eq(subjectDatabases.status, "published")];
  if (input.subject && input.subject !== "全部学科") conditions.push(eq(subjectDatabases.subject, input.subject));
  if (input.type && input.type !== "全部类型") conditions.push(eq(subjectDatabases.databaseType, databaseType.parse(input.type)));
  if (input.keyword) conditions.push(or(
    like(subjectDatabases.name, `%${input.keyword}%`), like(subjectDatabases.englishName, `%${input.keyword}%`),
    like(subjectDatabases.issn, `%${input.keyword}%`), like(subjectDatabases.publisher, `%${input.keyword}%`),
    like(subjectDatabases.description, `%${input.keyword}%`)
  )!);
  return and(...conditions);
}

export const databasesRouter = router({
  list: publicProcedure.input(listInput).query(async ({ input }) => {
    const where = listWhere(input, false);
    const [items, totalRows] = await Promise.all([
      db.select(publicColumns).from(subjectDatabases).where(where).orderBy(asc(subjectDatabases.sortOrder), asc(subjectDatabases.name), asc(subjectDatabases.id)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(subjectDatabases).where(where)
    ]);
    return { items, page: input.page, pageSize: input.pageSize, total: totalRows[0]?.value ?? 0 };
  }),
  byId: publicProcedure.input(idInput).query(async ({ input }) => {
    const [item] = await db.select(publicColumns).from(subjectDatabases).where(and(eq(subjectDatabases.id, input.id), eq(subjectDatabases.status, "published"))).limit(1);
    if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "期刊或数据库不存在" });
    return item;
  }),
  adminList: adminProcedure.input(listInput).query(async ({ input }) => {
    const where = listWhere(input, true);
    const [items, totalRows] = await Promise.all([
      db.select().from(subjectDatabases).where(where).orderBy(asc(subjectDatabases.sortOrder), asc(subjectDatabases.name), asc(subjectDatabases.id)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(subjectDatabases).where(where)
    ]);
    return { items, page: input.page, pageSize: input.pageSize, total: totalRows[0]?.value ?? 0 };
  }),
  create: adminProcedure.input(databaseInput).mutation(async ({ input, ctx }) => db.transaction(async (tx) => {
    const value = { ...input, status: input.status ?? "published" as const, metadataVerifiedAt: input.databaseType === "journal" ? new Date() : null };
    const [result] = await tx.insert(subjectDatabases).values(value);
    const id = Number(result.insertId);
    await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "subject_database.create", targetType: "subject_database", targetId: id, after: value }));
    return { ok: true, id };
  })),
  update: adminProcedure.input(idInput.extend(databaseFields.partial().shape)).mutation(async ({ input, ctx }) => {
    const { id, ...changes } = input;
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(subjectDatabases).where(eq(subjectDatabases.id, id)).for("update").limit(1);
      if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "期刊或数据库不存在" });
      const merged = { ...before, ...changes };
      const isJournal = merged.databaseType === "journal";
      const isPublishing = isJournal && changes.status === "published" && before.status !== "published";
      const isSwitchingToJournal = changes.databaseType === "journal" && before.databaseType !== "journal";
      const validation = isJournal ? validateCompleteJournal(merged) : null;
      const wasVerified = isJournal && before.metadataVerifiedAt !== null;
      if ((isPublishing || isSwitchingToJournal || wasVerified) && validation && !validation.complete) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "期刊资料不完整，补齐最新期次、访问许可、来源与权利信息后才能发布", cause: validation.parsed.error });
      }
      const verifiedChanges = {
        ...changes,
        metadataVerifiedAt: isJournal && validation?.complete ? new Date() : before.metadataVerifiedAt
      };
      await tx.update(subjectDatabases).set(verifiedChanges).where(eq(subjectDatabases.id, id));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "subject_database.update", targetType: "subject_database", targetId: id, before, after: { ...before, ...verifiedChanges } }));
      return { ok: true, id };
    });
  }),
  remove: adminProcedure.input(idInput).mutation(async ({ input, ctx }) => db.transaction(async (tx) => {
    const [before] = await tx.select().from(subjectDatabases).where(eq(subjectDatabases.id, input.id)).for("update").limit(1);
    if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "期刊或数据库不存在" });
    await tx.update(subjectDatabases).set({ status: "archived" }).where(eq(subjectDatabases.id, input.id));
    await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "subject_database.withdraw", targetType: "subject_database", targetId: input.id, before, after: { ...before, status: "archived" } }));
    return { ok: true, id: input.id };
  }))
});
