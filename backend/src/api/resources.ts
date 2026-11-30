import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, gte, like, lt, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, resources, userPublications } from "../db/schema.js";
import { notifyUser } from "../db/notify.js";
import { adminProcedure, publicProcedure, router } from "../trpc.js";
import { buildAuditRecord, writeAudit } from "../lib/audit.js";
import {
  ACADEMIC_METADATA_SCHEMA_VERSION,
  JOURNAL_METADATA_FIELDS,
  JOURNAL_SOURCE_FIELD_MAPPING,
  RESOURCE_METADATA_FIELDS,
  buildResourceMetadata
} from "../lib/academic-metadata.js";
import { createCsv } from "../lib/csv.js";
import { queryUnifiedResources, RESOURCE_SEARCH_SORTS } from "../lib/resource-search.js";
import { idInput, listInput } from "./shared.js";

const resourceType = z.enum(["paper", "textbook", "reference", "video", "news", "frontier"]);
const unifiedType = z.enum(["paper", "textbook", "reference", "video", "news", "frontier", "database", "journal", "repository", "platform", "expert"]);
const resourceStatus = z.enum(["draft", "pending", "published", "rejected", "archived"]);
const rightsStatus = z.enum(["unknown", "official_link_only", "open_access"]);
const httpsUrl = z.string().url().refine((value) => new URL(value).protocol === "https:", "资源入口必须使用 HTTPS");
const resourceFields = z.object({
  title: z.string().min(1).refine((value) => value.trim().length > 0, "标题不能为空"),
  subject: z.string().min(1).refine((value) => value.trim().length > 0, "学科不能为空"),
  resourceType,
  author: z.string().optional(),
  description: z.string().optional(),
  url: httpsUrl.optional(),
  coverImage: z.string().url().optional(),
  tags: z.array(z.string()).optional(),
  sourceName: z.string().optional(),
  doi: z.string().optional(),
  isbn: z.string().max(40).optional(),
  publisher: z.string().max(200).optional(),
  edition: z.string().max(80).optional(),
  educationalLevel: z.string().max(120).optional(),
  tableOfContents: z.string().max(8_000).optional(),
  catalogUrl: httpsUrl.optional(),
  courseDurationMinutes: z.number().int().min(1).max(60_000).optional(),
  courseLanguage: z.string().max(40).optional(),
  courseLevel: z.string().max(80).optional(),
  courseSyllabus: z.string().max(12_000).optional(),
  courseAccessMode: z.enum(["official_external", "institution_external"]).optional(),
  publicationYear: z.number().int().min(1000).max(2100).optional(),
  citations: z.number().int().min(0).optional(),
  isFeatured: z.boolean().optional(),
  rightsStatus: rightsStatus.optional()
}).strict();
const resourceInput = resourceFields.superRefine((value, context) => {
  const required: Array<[keyof typeof value, string]> = value.resourceType === "textbook" ? [
    ["author", "教材作者 / 编者"], ["description", "教材简介"], ["isbn", "ISBN"],
    ["publisher", "出版社"], ["edition", "版次"], ["educationalLevel", "适用层次"]
  ] : value.resourceType === "reference" ? [
    ["author", "著者 / 编者"], ["description", "著作简介"], ["isbn", "ISBN"],
    ["publisher", "出版社"], ["tableOfContents", "著作目录"]
  ] : value.resourceType === "video" ? [
    ["author", "主讲人"], ["description", "课程简介"], ["sourceName", "课程平台"],
    ["url", "官方课程入口"], ["courseLanguage", "授课语言"], ["courseLevel", "课程难度"],
    ["courseSyllabus", "课程大纲"], ["courseAccessMode", "访问方式"]
  ] : value.resourceType === "frontier" ? [
    ["description", "专题导读"], ["sourceName", "权威来源机构"], ["url", "官方来源入口"]
  ] : [];
  for (const [field, label] of required) {
    if (typeof value[field] !== "string" || !String(value[field]).trim()) {
      context.addIssue({ code: "custom", path: [field], message: `${label}不能为空` });
    }
  }
  if ((value.resourceType === "textbook" || value.resourceType === "reference") && !value.url && !value.catalogUrl) {
    context.addIssue({ code: "custom", path: ["catalogUrl"], message: "图书资源至少需要官方入口或馆藏目录入口" });
  }
  if (value.resourceType === "reference" && !value.publicationYear) {
    context.addIssue({ code: "custom", path: ["publicationYear"], message: "出版年份不能为空" });
  }
  if (value.resourceType === "reference" && value.rightsStatus === "unknown") {
    context.addIssue({ code: "custom", path: ["rightsStatus"], message: "学术著作必须先核验官方或馆藏入口" });
  }
  if (value.rightsStatus === "open_access" && !value.url) {
    context.addIssue({ code: "custom", path: ["url"], message: "开放获取资源必须提供经过核验的官方入口" });
  }
  if (value.resourceType === "video" && !value.courseDurationMinutes) {
    context.addIssue({ code: "custom", path: ["courseDurationMinutes"], message: "课程时长不能为空" });
  }
  if (value.resourceType === "video" && value.rightsStatus === "unknown") {
    context.addIssue({ code: "custom", path: ["rightsStatus"], message: "网课视频必须先核验官方或学校授权入口" });
  }
  if (value.resourceType === "frontier" && !value.publicationYear) {
    context.addIssue({ code: "custom", path: ["publicationYear"], message: "前沿动态资源的发布年份不能为空" });
  }
  if (value.resourceType === "frontier" && value.rightsStatus === "unknown") {
    context.addIssue({ code: "custom", path: ["rightsStatus"], message: "前沿动态资源必须先核验权威来源入口" });
  }
});

