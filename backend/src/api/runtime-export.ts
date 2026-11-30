import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, gte, inArray, isNull, like, lt, lte, not, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  auditLogs,
  graphBuilds,
  graphEdges,
  graphNodes,
  manuscriptRevisions,
  researchManuscripts
} from "../db/schema.js";
import { createCsv } from "../lib/csv.js";
import { writeAudit } from "../lib/audit.js";
import { queryUnifiedResources, RESOURCE_SEARCH_SORTS } from "../lib/resource-search.js";
import { graphEdgeEndpointsExist, publicGraphEdge, publicGraphNode } from "../lib/graph-sources.js";
import { dispatchRuntimeExport, RuntimeIntegrationError, type RuntimeIntegrationPayload } from "../lib/runtime-integration.js";
import { adminProcedure, router } from "../trpc.js";

/** SW-25 当前只交付安全运行元数据白名单，不宣称覆盖全部运行数据。 */
export const RUNTIME_EXPORT_SCHEMA_VERSION = "runtime-export-v1";
export const RUNTIME_EXPORT_SCOPE = "metadata_allowlist" as const;
export const RUNTIME_EXPORT_MAX_PAGE_SIZE = 1_000;
export const RUNTIME_EXPORT_MAX_PAGE = 10_000;
// Legacy dictionary field: the largest possible source fits within the overall page budget.
export const RUNTIME_EXPORT_SOURCE_LIMIT = RUNTIME_EXPORT_MAX_PAGE * RUNTIME_EXPORT_MAX_PAGE_SIZE;

const exportObject = z.enum(["resourceSearch", "visibleGraph", "auditLog", "researchManuscript"]);
const exportFormat = z.enum(["json", "csv"]).default("json");
const dateInput = z.union([z.date(), z.iso.datetime({ offset: true }).transform((value) => new Date(value))]);

const exportInput = z.object({
  object: exportObject,
  format: exportFormat,
  keyword: z.string().trim().max(120).optional(),
  subject: z.string().trim().max(40).optional(),
  resourceType: z.enum(["paper", "textbook", "reference", "video", "news", "frontier", "database", "journal", "repository", "platform", "expert"]).optional(),
  sort: z.enum(RESOURCE_SEARCH_SORTS).optional(),
  fromYear: z.number().int().min(1000).max(2100).optional(),
  toYear: z.number().int().min(1000).max(2100).optional(),
  from: dateInput.optional(),
  to: dateInput.optional(),
  graphVersion: z.number().int().positive().optional(),
  auditSnapshotId: z.number().int().min(0).max(2_147_483_647).optional(),
  page: z.number().int().min(1).max(RUNTIME_EXPORT_MAX_PAGE).default(1),
  pageSize: z.number().int().min(1).max(RUNTIME_EXPORT_MAX_PAGE_SIZE).default(RUNTIME_EXPORT_MAX_PAGE_SIZE)
}).strict().superRefine((value, context) => {
  if (value.fromYear !== undefined && value.toYear !== undefined && value.fromYear > value.toYear) {
    context.addIssue({ code: "custom", path: ["toYear"], message: "结束年份不能早于开始年份" });
  }
  if (value.from && value.to && value.from > value.to) {
    context.addIssue({ code: "custom", path: ["to"], message: "结束日期不能早于开始日期" });
  }
});

const integrationInput = exportInput.extend({
  dryRun: z.boolean().default(true),
  idempotencyKey: z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/u).optional()
});

type DictionaryField = Readonly<{
  name: string;
  type: "string" | "integer" | "number" | "datetime" | "boolean";
  nullable: boolean;
  description: string;
}>;

type DictionaryObject = Readonly<{
  key: z.infer<typeof exportObject>;
  label: string;
  scope: string;
  coverage: typeof RUNTIME_EXPORT_SCOPE;
  sources: readonly string[];
  fields: readonly DictionaryField[];
}>;

const EXPORT_TIME_FIELD: DictionaryField = { name: "exportedAt", type: "datetime", nullable: false, description: "本批次导出时间（ISO 8601 UTC），与外层 exportedAt 一致" };

