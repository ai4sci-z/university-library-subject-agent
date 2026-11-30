import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { FilterLine } from "@/components/common/FilterLine";
import { Pagination } from "@/components/common/Pagination";
import { api, canUseApi } from "@/lib/api";
import { resources, type ResourceItem } from "@/mock/resources";
import { resourceTypes, subjects, type Subject } from "@/lib/constants";
import {
  catalogTypes, readResourcesFilters, resourceSortOptions, resourceTypeOptions, resourcesRequestFilters, sortOfflineResources,
  updateResourcesParams, validateResourceYears, type ResourcesFilters
} from "./resources-filters";
import "@/styles/resources-search.css";

type ResourceCardItem = Omit<ResourceItem, "year"> & { year: number | null; catalogType?: string; sourceName?: string | null };
type ExportFormat = "csv" | "json";

function cardTypeLabel(item: ResourceCardItem) {
  if (item.catalogType) return catalogTypes.find((option) => option.value === item.catalogType)?.label ?? "导航入口";
  return resourceTypes.find((option) => option.value === item.type)?.label ?? item.type;
}

function toResourceItem(item: Awaited<ReturnType<typeof api.resources.list.query>>["items"][number]): ResourceCardItem {
  const subject = subjects.includes(item.subject as Subject) ? item.subject as Subject : "交叉学科";
  const tags = Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === "string") : [];
  return {
    id: `db-resource-${item.id}`,
    title: item.title,
    author: item.author ?? item.sourceName ?? "高校图书馆学科服务团队",
    sourceName: item.sourceName,
    type: item.resourceType === "news" ? "frontier" : item.resourceType,
    subject,
    description: item.description ?? "暂无摘要",
    year: item.publicationYear ?? new Date(item.createdAt).getFullYear(),
    citations: item.citations,
    tags: tags.length ? tags : [subject, "数据库资源"]
  };
}

function ResourcesSearchForm({ filters, onApply, onYearError }: {
  filters: ResourcesFilters;
  onApply: (next: Partial<ResourcesFilters>) => void;
  onYearError: (error: string | undefined) => void;
}) {
  const [keyword, setKeyword] = useState(filters.keyword);
  const [fromYear, setFromYear] = useState(filters.fromYear);
  const [toYear, setToYear] = useState(filters.toYear);
  const error = validateResourceYears(fromYear, toYear);
  useEffect(() => {
    onYearError(error);
  }, [error, onYearError]);
  return <form noValidate onSubmit={(event) => {
    event.preventDefault();
    if (!error) onApply({ keyword: keyword.trim(), fromYear, toYear });
  }}>
    <div className="search-row">
      <input value={keyword} onChange={(event) => setKeyword(event.target.value)} aria-label="搜索资源标题、作者或关键词" placeholder="搜索资源标题、作者或关键词" />
      <button className="btn primary" type="submit">搜索</button>
    </div>
    {filters.scope === "all" ? <>
      <div className="resources-year-range" role="group" aria-label="发表年份">
        <b>发表年份</b>
        <label htmlFor="resources-from-year">开始年份<input id="resources-from-year" inputMode="numeric" value={fromYear} placeholder="不限" aria-invalid={Boolean(error)} aria-describedby={error ? "resources-year-error" : undefined} onChange={(event) => setFromYear(event.target.value)} /></label>
        <label htmlFor="resources-to-year">结束年份<input id="resources-to-year" inputMode="numeric" value={toYear} placeholder="不限" aria-invalid={Boolean(error)} aria-describedby={error ? "resources-year-error" : undefined} onChange={(event) => setToYear(event.target.value)} /></label>
        <button className="detail-link" type="button" disabled={!fromYear && !toYear && !filters.fromYear && !filters.toYear} onClick={() => {
          setFromYear(""); setToYear("");
          onApply({ fromYear: "", toYear: "" });
        }}>清除年份</button>
      </div>
      {error ? <p id="resources-year-error" className="resources-year-error" role="alert">{error}</p> : null}
    </> : null}
  </form>;
}