const unifiedSearchInput = listInput.extend({
  type: unifiedType.or(z.literal("全部类型")).optional(),
  sort: z.enum(RESOURCE_SEARCH_SORTS).optional(),
  fromYear: z.number().int().min(1000).max(2100).optional(),
  toYear: z.number().int().min(1000).max(2100).optional()
}).superRefine((value, context) => {
  if (value.fromYear !== undefined && value.toYear !== undefined && value.fromYear > value.toYear) {
    context.addIssue({ code: "custom", path: ["toYear"], message: "结束年份不能早于开始年份" });
  }
});
const resourceExportInput = unifiedSearchInput.safeExtend({
  scope: z.enum(["resources", "all"]).default("resources"),
  format: z.enum(["csv", "json"]).default("csv")
}).strict();

const EXPORT_ROW_LIMIT = 10_000;

const resourceReviewInput = idInput.extend({
  // 管理端把读取到的状态带回服务端，避免两个审核页面用旧状态互相覆盖。
  expectedStatus: resourceStatus
}).strict();

type ResourceReviewStatus = z.infer<typeof resourceStatus>;

function assertResourceReviewTransition(
  currentStatus: ResourceReviewStatus,
  targetStatus: "published" | "rejected",
  expectedStatus: ResourceReviewStatus
) {
  // 同一审核动作的重试是幂等的，不重复写资源或审计。
  if (currentStatus === targetStatus) return false;
  if (currentStatus !== expectedStatus) {
    throw new TRPCError({ code: "CONFLICT", message: "资源状态已变化，请刷新后重试" });
  }
  if (currentStatus === "archived") {
    throw new TRPCError({ code: "CONFLICT", message: "已归档资源不能直接审核" });
  }
  return true;
}

function sourceTable(sourceKind: "resource" | "catalog" | "expert") {
  return sourceKind === "resource" ? "resources" : sourceKind === "catalog" ? "subject_databases" : "experts";
}

function detailPath(sourceKind: "resource" | "catalog" | "expert", id: number) {
  return sourceKind === "resource" ? `/resources/db-resource-${id}`
    : sourceKind === "catalog" ? `/journals/db-journal-${id}`
      : `/experts/db-expert-${id}`;
}

function resourceJsonExport(scope: "resources" | "all", rows: Awaited<ReturnType<typeof queryUnifiedResources>>["items"], exportedAt: Date): string {
  const timestamp = exportedAt.toISOString();
  return JSON.stringify({
    schemaVersion: "resource-search-export-v1",
    scope,
    exportedAt: timestamp,
    rowCount: rows.length,
    items: rows.map((row) => ({
      sourceKind: row.sourceKind,
      source: sourceTable(row.sourceKind),
      id: row.id,
      title: row.title,
      subject: row.subject,
      resourceType: row.resourceType,
      author: row.author,
      sourceName: row.sourceName,
      url: row.url,
      publicationYear: row.publicationYear,
      citations: row.citations,
      detailPath: detailPath(row.sourceKind, row.id),
      publishedAt: row.publishedAt,
      exportedAt: timestamp
    }))
  }, null, 2) + "\n";
}

