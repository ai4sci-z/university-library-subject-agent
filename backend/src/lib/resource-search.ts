import { and, asc, count, desc, eq, gte, like, lt, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db/client.js";
import { experts, resources, subjectDatabases } from "../db/schema.js";

type UnifiedResourceType = typeof resources.$inferSelect.resourceType | typeof subjectDatabases.$inferSelect.databaseType | "expert";

export const RESOURCE_SEARCH_SORTS = ["recent", "year_desc", "year_asc"] as const;
export type ResourceSearchSort = typeof RESOURCE_SEARCH_SORTS[number];

export interface ResourceSearchFilters {
  keyword?: string;
  subject?: string;
  type?: string;
  fromYear?: number;
  toYear?: number;
  sort?: ResourceSearchSort;
}

export function resourceSearchConditions(input: ResourceSearchFilters) {
  const resourceConditions: SQL[] = [eq(resources.status, "published")];
  const catalogConditions: SQL[] = [eq(subjectDatabases.status, "published")];
  const expertConditions: SQL[] = [eq(experts.isActive, true)];
  if (input.subject && input.subject !== "全部学科") {
    resourceConditions.push(eq(resources.subject, input.subject));
    catalogConditions.push(eq(subjectDatabases.subject, input.subject));
    expertConditions.push(eq(experts.subject, input.subject));
  }
  if (input.keyword) {
    const keyword = `%${input.keyword}%`;
    resourceConditions.push(or(like(resources.title, keyword), like(resources.author, keyword),
      like(resources.description, keyword), like(resources.sourceName, keyword))!);
    catalogConditions.push(or(like(subjectDatabases.name, keyword), like(subjectDatabases.englishName, keyword),
      like(subjectDatabases.issn, keyword), like(subjectDatabases.publisher, keyword),
      like(subjectDatabases.description, keyword), like(subjectDatabases.metadataSourceName, keyword))!);
    expertConditions.push(or(like(experts.name, keyword), like(experts.institution, keyword), like(experts.bio, keyword), like(experts.profileSourceName, keyword))!);
  }
  if (input.type && input.type !== "全部类型") {
    if (resources.resourceType.enumValues.includes(input.type as typeof resources.$inferSelect.resourceType)) {
      resourceConditions.push(eq(resources.resourceType, input.type as typeof resources.$inferSelect.resourceType));
      catalogConditions.push(eq(subjectDatabases.id, -1));
      expertConditions.push(eq(experts.id, -1));
    } else if (input.type === "expert") {
      resourceConditions.push(eq(resources.id, -1));
      catalogConditions.push(eq(subjectDatabases.id, -1));
    } else {
      resourceConditions.push(eq(resources.id, -1));
      catalogConditions.push(eq(subjectDatabases.databaseType, input.type as typeof subjectDatabases.$inferSelect.databaseType));
      expertConditions.push(eq(experts.id, -1));
    }
  }
  if (input.fromYear !== undefined) {
    resourceConditions.push(gte(resources.publicationYear, input.fromYear));
    catalogConditions.push(gte(subjectDatabases.latestIssuePublishedAt, new Date(Date.UTC(input.fromYear, 0, 1))));
    expertConditions.push(eq(experts.id, -1));
  }
  if (input.toYear !== undefined) {
    resourceConditions.push(lt(resources.publicationYear, input.toYear + 1));
    catalogConditions.push(lt(subjectDatabases.latestIssuePublishedAt, new Date(Date.UTC(input.toYear + 1, 0, 1))));
    expertConditions.push(eq(experts.id, -1));
  }
  return { resourceConditions, catalogConditions, expertConditions };
}

export async function queryUnifiedResources(input: ResourceSearchFilters, pagination: { page: number; pageSize: number }) {
  const { resourceConditions, catalogConditions, expertConditions } = resourceSearchConditions(input);
  // Count and page share one snapshot. UNION applies pagination to the combined
  // dataset in MySQL, so a large single source cannot be silently truncated.
  return db.transaction(async (tx) => {
    const [resourceTotal] = await tx.select({ value: count() }).from(resources).where(and(...resourceConditions));
    const [catalogTotal] = await tx.select({ value: count() }).from(subjectDatabases).where(and(...catalogConditions));
    const [expertTotal] = await tx.select({ value: count() }).from(experts).where(and(...expertConditions));
    const resourceQuery = tx.select({
      sourceKind: sql<"resource" | "catalog" | "expert">`'resource'`.as("sourceKind"),
      id: resources.id, title: resources.title, subject: sql<string | null>`${resources.subject}`.as("subject"),
      resourceType: sql<UnifiedResourceType>`${resources.resourceType}`.as("resourceType"), author: resources.author,
      sourceName: resources.sourceName, url: resources.url, publicationYear: resources.publicationYear,
      citations: sql<number | null>`${resources.citations}`.as("citations"),
      publishedAt: resources.createdAt
    }).from(resources).where(and(...resourceConditions));
    const catalogQuery = tx.select({
      sourceKind: sql<"resource" | "catalog" | "expert">`'catalog'`.as("sourceKind"),
      id: subjectDatabases.id, title: subjectDatabases.name, subject: subjectDatabases.subject,
      resourceType: sql<UnifiedResourceType>`${subjectDatabases.databaseType}`.as("resourceType"), author: subjectDatabases.publisher,
      sourceName: subjectDatabases.metadataSourceName, url: subjectDatabases.url,
      publicationYear: sql<number | null>`YEAR(${subjectDatabases.latestIssuePublishedAt})`.as("publicationYear"),
      citations: sql<number | null>`NULL`.as("citations"),
      publishedAt: subjectDatabases.updatedAt
    }).from(subjectDatabases).where(and(...catalogConditions));
    const expertQuery = tx.select({
      sourceKind: sql<"expert">`'expert'`.as("sourceKind"),
      id: experts.id, title: experts.name, subject: experts.subject,
      resourceType: sql<"expert">`'expert'`.as("resourceType"), author: experts.title,
      sourceName: experts.institution, url: experts.academicHomepageUrl,
      publicationYear: sql<number | null>`NULL`.as("publicationYear"),
      citations: sql<number | null>`NULL`.as("citations"), publishedAt: experts.createdAt
    }).from(experts).where(and(...expertConditions));
    const items = await resourceQuery.unionAll(catalogQuery).unionAll(expertQuery)
      .orderBy((fields) => {
        const stableOrder = [desc(fields.publishedAt), desc(fields.sourceKind), desc(fields.id)];
        if (input.sort !== "year_desc" && input.sort !== "year_asc") return stableOrder;
        // Keep missing years last in either direction, before applying the same stable ties.
        return [sql`${fields.publicationYear} is null`,
          input.sort === "year_asc" ? asc(fields.publicationYear) : desc(fields.publicationYear), ...stableOrder];
      })
      .limit(pagination.pageSize).offset((pagination.page - 1) * pagination.pageSize);
    const sources = { resources: Number(resourceTotal?.value ?? 0), catalogs: Number(catalogTotal?.value ?? 0), experts: Number(expertTotal?.value ?? 0) };
    return { items, total: sources.resources + sources.catalogs + sources.experts, sources, truncated: false as const };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