export function Resources() {
  const [params, setParams] = useSearchParams();
  const filters = readResourcesFilters(params);
  const { subject, type, scope: searchScope, sort, keyword, page, fromYear, toYear } = filters;
  const yearError = validateResourceYears(fromYear, toYear);
  // 服务器端分页与搜索：浏览器每次只取当前页，数据量到十万级也不会变慢或漏数据
  const PAGE_SIZE = 18;
  const [exportState, setExportState] = useState<"idle" | "pending" | "error">("idle");
  const [exportFormat, setExportFormat] = useState<ExportFormat>("csv");
  const [draftYearError, setDraftYearError] = useState<string>();
  const databaseQuery = useQuery({
    queryKey: ["resources", subject, type, keyword, page],
    queryFn: () => api.resources.list.query({ ...resourcesRequestFilters(filters), page, pageSize: PAGE_SIZE }),
    enabled: canUseApi() && searchScope === "resources",
    retry: 1,
    staleTime: 30_000
  });
  const unifiedQuery = useQuery({
    queryKey: ["resources-unified", subject, type, keyword, page, fromYear, toYear, sort],
    queryFn: () => api.resources.unifiedSearch.query({ ...resourcesRequestFilters(filters), page, pageSize: PAGE_SIZE }),
    enabled: canUseApi() && searchScope === "all" && !yearError,
    retry: 1,
    staleTime: 30_000
  });
  const activeQuery = searchScope === "all" ? unifiedQuery : databaseQuery;
  const resultState = yearError || (searchScope === "all" && draftYearError) ? "invalid"
    : canUseApi() && (activeQuery.isPending || activeQuery.isFetching) ? "pending"
    : canUseApi() && activeQuery.isError ? "error" : "ready";
  const canExport = canUseApi() && resultState === "ready" && exportState !== "pending";
  function updateParams(next: Partial<ResourcesFilters>) {
    setParams(updateResourcesParams(filters, next));
  }
  const databaseItems = databaseQuery.data?.items.map(toResourceItem) ?? [];
  const unifiedItems = unifiedQuery.data?.items.map((item, index) => {
    const subjectValue = subjects.includes(item.subject as Subject) ? item.subject as Subject : "交叉学科";
    const typeValue = item.resourceType === "database" || item.resourceType === "journal" || item.resourceType === "repository" || item.resourceType === "platform" || item.resourceType === "expert"
      ? "reference" : item.resourceType === "news" ? "frontier" : item.resourceType;
    return {
      id: item.detailPath,
      title: item.title,
      author: item.author?.trim() || "作者 / 机构未提供",
      sourceName: item.sourceName,
      type: typeValue,
      catalogType: item.sourceKind === "catalog" || item.sourceKind === "expert" ? item.resourceType : undefined,
      subject: subjectValue,
      description: item.sourceKind === "catalog" ? "期刊与数据库导航入口，来源信息可追溯。" : item.sourceKind === "expert" ? "公开专家学者档案，来源信息可追溯。" : "已发布学科资源，提供站内详情与官方入口。",
      year: item.publicationYear,
      citations: item.citations ?? 0,
      tags: [subjectValue, item.sourceKind === "catalog" ? "导航" : item.sourceKind === "expert" ? "专家" : "资源", String(index + 1)]
    } satisfies ResourceCardItem;
  }) ?? [];
  // 在线时只展示数据库真实资源，静态清单仅作为离线单文件预览的兜底
  const offlineList = sortOfflineResources(resources.filter((item) => !yearError && (subject === "全部学科" || item.subject === subject) && (type === "全部类型" || item.type === type) && (!fromYear || item.year >= Number(fromYear)) && (!toYear || item.year <= Number(toYear)) && `${item.title}${item.author}${item.tags.join("")}`.includes(keyword)), sort);
  const list: ResourceCardItem[] = resultState !== "ready" ? [] : canUseApi() ? (searchScope === "all" ? unifiedItems : databaseItems) : offlineList.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const total = resultState !== "ready" ? undefined : canUseApi() ? activeQuery.data?.total : offlineList.length;
  const typeOptions = resourceTypeOptions(searchScope);
  const label = typeOptions.find((item) => item.value === (type === "news" ? "frontier" : type))?.label ?? "全部类型";
  const exportResources = async () => {
    if (!canExport) return;
    setExportState("pending");
    try {
      const request = {
        scope: searchScope,
        ...resourcesRequestFilters(filters),
        format: exportFormat
      };
      const exported = await api.resources.export.query(request);
      const url = URL.createObjectURL(new Blob([exported], {
        type: exportFormat === "json" ? "application/json;charset=utf-8" : "text/csv;charset=utf-8"
      }));
      const anchor = document.createElement("a");
      anchor.href = url;
      const basename = searchScope === "all" ? "subject-unified-resources" : "subject-resources";
      anchor.download = `${basename}.${exportFormat}`;
      document.body.append(anchor);
      try { anchor.click(); }
      finally {
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setExportState("idle");
    } catch {
      setExportState("error");
    }
  };
  return <><section className="page-banner"><div className="container"><span>SUBJECT RESOURCES</span><h1>学科资源检索</h1><p>聚合论文、教材、学术著作、网课视频与前沿动态</p></div></section>
    <section className="container page-content public-filter-page resources-page">
      <div className="filter-box">
        <ResourcesSearchForm key={params.toString()} filters={filters} onApply={updateParams} onYearError={setDraftYearError} />
        <FilterLine title="资源类型" values={typeOptions.map((item) => item.label)} active={label} onChange={(nextLabel) => updateParams({ type: typeOptions.find((item) => item.label === nextLabel)?.value ?? "全部类型" })} />
        <FilterLine title="学科领域" values={["全部学科", ...subjects]} active={subject} onChange={(nextSubject) => updateParams({ subject: nextSubject })} />
      </div>
      <div className={`result-bar${searchScope === "all" ? " resources-unified-result-bar" : ""}`}><b>{searchScope === "all" ? "统一检索" : label} · {subject}</b><span>
        {searchScope === "all" ? <select className="resources-sort" aria-label="排序方式" value={sort} disabled={Boolean(yearError || draftYearError)} onChange={(event) => {
          const nextSort = resourceSortOptions.find((option) => option.value === event.target.value)?.value ?? "recent";
          updateParams({ sort: nextSort });
        }}>{resourceSortOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> : null}
        <button type="button" className="detail-link" onClick={() => updateParams({ scope: searchScope === "all" ? "resources" : "all" })}>{searchScope === "all" ? "仅看学科资源" : "统一检索资源与导航"}</button>{total !== undefined ? <> · 共找到 {total} 条 </> : " "}
        <span className="resources-export-controls">
          <label className="resources-export-format">导出格式<select aria-label="导出格式" value={exportFormat} disabled={!canExport} onChange={(event) => setExportFormat(event.target.value === "json" ? "json" : "csv")}><option value="csv">CSV</option><option value="json">JSON</option></select></label>
          <button type="button" className="detail-link" onClick={exportResources} disabled={!canExport}>{exportState === "pending" ? "正在导出…" : `导出 ${exportFormat.toUpperCase()}`}</button>
        </span>
        {exportState === "error" && resultState === "ready" ? <span role="alert"> · 导出失败，请缩小筛选范围后重试。</span> : null}
      </span></div>
      <div className="resource-grid">{list.map((item, index) => <article key={item.id} className="resource-card">
        <div className={`cover cover-${index % 4}`}><span>{item.tags[1]?.slice(0, 4) ?? item.subject}</span><i>{cardTypeLabel(item)}</i></div>
        <div className="resource-body"><div><span className="chip green">{item.subject}</span><span className="chip">{cardTypeLabel(item)}</span></div>
          <h3>{item.title}</h3><p>{item.author}</p>
          {canUseApi() ? <p className="resource-source"><span>来源：</span>{item.sourceName?.trim() || "未提供"}</p> : null}
          <div className="card-meta"><span>{item.year ?? "年份未提供"}</span><span>{item.tags[1] === "导航" ? "来源导航" : `引用 ${item.citations}`}</span><Link className="detail-link" to={item.id.startsWith("/") ? item.id : `/resources/${item.id}`}>详情</Link></div>
        </div>
      </article>)}{resultState === "invalid" ? <div className="empty-state resources-search-state" role="status">请修正年份范围后重新检索。</div>
        : resultState === "pending" ? <div className="empty-state resources-search-state" role="status">正在检索资源…</div>
        : resultState === "error" ? <div className="empty-state resources-search-state" role="alert">资源检索失败，请稍后重试。 <button type="button" className="outline-btn" onClick={() => { void activeQuery.refetch(); }}>重新检索</button></div>
        : total === 0 ? <div className="empty-state resources-search-state">暂无匹配资源，可以换一个资源类型、学科或关键词。</div> : null}</div>
      {total !== undefined ? <Pagination page={page} pageSize={PAGE_SIZE} total={total} onChange={(nextPage) => { updateParams({ page: nextPage }); window.scrollTo({ top: 0, behavior: "smooth" }); }} /> : null}
    </section></>;
}