function resourceListConditions(input: z.infer<typeof listInput> & { fromYear?: number; toYear?: number }) {
  const conditions: SQL[] = [eq(resources.status, "published")];
  if (input.subject && input.subject !== "全部学科") conditions.push(eq(resources.subject, input.subject));
  if (input.type && input.type !== "全部类型") conditions.push(eq(resources.resourceType, resourceType.parse(input.type)));
  if (input.keyword) {
    const keyword = `%${input.keyword}%`;
    conditions.push(or(
      like(resources.title, keyword), like(resources.author, keyword), like(resources.description, keyword)
    )!);
  }
  if (input.fromYear !== undefined) conditions.push(gte(resources.publicationYear, input.fromYear));
  if (input.toYear !== undefined) conditions.push(lt(resources.publicationYear, input.toYear + 1));
  return conditions;
}

function resourceExportOrder(sort: z.infer<typeof unifiedSearchInput>["sort"]): SQL[] {
  const stableOrder = [desc(resources.createdAt), desc(resources.id)];
  if (sort !== "year_desc" && sort !== "year_asc") return stableOrder;
  return [
    sql`${resources.publicationYear} is null`,
    sort === "year_asc" ? asc(resources.publicationYear) : desc(resources.publicationYear),
    ...stableOrder
  ];
}

function verifiedAtFor(input: { rightsStatus?: "unknown" | "official_link_only" | "open_access" }) {
  return input.rightsStatus && input.rightsStatus !== "unknown" ? new Date() : null;
}