const RESOURCE_FIELDS: readonly DictionaryField[] = [
  { name: "sourceKind", type: "string", nullable: false, description: "resource、catalog 或 expert" },
  { name: "source", type: "string", nullable: false, description: "受控来源标识：resources、subject_databases 或 experts" },
  { name: "id", type: "integer", nullable: false, description: "业务记录编号" },
  { name: "title", type: "string", nullable: false, description: "标题或导航名称" },
  { name: "subject", type: "string", nullable: true, description: "学科" },
  { name: "resourceType", type: "string", nullable: false, description: "资源或导航类型" },
  { name: "author", type: "string", nullable: true, description: "作者、编者或出版机构" },
  { name: "sourceName", type: "string", nullable: true, description: "来源机构" },
  { name: "url", type: "string", nullable: true, description: "官方入口地址" },
  { name: "publicationYear", type: "integer", nullable: true, description: "出版或最新发布年份" },
  { name: "publishedAt", type: "datetime", nullable: false, description: "进入可见数据集的时间" }
];

const GRAPH_FIELDS: readonly DictionaryField[] = [
  { name: "source", type: "string", nullable: false, description: "受控来源表：graph_nodes 或 graph_edges" },
  { name: "recordType", type: "string", nullable: false, description: "node 或 edge" },
  { name: "graphVersion", type: "integer", nullable: false, description: "当前可见图谱版本" },
  { name: "nodeKey", type: "string", nullable: true, description: "节点稳定标识，由类型和业务标识组成" },
  { name: "nodeType", type: "string", nullable: true, description: "节点类型" },
  { name: "entityId", type: "string", nullable: true, description: "业务实体标识" },
  { name: "label", type: "string", nullable: true, description: "节点展示名称" },
  { name: "subject", type: "string", nullable: true, description: "学科" },
  { name: "degree", type: "integer", nullable: true, description: "节点连接数" },
  { name: "weight", type: "integer", nullable: true, description: "排序权重" },
  { name: "year", type: "integer", nullable: true, description: "实体年份" },
  { name: "communityId", type: "integer", nullable: true, description: "社区编号" },
  { name: "sourceNodeKey", type: "string", nullable: true, description: "关系起点节点标识" },
  { name: "targetNodeKey", type: "string", nullable: true, description: "关系终点节点标识" },
  { name: "edgeType", type: "string", nullable: true, description: "关系类型" },
  { name: "edgeWeight", type: "integer", nullable: true, description: "关系权重" },
  { name: "confidence", type: "number", nullable: true, description: "关系置信度" },
  { name: "evidenceType", type: "string", nullable: true, description: "关系证据类型" }
];

const AUDIT_FIELDS: readonly DictionaryField[] = [
  { name: "source", type: "string", nullable: false, description: "受控来源表：audit_logs" },
  { name: "recordId", type: "integer", nullable: false, description: "审计记录编号，用于稳定排序核对" },
  { name: "createdAt", type: "datetime", nullable: false, description: "操作时间" },
  { name: "actorId", type: "integer", nullable: true, description: "内部操作者编号，系统操作为空" },
  { name: "actorRole", type: "string", nullable: true, description: "操作时角色" },
  { name: "action", type: "string", nullable: false, description: "操作名称" },
  { name: "targetType", type: "string", nullable: false, description: "目标类型" },
  { name: "targetId", type: "string", nullable: true, description: "目标标识" },
  { name: "outcome", type: "string", nullable: false, description: "success 或 failure" },
  { name: "requestId", type: "string", nullable: true, description: "请求关联标识" }
];

const MANUSCRIPT_FIELDS: readonly DictionaryField[] = [
  { name: "source", type: "string", nullable: false, description: "受控来源表：research_manuscripts+manuscript_revisions" },
  { name: "projectId", type: "integer", nullable: false, description: "科研项目编号" },
  { name: "manuscriptId", type: "integer", nullable: false, description: "文稿编号" },
  { name: "title", type: "string", nullable: false, description: "文稿标题" },
  { name: "status", type: "string", nullable: false, description: "文稿状态" },
  { name: "version", type: "integer", nullable: false, description: "当前版本号" },
  { name: "currentRevisionId", type: "integer", nullable: true, description: "当前修订编号" },
  { name: "currentRevisionContentHash", type: "string", nullable: true, description: "当前修订正文哈希，不含正文" },
  { name: "createdBy", type: "integer", nullable: false, description: "创建者内部编号" },
  { name: "updatedAt", type: "datetime", nullable: false, description: "最近更新时间" }
];

