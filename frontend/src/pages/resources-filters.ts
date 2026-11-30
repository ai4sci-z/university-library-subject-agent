import { resourceTypes } from "../lib/constants";

export const catalogTypes = [
  { value: "database", label: "数据库" },
  { value: "journal", label: "期刊" },
  { value: "repository", label: "知识仓储" },
  { value: "platform", label: "平台导航" },
  { value: "expert", label: "专家学者" }
] as const;

export const resourceSortOptions = [
  { value: "recent", label: "默认排序" },
  { value: "year_desc", label: "发表年份从新到旧" },
  { value: "year_asc", label: "发表年份从旧到新" }
] as const;

export type ResourceSort = typeof resourceSortOptions[number]["value"];

type ResourceType = typeof resourceTypes[number]["value"] | typeof catalogTypes[number]["value"] | "news" | "全部类型";
export interface ResourcesFilters {
  scope: "resources" | "all";
  sort: ResourceSort;
  subject: string;
  type: ResourceType;
  keyword: string;
  page: number;
  fromYear: string;
  toYear: string;
}

export function resourceTypeOptions(scope: ResourcesFilters["scope"]): Array<{ value: ResourceType; label: string }> {
  return [{ value: "全部类型", label: "全部类型" }, ...resourceTypes, ...(scope === "all" ? catalogTypes : [])];
}

export function readResourcesFilters(params: URLSearchParams): ResourcesFilters {
  const scope = params.get("scope") === "all" ? "all" : "resources";
  const type = params.get("type") ?? "全部类型";
  const page = Number(params.get("page") ?? 1);
  const sort = params.get("sort");
  return {
    scope,
    sort: scope === "all" && (sort === "year_desc" || sort === "year_asc") ? sort : "recent",
    subject: params.get("subject") || "全部学科",
    type: type === "news" || resourceTypeOptions(scope).some((option) => option.value === type) ? type as ResourceType : "全部类型",
    keyword: params.get("keyword") ?? "",
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
    fromYear: scope === "all" ? params.get("fromYear") ?? "" : "",
    toYear: scope === "all" ? params.get("toYear") ?? "" : ""
  };
}

export function validateResourceYears(fromYear: string, toYear: string): string | undefined {
  for (const year of [fromYear, toYear]) {
    if (year && (!/^\d{4}$/.test(year) || Number(year) < 1000 || Number(year) > 2100)) {
      return "年份须为 1000 至 2100 之间的四位整数。";
    }
  }
  if (fromYear && toYear && Number(fromYear) > Number(toYear)) return "结束年份不能早于开始年份。";
}

export function resourcesRequestFilters(filters: ResourcesFilters) {
  const error = validateResourceYears(filters.fromYear, filters.toYear);
  if (error) throw new Error(error);
  return {
    keyword: filters.keyword || undefined,
    subject: filters.subject,
    type: filters.type,
    ...(filters.scope === "all" ? {
      ...(filters.sort !== "recent" ? { sort: filters.sort } : {}),
      fromYear: filters.fromYear ? Number(filters.fromYear) : undefined,
      toYear: filters.toYear ? Number(filters.toYear) : undefined
    } : {})
  };
}

export function updateResourcesParams(current: ResourcesFilters, next: Partial<ResourcesFilters>): URLSearchParams {
  const merged = { ...current, page: 1, ...next };
  // Reuse URL parsing so unified-only filters cannot leak into resources.list.
  const filters = readResourcesFilters(new URLSearchParams(Object.entries(merged).map(([key, value]) => [key, String(value)])));
  const params = new URLSearchParams({ subject: filters.subject, type: filters.type });
  if (filters.scope === "all") params.set("scope", "all");
  if (filters.sort !== "recent") params.set("sort", filters.sort);
  if (filters.keyword) params.set("keyword", filters.keyword);
  if (filters.fromYear) params.set("fromYear", filters.fromYear);
  if (filters.toYear) params.set("toYear", filters.toYear);
  if (filters.page > 1) params.set("page", String(filters.page));
  return params;
}

export function sortOfflineResources<T extends { year: number | null }>(items: readonly T[], sort: ResourceSort): T[] {
  const result = [...items];
  if (sort === "recent") return result;
  // Preview has no database dates/source IDs; ties retain the existing array order.
  return result.sort((left, right) => {
    if (left.year === null) return right.year === null ? 0 : 1;
    if (right.year === null) return -1;
    return sort === "year_desc" ? right.year - left.year : left.year - right.year;
  });
}