function auditResourceType(value?: string) {
  const parsed = resourceType.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const resourcesRouter = router({
  /** 供管理端、接入适配器和交付核验读取的当前字段契约；不包含账号、密钥或数据正文。 */
  metadataContract: publicProcedure.query(() => ({
    schemaVersion: ACADEMIC_METADATA_SCHEMA_VERSION,
    models: [
      { name: "resource", adapter: "resource-admin-v1", fields: RESOURCE_METADATA_FIELDS },
      { name: "journal", adapter: "journal-csv-v1", fields: JOURNAL_METADATA_FIELDS, sourceMapping: JOURNAL_SOURCE_FIELD_MAPPING }
    ]
  })),
  list: publicProcedure.input(listInput).query(async ({ input, ctx }) => {
    const audit = { actor: ctx.user, actorRole: ctx.user ? undefined : "anonymous" as const, context: ctx,
      action: "resource.search.list", targetType: "search" };
    const filters = { keywordPresent: Boolean(input.keyword), subjectPresent: Boolean(input.subject), type: auditResourceType(input.type) };
    try {
      const where = and(...resourceListConditions(input));
      const [items, totalRows] = await Promise.all([
        db.select().from(resources).where(where).orderBy(desc(resources.createdAt)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
        db.select({ value: count() }).from(resources).where(where)
      ]);
      const total = totalRows[0]?.value ?? 0;
      await writeAudit({ ...audit, after: { ...filters, page: input.page, pageSize: input.pageSize, resultCount: items.length, total } });
      return { items, page: input.page, pageSize: input.pageSize, total };
    } catch (error) {
      try {
        await writeAudit({ ...audit, after: filters, outcome: "failure",
          reason: error instanceof TRPCError ? error.code : "INTERNAL_SERVER_ERROR" });
      } catch {
        // A failed audit write must not replace the original operation error.
      }
      throw error;
    }
  }),
  unifiedSearch: publicProcedure.input(unifiedSearchInput).query(async ({ input, ctx }) => {
    const audit = { actor: ctx.user, actorRole: ctx.user ? undefined : "anonymous" as const, context: ctx,
      action: "resource.search.unified", targetType: "search" };
    const filters = { keywordPresent: Boolean(input.keyword), subjectPresent: Boolean(input.subject), type: input.type ?? null,
      sort: input.sort ?? "recent" };
    try {
      const result = await queryUnifiedResources(input, { page: input.page, pageSize: input.pageSize });
      const items = result.items.map((row) => ({ ...row,
        detailPath: detailPath(row.sourceKind, row.id)
      }));
      await writeAudit({ ...audit, after: { ...filters, page: input.page, pageSize: input.pageSize,
        resultCount: items.length, total: result.total, resourceCount: result.sources.resources, catalogCount: result.sources.catalogs, expertCount: result.sources.experts } });
      return { ...result, items, page: input.page, pageSize: input.pageSize };
    } catch (error) {
      try {
        await writeAudit({ ...audit, after: filters, outcome: "failure",
          reason: error instanceof TRPCError ? error.code : "INTERNAL_SERVER_ERROR" });
      } catch {
        // A failed audit write must not replace the original operation error.
      }
      throw error;
    }
  }),
  export: publicProcedure.input(resourceExportInput).query(async ({ input, ctx }) => {
    const audit = { actor: ctx.user, actorRole: ctx.user ? undefined : "anonymous" as const, context: ctx,
      action: "resource.export", targetType: "resource_export" };
    const filters = { scope: input.scope, format: input.format, keywordPresent: Boolean(input.keyword), subjectPresent: Boolean(input.subject), type: input.type ?? null,
      ...(input.scope === "all" ? { sort: input.sort ?? "recent" } : {}) };
    try {
      if (input.scope === "all") {
        const result = await queryUnifiedResources(input, { page: 1, pageSize: EXPORT_ROW_LIMIT + 1 });
        if (result.total > EXPORT_ROW_LIMIT) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `导出结果共 ${result.total} 条，超过 ${EXPORT_ROW_LIMIT} 条上限，请缩小筛选范围。` });
        }
        const exportedAt = new Date();
        const header = ["sourceKind", "source", "id", "资源编号", "标题", "学科", "资源类型", "作者/来源", "来源机构", "官方入口", "年份", "引用数", "详情入口", "入库时间", "导出时间"];
        const content = input.format === "json" ? resourceJsonExport(input.scope, result.items, exportedAt) : createCsv(header, result.items.map((row) => [
          row.sourceKind, sourceTable(row.sourceKind), row.id, row.id,
          row.title, row.subject, row.resourceType, row.author, row.sourceName, row.url,
          row.publicationYear, row.citations,
          detailPath(row.sourceKind, row.id),
          row.publishedAt, exportedAt
        ]));
        await writeAudit({ ...audit, after: { ...filters, rowCount: result.items.length,
          resourceCount: result.sources.resources, catalogCount: result.sources.catalogs, expertCount: result.sources.experts } });
        return content;
      }
      const resourceConditions = resourceListConditions(input);
      const resourceCountRows = await db.select({ value: count() }).from(resources).where(and(...resourceConditions));
      const total = Number(resourceCountRows[0]?.value ?? 0);
      if (total > EXPORT_ROW_LIMIT) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `导出结果共 ${total} 条，超过 ${EXPORT_ROW_LIMIT} 条上限，请缩小筛选范围。` });
      }
      const resourceRows = await db.select({ id: resources.id, title: resources.title, subject: resources.subject,
          resourceType: resources.resourceType, author: resources.author, sourceName: resources.sourceName,
          url: resources.url, publicationYear: resources.publicationYear, citations: resources.citations,
          createdAt: resources.createdAt }).from(resources).where(and(...resourceConditions)).orderBy(...resourceExportOrder(input.sort)).limit(EXPORT_ROW_LIMIT + 1);
      if (resourceRows.length > EXPORT_ROW_LIMIT) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `导出结果超过 ${EXPORT_ROW_LIMIT} 条上限，请缩小筛选范围。` });
      }
      const exportedAt = new Date();
      const header = ["资源编号", "标题", "学科", "资源类型", "作者/来源", "来源机构", "官方入口", "年份", "引用数", "入库时间", "sourceKind", "source", "id", "详情入口", "导出时间"];
      const content = input.format === "json"
        ? resourceJsonExport(input.scope, resourceRows.map((row) => ({ ...row, sourceKind: "resource" as const, publishedAt: row.createdAt })), exportedAt)
        : createCsv(header, resourceRows.map((row) => [row.id, row.title, row.subject, row.resourceType,
        row.author, row.sourceName, row.url, row.publicationYear, row.citations, row.createdAt,
        "resource", "resources", row.id, detailPath("resource", row.id), exportedAt]));
      await writeAudit({ ...audit, after: { ...filters, rowCount: resourceRows.length,
        resourceCount: resourceRows.length, catalogCount: 0, expertCount: 0 } });
      return content;
    } catch (error) {
      try {
        await writeAudit({ ...audit, after: filters, outcome: "failure",
          reason: error instanceof TRPCError ? error.code : "INTERNAL_SERVER_ERROR" });
      } catch {
        // A failed audit write must not replace the original operation error.
      }
      throw error;
    }
  }),
  // 管理端列表支持按状态过滤：审核工作流需要单独看「待审核」队列，纯前端过滤会漏掉后续页的数据
  adminList: adminProcedure.input(listInput.extend({ status: resourceStatus.optional() })).query(async ({ input }) => {
    const conditions: SQL[] = [];
    if (input.status) conditions.push(eq(resources.status, input.status));
    if (input.subject && input.subject !== "全部学科") conditions.push(eq(resources.subject, input.subject));
    if (input.type && input.type !== "全部类型") conditions.push(eq(resources.resourceType, resourceType.parse(input.type)));
    if (input.keyword) {
      conditions.push(
        or(
          like(resources.title, `%${input.keyword}%`),
          like(resources.author, `%${input.keyword}%`),
          like(resources.description, `%${input.keyword}%`)
        )!
      );
    }
    const where = conditions.length ? and(...conditions) : undefined;
    const [items, totalRows] = await Promise.all([
      db.select().from(resources).where(where).orderBy(desc(resources.createdAt)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(resources).where(where)
    ]);
    return { items, page: input.page, pageSize: input.pageSize, total: totalRows[0]?.value ?? 0 };
  }),
  byId: publicProcedure.input(idInput).query(async ({ input }) => {
    const [item] = await db.select().from(resources).where(and(eq(resources.id, input.id), eq(resources.status, "published"))).limit(1);
    if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "资源不存在" });
    return item;
  }),
  create: adminProcedure.input(resourceInput).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      // 管理员录入仍先进入审核队列；“管理员可管理一切”不等于绕过来源/权利核验。
      const value = { ...input, metadata: buildResourceMetadata(input), status: "pending" as const, verifiedAt: verifiedAtFor(input) };
      const [result] = await tx.insert(resources).values(value);
      const id = Number(result.insertId);
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "resource.create", targetType: "resource", targetId: id, after: value }));
      return { ok: true, id };
    });
  }),
  update: adminProcedure.input(idInput.extend(resourceFields.partial().shape).strict()).mutation(async ({ input, ctx }) => {
    const { id, ...changes } = input;
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(resources).where(eq(resources.id, id)).for("update").limit(1);
      if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "资源不存在" });
      const verificationChanged = "rightsStatus" in changes || "url" in changes || "catalogUrl" in changes;
      const next = {
        ...changes,
        metadata: buildResourceMetadata({ ...before, ...changes }),
        ...(verificationChanged ? { verifiedAt: verifiedAtFor({ rightsStatus: changes.rightsStatus ?? before.rightsStatus }) } : {})
      };
      if (before.status === "published") {
        resourceInput.parse({
          title: changes.title ?? before.title,
          subject: changes.subject ?? before.subject,
          resourceType: changes.resourceType ?? before.resourceType,
          author: changes.author ?? before.author ?? undefined,
          description: changes.description ?? before.description ?? undefined,
          url: changes.url ?? before.url ?? undefined,
          coverImage: changes.coverImage ?? before.coverImage ?? undefined,
          tags: changes.tags ?? (Array.isArray(before.tags) ? before.tags : undefined),
          sourceName: changes.sourceName ?? before.sourceName ?? undefined,
          doi: changes.doi ?? before.doi ?? undefined,
          isbn: changes.isbn ?? before.isbn ?? undefined,
          publisher: changes.publisher ?? before.publisher ?? undefined,
          edition: changes.edition ?? before.edition ?? undefined,
          educationalLevel: changes.educationalLevel ?? before.educationalLevel ?? undefined,
          tableOfContents: changes.tableOfContents ?? before.tableOfContents ?? undefined,
          catalogUrl: changes.catalogUrl ?? before.catalogUrl ?? undefined,
          courseDurationMinutes: changes.courseDurationMinutes ?? before.courseDurationMinutes ?? undefined,
          courseLanguage: changes.courseLanguage ?? before.courseLanguage ?? undefined,
          courseLevel: changes.courseLevel ?? before.courseLevel ?? undefined,
          courseSyllabus: changes.courseSyllabus ?? before.courseSyllabus ?? undefined,
          courseAccessMode: changes.courseAccessMode ?? before.courseAccessMode ?? undefined,
          publicationYear: changes.publicationYear ?? before.publicationYear ?? undefined,
          citations: changes.citations ?? before.citations,
          isFeatured: changes.isFeatured ?? before.isFeatured,
          rightsStatus: changes.rightsStatus ?? before.rightsStatus
        });
      }
      await tx.update(resources).set(next).where(eq(resources.id, id));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "resource.update", targetType: "resource", targetId: id, before, after: { ...before, ...next } }));
      return { ok: true, id };
    });
  }),
  // 审核动作与 publications 保持同一套语义：通过即对前台可见，驳回则从公开列表隐藏
  approve: adminProcedure.input(resourceReviewInput).mutation(async ({ input, ctx }) => {
    const result = await db.transaction(async (tx) => {
      const [before] = await tx.select().from(resources).where(eq(resources.id, input.id)).for("update").limit(1);
      if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "资源不存在" });
      const changed = assertResourceReviewTransition(before.status, "published", input.expectedStatus);
      if (!changed) return { ok: true, id: input.id, status: before.status, changed: false };
      const [publication] = await tx.select({ userId: userPublications.userId }).from(userPublications)
        .where(eq(userPublications.publishedResourceId, input.id)).limit(1);
      resourceInput.parse({
        title: before.title,
        subject: before.subject,
        resourceType: before.resourceType,
        author: before.author ?? undefined,
        description: before.description ?? undefined,
        url: before.url ?? undefined,
        coverImage: before.coverImage ?? undefined,
        tags: Array.isArray(before.tags) ? before.tags : undefined,
        sourceName: before.sourceName ?? undefined,
        doi: before.doi ?? undefined,
        isbn: before.isbn ?? undefined,
        publisher: before.publisher ?? undefined,
        edition: before.edition ?? undefined,
        educationalLevel: before.educationalLevel ?? undefined,
        tableOfContents: before.tableOfContents ?? undefined,
        catalogUrl: before.catalogUrl ?? undefined,
        courseDurationMinutes: before.courseDurationMinutes ?? undefined,
        courseLanguage: before.courseLanguage ?? undefined,
        courseLevel: before.courseLevel ?? undefined,
        courseSyllabus: before.courseSyllabus ?? undefined,
        courseAccessMode: before.courseAccessMode ?? undefined,
        publicationYear: before.publicationYear ?? undefined,
        citations: before.citations,
        isFeatured: before.isFeatured,
        rightsStatus: before.rightsStatus
      });
      await tx.update(resources).set({ status: "published", metadata: buildResourceMetadata(before) }).where(eq(resources.id, input.id));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "resource.approve", targetType: "resource", targetId: input.id, before: { status: before.status }, after: { status: "published" } }));
      return { ok: true, id: input.id, status: "published" as const, changed: true, userId: publication?.userId ?? null, title: before.title };
    });
    if (result.changed && "userId" in result && result.userId) {
      await notifyUser(result.userId, "资源审核已通过", `「${result.title}」已通过审核并恢复公开展示。`, "resource");
    }
    return result;
  }),
  reject: adminProcedure.input(resourceReviewInput).mutation(async ({ input, ctx }) => {
    const result = await db.transaction(async (tx) => {
      const [before] = await tx.select().from(resources).where(eq(resources.id, input.id)).for("update").limit(1);
      if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "资源不存在" });
      const changed = assertResourceReviewTransition(before.status, "rejected", input.expectedStatus);
      if (!changed) return { ok: true, id: input.id, status: before.status, changed: false };
      const [publication] = await tx.select({ userId: userPublications.userId }).from(userPublications)
        .where(eq(userPublications.publishedResourceId, input.id)).limit(1);
      await tx.update(resources).set({ status: "rejected" }).where(eq(resources.id, input.id));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "resource.reject", targetType: "resource", targetId: input.id, before: { status: before.status }, after: { status: "rejected" } }));
      return { ok: true, id: input.id, status: "rejected" as const, changed: true, userId: publication?.userId ?? null, title: before.title };
    });
    if (result.changed && "userId" in result && result.userId) {
      await notifyUser(result.userId, "资源已下架", `「${result.title}」已被管理员下架，当前不会在公开资源中展示。`, "resource");
    }
    return result;
  }),
  remove: adminProcedure.input(idInput).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(resources).where(eq(resources.id, input.id)).for("update").limit(1);
      if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "资源不存在" });
      const [publication] = await tx.select({ id: userPublications.id }).from(userPublications)
        .where(eq(userPublications.publishedResourceId, input.id)).for("update").limit(1);
      if (publication) {
        await tx.update(resources).set({ status: "archived" }).where(eq(resources.id, input.id));
        await tx.update(userPublications).set({ status: "rejected" }).where(eq(userPublications.id, publication.id));
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user, context: ctx, action: "resource.archive", targetType: "resource", targetId: input.id,
          before, after: { status: "archived", linkedPublicationId: publication.id }
        }));
        return { ok: true, id: input.id, archived: true };
      }
      await tx.delete(resources).where(eq(resources.id, input.id));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "resource.delete", targetType: "resource", targetId: input.id, before, after: { deleted: true } }));
      return { ok: true, id: input.id };
    });
  })
});