export const RUNTIME_EXPORT_DICTIONARY: readonly DictionaryObject[] = [
  { key: "resourceSearch", label: "统一检索元数据", scope: "已发布资源、已发布期刊/数据库导航与公开专家档案的安全元数据白名单", coverage: RUNTIME_EXPORT_SCOPE, sources: ["resources", "subject_databases", "experts"], fields: [...RESOURCE_FIELDS, EXPORT_TIME_FIELD] },
  { key: "visibleGraph", label: "可见图谱元数据", scope: "当前 active 图谱版本的节点和关系安全元数据白名单", coverage: RUNTIME_EXPORT_SCOPE, sources: ["graph_nodes", "graph_edges"], fields: [...GRAPH_FIELDS, EXPORT_TIME_FIELD] },
  { key: "auditLog", label: "审计日志元数据", scope: "操作审计的脱敏元数据白名单", coverage: RUNTIME_EXPORT_SCOPE, sources: ["audit_logs"], fields: [...AUDIT_FIELDS, EXPORT_TIME_FIELD] },
  { key: "researchManuscript", label: "科研文稿运行台账元数据", scope: "未归档文稿的版本和血缘元数据白名单，不含正文", coverage: RUNTIME_EXPORT_SCOPE, sources: ["research_manuscripts", "manuscript_revisions"], fields: [...MANUSCRIPT_FIELDS, EXPORT_TIME_FIELD] }
];

const FORBIDDEN_FIELD_PATTERN = /^(?:password(?:Hash)?|token|secret|api.?key|authorization|cookie|endpoint|email|phone|prompt|answer|content|body|metadata|storage(?:Provider|Bucket|Key)?|embedding|reasoning|ipHash)$/i;

/** 对外字典和导出 DTO 共用的敏感字段防线，避免后续扩展时误把内部列带出。 */
export function assertSafeExportKeys(value: Record<string, unknown>): void {
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_FIELD_PATTERN.test(key)) throw new Error(`runtime export contains forbidden field: ${key}`);
  }
}

function iso(value: Date | null | undefined): string | null {
  return value instanceof Date ? value.toISOString() : value == null ? null : new Date(value).toISOString();
}

function nodeKey(nodeType: string, entityId: string) {
  return `${nodeType}:${entityId}`;
}

function safeRows(rows: readonly Record<string, unknown>[]) {
  rows.forEach(assertSafeExportKeys);
  return rows;
}

export function buildRuntimeExportOutput(input: { object: z.infer<typeof exportObject>; format: z.infer<typeof exportFormat>; rows: readonly Record<string, unknown>[]; columns: readonly string[]; truncated: boolean; graphVersion?: number | null; auditSnapshotId?: number; exportedAt?: string; pagination?: { hasMore: boolean; nextPage: number | null } }) {
  if (input.rows.length > RUNTIME_EXPORT_MAX_PAGE_SIZE) throw new Error("runtime export page exceeds maximum size");
  const exportedAt = input.exportedAt ?? new Date().toISOString();
  const columns = input.columns.includes("exportedAt") ? input.columns : [...input.columns, "exportedAt"];
  const rows: Record<string, unknown>[] = safeRows(input.rows).map((row) => ({ ...row, exportedAt }));
  if (input.format === "csv") {
    return {
      schemaVersion: RUNTIME_EXPORT_SCHEMA_VERSION,
      scope: RUNTIME_EXPORT_SCOPE,
      object: input.object,
      format: "csv" as const,
      exportedAt,
      rowCount: rows.length,
      truncated: input.truncated,
      graphVersion: input.graphVersion ?? null,
      ...(input.auditSnapshotId === undefined ? {} : { auditSnapshotId: input.auditSnapshotId }),
      columns,
      ...input.pagination,
      csv: createCsv(columns, rows.map((row) => columns.map((column) => row[column])))
    };
  }
  return {
    schemaVersion: RUNTIME_EXPORT_SCHEMA_VERSION,
    scope: RUNTIME_EXPORT_SCOPE,
    object: input.object,
    format: "json" as const,
    exportedAt,
    rowCount: rows.length,
    truncated: input.truncated,
    graphVersion: input.graphVersion ?? null,
    ...(input.auditSnapshotId === undefined ? {} : { auditSnapshotId: input.auditSnapshotId }),
    columns,
    ...input.pagination,
    rows
  };
}

export type ResourceExportSortRow = Readonly<{ publishedAt: string | null; sourceKind: "resource" | "catalog"; id: number }>;

/** 资源与导航合并后仍保持确定性顺序：时间、来源类别、业务编号。 */
export function compareResourceExportRows(left: ResourceExportSortRow, right: ResourceExportSortRow): number {
  const timeDifference = (right.publishedAt ? Date.parse(right.publishedAt) : 0) - (left.publishedAt ? Date.parse(left.publishedAt) : 0);
  if (timeDifference !== 0) return timeDifference;
  if (left.sourceKind !== right.sourceKind) return left.sourceKind === "resource" ? -1 : 1;
  return right.id - left.id;
}

function exportPagination(total: number, input: z.infer<typeof exportInput>) {
  if (Math.ceil(total / input.pageSize) > RUNTIME_EXPORT_MAX_PAGE) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "导出页数超过上限，请增大 pageSize 或缩小筛选范围后从首页重新导出。" });
  }
  const hasMore = input.page * input.pageSize < total;
  return { hasMore, nextPage: hasMore ? input.page + 1 : null };
}

async function exportResourceSearch(input: z.infer<typeof exportInput>) {
  const result = await queryUnifiedResources({
    keyword: input.keyword, subject: input.subject, type: input.resourceType,
    fromYear: input.fromYear, toYear: input.toYear, sort: input.sort
  }, { page: input.page, pageSize: input.pageSize });
  const pagination = exportPagination(result.total, input);
  const rows = result.items.map((row) => ({
    sourceKind: row.sourceKind, source: row.sourceKind === "resource" ? "resources" : row.sourceKind === "catalog" ? "subject_databases" : "experts",
    id: row.id, title: row.title, subject: row.subject, resourceType: row.resourceType,
    author: row.author, sourceName: row.sourceName, url: row.url, publicationYear: row.publicationYear,
    publishedAt: iso(row.publishedAt)
  }));
  return buildRuntimeExportOutput({ object: "resourceSearch", format: input.format, rows, truncated: pagination.hasMore, pagination, columns: RESOURCE_FIELDS.map((field) => field.name) });
}

async function exportVisibleGraph(input: z.infer<typeof exportInput>) {
  if (input.page > 1 && input.graphVersion === undefined) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "图谱续页必须携带首页返回的 graphVersion，并保持相同 pageSize。" });
  }
  const columns = GRAPH_FIELDS.map((field) => field.name);
  // Bypass the shared active-version cache. Each page reads one snapshot, including during activation/cleanup.
  return db.transaction(async (tx) => {
    const active = await tx.select({ version: graphBuilds.version }).from(graphBuilds)
      .where(eq(graphBuilds.status, "active")).limit(2);
    if (active.length > 1) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "图谱存在多个 active 版本，无法确定导出范围。" });
    const version = active[0]?.version ?? null;
    if (input.graphVersion !== undefined && input.graphVersion !== version) {
      throw new TRPCError({ code: "CONFLICT", message: "图谱版本已变化，请从首页重新导出。" });
    }
    if (version === null) {
      return buildRuntimeExportOutput({ object: "visibleGraph", format: input.format, rows: [], truncated: false, graphVersion: null, columns, pagination: { hasMore: false, nextPage: null } });
    }
    const [invalidEdgeTotal] = await tx.select({ value: count() }).from(graphEdges)
      .where(and(eq(graphEdges.graphVersion, version), not(graphEdgeEndpointsExist())));
    if (Number(invalidEdgeTotal!.value) > 0) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "图谱关系引用了缺失或不同版本的节点，无法完整导出。" });
    }
    const [nodeTotal] = await tx.select({ value: count() }).from(graphNodes).where(and(eq(graphNodes.graphVersion, version), publicGraphNode()));
    const [edgeTotal] = await tx.select({ value: count() }).from(graphEdges).where(and(eq(graphEdges.graphVersion, version), publicGraphEdge()));
    const nodeCount = Number(nodeTotal!.value);
    const edgeCount = Number(edgeTotal!.value);
    const total = nodeCount + edgeCount;
    if (Math.ceil(total / input.pageSize) > RUNTIME_EXPORT_MAX_PAGE) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "图谱导出页数超过上限，请增大 pageSize 后从首页重新导出。" });
    }
    // One logical sequence: all nodes, then all stored (including reverse) edges. Edges have their own offset.
    const offset = (input.page - 1) * input.pageSize;
    const nodeRows = offset < nodeCount ? await tx.select({ id: graphNodes.id, nodeType: graphNodes.nodeType, entityId: graphNodes.entityId, label: graphNodes.label, subject: graphNodes.subject, degree: graphNodes.degree, weight: graphNodes.weight, year: graphNodes.year, communityId: graphNodes.communityId })
      .from(graphNodes).where(and(eq(graphNodes.graphVersion, version), publicGraphNode())).orderBy(desc(graphNodes.degree), asc(graphNodes.id)).limit(input.pageSize).offset(offset) : [];
    const edgeCapacity = input.pageSize - nodeRows.length;
    const edgeOffset = Math.max(0, offset - nodeCount);
    const edgeRows = edgeCapacity > 0 && edgeOffset < edgeCount ? await tx.select({ srcId: graphEdges.srcId, dstId: graphEdges.dstId, edgeType: graphEdges.edgeType, weight: graphEdges.weight, confidence: graphEdges.confidence, evidenceType: graphEdges.evidenceType })
      .from(graphEdges).where(and(eq(graphEdges.graphVersion, version), publicGraphEdge())).orderBy(asc(graphEdges.srcId), asc(graphEdges.dstId), asc(graphEdges.edgeType)).limit(edgeCapacity).offset(edgeOffset) : [];
    const endpointIds = [...new Set(edgeRows.flatMap((row) => [row.srcId, row.dstId]))];
    const endpoints = endpointIds.length ? await tx.select({ id: graphNodes.id, nodeType: graphNodes.nodeType, entityId: graphNodes.entityId })
      .from(graphNodes).where(and(eq(graphNodes.graphVersion, version), inArray(graphNodes.id, endpointIds), publicGraphNode())) : [];
    const keyById = new Map(endpoints.map((row) => [row.id, nodeKey(row.nodeType, row.entityId)]));
    if (edgeRows.some((row) => !keyById.has(row.srcId) || !keyById.has(row.dstId))) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "图谱关系引用了缺失或不同版本的节点，无法完整导出。" });
    }
    const rows = [
      ...nodeRows.map((row) => ({ source: "graph_nodes", recordType: "node", graphVersion: version, nodeKey: nodeKey(row.nodeType, row.entityId), nodeType: row.nodeType, entityId: row.entityId, label: row.label, subject: row.subject, degree: row.degree, weight: row.weight, year: row.year, communityId: row.communityId, sourceNodeKey: null, targetNodeKey: null, edgeType: null, edgeWeight: null, confidence: null, evidenceType: null })),
      ...edgeRows.map((row) => ({ source: "graph_edges", recordType: "edge", graphVersion: version, nodeKey: null, nodeType: null, entityId: null, label: null, subject: null, degree: null, weight: null, year: null, communityId: null, sourceNodeKey: keyById.get(row.srcId)!, targetNodeKey: keyById.get(row.dstId)!, edgeType: row.edgeType, edgeWeight: row.weight, confidence: Number(row.confidence), evidenceType: row.evidenceType }))
    ];
    const hasMore = offset + rows.length < total;
    return buildRuntimeExportOutput({ object: "visibleGraph", format: input.format, rows, truncated: hasMore, graphVersion: version, columns, pagination: { hasMore, nextPage: hasMore ? input.page + 1 : null } });
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function exportAuditLog(input: z.infer<typeof exportInput>) {
  if (input.page > 1 && input.auditSnapshotId === undefined) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "审计续页必须携带首页返回的 auditSnapshotId，并保持相同筛选和 pageSize。" });
  }
  const conditions: SQL[] = [];
  if (input.from) conditions.push(gte(auditLogs.createdAt, input.from));
  if (input.to) conditions.push(lt(auditLogs.createdAt, input.to));
  if (input.keyword) conditions.push(like(auditLogs.action, `%${input.keyword}%`));
  return db.transaction(async (tx) => {
    const [latest] = await tx.select({ id: auditLogs.id }).from(auditLogs).orderBy(desc(auditLogs.id)).limit(1);
    const currentMaxId = latest?.id ?? 0;
    const auditSnapshotId = input.auditSnapshotId ?? currentMaxId;
    if (auditSnapshotId > currentMaxId) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "审计快照上界无效，请从首页重新导出。" });
    }
    // Export auditing happens after this snapshot. Exclude all later IDs, even backdated inserts.
    conditions.push(lte(auditLogs.id, auditSnapshotId));
    const [total] = await tx.select({ value: count() }).from(auditLogs).where(and(...conditions));
    const pagination = exportPagination(Number(total!.value), input);
    const rows = await tx.select({ recordId: auditLogs.id, createdAt: auditLogs.createdAt, actorId: auditLogs.actorId, actorRole: auditLogs.actorRole, action: auditLogs.action, targetType: auditLogs.targetType, targetId: auditLogs.targetId, outcome: auditLogs.outcome, requestId: auditLogs.requestId })
      .from(auditLogs).where(and(...conditions)).orderBy(desc(auditLogs.createdAt), desc(auditLogs.id)).limit(input.pageSize).offset((input.page - 1) * input.pageSize);
    return buildRuntimeExportOutput({ object: "auditLog", format: input.format, rows: rows.map((row) => ({ source: "audit_logs", recordId: row.recordId, createdAt: iso(row.createdAt), actorId: row.actorId, actorRole: row.actorRole, action: row.action, targetType: row.targetType, targetId: row.targetId, outcome: row.outcome, requestId: row.requestId })), truncated: pagination.hasMore, pagination, auditSnapshotId, columns: ["source", "recordId", "createdAt", "actorId", "actorRole", "action", "targetType", "targetId", "outcome", "requestId"] });
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function exportResearchManuscript(input: z.infer<typeof exportInput>) {
  return db.transaction(async (tx) => {
    const [total] = await tx.select({ value: count() }).from(researchManuscripts).where(isNull(researchManuscripts.archivedAt));
    const pagination = exportPagination(Number(total!.value), input);
    const rows = await tx.select({ projectId: researchManuscripts.projectId, manuscriptId: researchManuscripts.id, title: researchManuscripts.title, status: researchManuscripts.status, version: researchManuscripts.version, currentRevisionId: researchManuscripts.currentRevisionId, createdBy: researchManuscripts.createdBy, updatedAt: researchManuscripts.updatedAt, revisionContentHash: manuscriptRevisions.contentHash })
      .from(researchManuscripts).leftJoin(manuscriptRevisions, and(eq(manuscriptRevisions.id, researchManuscripts.currentRevisionId), eq(manuscriptRevisions.manuscriptId, researchManuscripts.id))).where(isNull(researchManuscripts.archivedAt)).orderBy(desc(researchManuscripts.updatedAt), desc(researchManuscripts.id)).limit(input.pageSize).offset((input.page - 1) * input.pageSize);
    return buildRuntimeExportOutput({ object: "researchManuscript", format: input.format, rows: rows.map((row) => ({ source: "research_manuscripts+manuscript_revisions", projectId: row.projectId, manuscriptId: row.manuscriptId, title: row.title, status: row.status, version: row.version, currentRevisionId: row.currentRevisionId, currentRevisionContentHash: row.revisionContentHash, createdBy: row.createdBy, updatedAt: iso(row.updatedAt) })), truncated: pagination.hasMore, pagination, columns: ["source", "projectId", "manuscriptId", "title", "status", "version", "currentRevisionId", "currentRevisionContentHash", "createdBy", "updatedAt"] });
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function exportRuntimeObject(input: z.infer<typeof exportInput>) {
  switch (input.object) {
    case "resourceSearch": return exportResourceSearch(input);
    case "visibleGraph": return exportVisibleGraph(input);
    case "auditLog": return exportAuditLog(input);
    case "researchManuscript": return exportResearchManuscript(input);
  }
}

// Run after admin authorization but before input parsing so validation failures are audited too.
const auditedExportProcedure = adminProcedure.use(async ({ ctx, next, getRawInput }) => {
  const result = await next();
  if (!result.ok) {
    const parsed = exportInput.safeParse(await getRawInput().catch(() => undefined));
    const input = parsed.success ? parsed.data : undefined;
    await writeAudit({
      actor: ctx.user, context: ctx, action: "runtime.export", targetType: "runtime_export",
      targetId: input?.object, outcome: "failure", reason: result.error.code,
      after: input ? { object: input.object, format: input.format, page: input.page, pageSize: input.pageSize } : undefined
    }).catch(() => { /* Preserve the original failure if the audit database is unavailable. */ });
  }
  return result;
});

export const runtimeExportRouter = router({
  /** 数据字典是静态合同，便于甲方按字段、类型和范围进行联调。 */
  dataDictionary: adminProcedure.query(() => ({
    schemaVersion: RUNTIME_EXPORT_SCHEMA_VERSION,
    scope: RUNTIME_EXPORT_SCOPE,
    // 保留旧字段名兼容既有客户端；实际单页总行数上限为 1000，因此边最多也只能返回 1000 条。
    limits: { maxPageSize: RUNTIME_EXPORT_MAX_PAGE_SIZE, maxPage: RUNTIME_EXPORT_MAX_PAGE, perSourceLimit: RUNTIME_EXPORT_SOURCE_LIMIT, maxGraphEdgesPerPage: RUNTIME_EXPORT_MAX_PAGE_SIZE },
    resourceSorting: { modes: RESOURCE_SEARCH_SORTS, default: "recent", missingYears: { year_desc: "last", year_asc: "last" },
      ties: ["publishedAt_desc", "sourceKind_desc", "id_desc"], appliesTo: "resourceSearch" },
    graphPagination: { order: "nodes_then_edges", continuation: ["graphVersion", "pageSize"], termination: "hasMore=false; nextPage=null", versionMismatch: "CONFLICT" },
    auditPagination: { continuation: ["auditSnapshotId", "pageSize", "from", "to", "keyword"], termination: "hasMore=false; nextPage=null", missingSnapshot: "PRECONDITION_FAILED" },
    generatedAt: new Date().toISOString(),
    objects: RUNTIME_EXPORT_DICTIONARY
  })),

  export: auditedExportProcedure.input(exportInput).query(async ({ input, ctx }) => {
    const result = await exportRuntimeObject(input);
    await writeAudit({
      actor: ctx.user,
      context: ctx,
      action: "runtime.export",
      targetType: "runtime_export",
      targetId: input.object,
      after: { object: input.object, format: input.format, page: input.page, pageSize: input.pageSize, rowCount: result?.rowCount ?? 0, truncated: result?.truncated ?? false }
    });
    return result;
  }),

  /**
   * 通用对接适配：目标地址、认证和字段映射只从服务端环境读取。
   * 默认 dryRun，便于在本地用合成数据生成可供联调的标准信封。
   */
  dispatch: adminProcedure.input(integrationInput).mutation(async ({ input, ctx }) => {
    const { dryRun, idempotencyKey, ...exportInputValue } = input;
    const requestId = ctx.requestId ?? `runtime-${Date.now()}`;
    try {
      const payload = await exportRuntimeObject(exportInputValue);
      const result = await dispatchRuntimeExport({
        payload: payload as RuntimeIntegrationPayload,
        requestId,
        idempotencyKey,
        dryRun
      });
      await writeAudit({
        actor: ctx.user,
        context: ctx,
        action: "runtime.integration.dispatch",
        targetType: "runtime_export",
        targetId: input.object,
        after: {
          object: input.object,
          format: input.format,
          dryRun,
          status: result.status,
          rowCount: payload.rowCount,
          payloadBytes: result.payloadBytes,
          mappedFieldCount: result.mappedFieldCount
        }
      });
      return result;
    } catch (error) {
      await writeAudit({
        actor: ctx.user,
        context: ctx,
        action: "runtime.integration.dispatch",
        targetType: "runtime_export",
        targetId: input.object,
        outcome: "failure",
        reason: error instanceof RuntimeIntegrationError ? error.code : "INTERNAL_SERVER_ERROR",
        after: { object: input.object, format: input.format, dryRun }
      }).catch(() => undefined);
      if (error instanceof RuntimeIntegrationError) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
      }
      throw error;
    }
  })
});

export type RuntimeExportInput = z.input<typeof exportInput>;
