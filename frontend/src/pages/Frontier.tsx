import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { FilterLine } from "@/components/common/FilterLine";
import { Pagination } from "@/components/common/Pagination";
import { api, canUseApi } from "@/lib/api";
import { frontierTypeValues, mapDatabaseFrontier } from "@/lib/apiMappers";
import { subjects } from "@/lib/constants";
import { frontierItems, frontierTypes } from "@/mock/frontier";

export function Frontier() {
  const [params, setParams] = useSearchParams();
  // 服务器端分页：每页只取 12 条，数据量增长不影响加载速度
  const PAGE_SIZE = 12;
  const page = Math.max(1, Number(params.get("page") ?? 1));
  function goPage(nextPage: number) {
    const query = new URLSearchParams(params);
    if (nextPage > 1) query.set("page", String(nextPage)); else query.delete("page");
    setParams(query);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  const requestedType = params.get("type") ?? "全部";
  const requestedSubject = params.get("subject") ?? "全部学科";
  const type = frontierTypes.includes(requestedType as (typeof frontierTypes)[number]) ? requestedType : "全部";
  const subject = subjects.includes(requestedSubject as (typeof subjects)[number]) ? requestedSubject : "全部学科";
  const databaseQuery = useQuery({
    queryKey: ["frontier", type, subject, page],
    queryFn: () => api.frontier.list.query({
      type: type === "全部" ? undefined : frontierTypeValues[type as keyof typeof frontierTypeValues],
      subject,
      page,
      pageSize: PAGE_SIZE
    }),
    enabled: canUseApi(),
    retry: 1
  });
  const list = useMemo(
    () => {
      const localItems = frontierItems.filter(
        (item) =>
          (type === "全部" || item.type === type) &&
          (subject === "全部学科" || item.subject === subject)
      );
      const databaseItems = databaseQuery.data?.items.map(mapDatabaseFrontier) ?? [];
      // 在线时只展示数据库真实数据，静态清单仅供离线单文件预览
      return canUseApi() ? databaseItems : localItems;
    },
    [type, subject, databaseQuery.data]
  );
  const total = canUseApi() ? (databaseQuery.data?.total ?? 0) : list.length;

  const updateFilters = (nextType: string, nextSubject: string) => {
    setParams({ type: nextType, subject: nextSubject });
  };

  return (
    <>
      <section className="page-banner frontier-banner">
        <div className="container">
          <span>ACADEMIC FRONTIER</span>
          <h1>学科前沿动态</h1>
          <p>追踪最新会议、研究报告、行业新闻与标准趋势</p>
        </div>
      </section>
      <section className="container page-content public-filter-page">
        <div className="filter-box compact">
          <FilterLine title="动态类型" values={frontierTypes} active={type} onChange={(value) => updateFilters(value, subject)} />
          <FilterLine title="学科领域" values={["全部学科", ...subjects]} active={subject} onChange={(value) => updateFilters(type, value)} />
        </div>
        <div className="result-bar">
          <b>{type === "全部" ? "全部动态" : type} · {subject}</b>
          <span>共 {total} 条</span>
        </div>
        <div className="frontier-grid">
          {list.slice(0, 18).map((item, index) => (
            <article key={item.id}>
              <div className={`frontier-image fi-${index % 6}`}><i>HOT</i>{item.type.toUpperCase()}</div>
              <div>
                <span className="chip blue">{item.type}</span><span className="chip">{item.subject}</span>
                <h3>{item.title}</h3>
                <p>{item.summary}</p>
                <div className="frontier-card-foot"><small>{item.date} · {item.source}</small><Link to={`/frontier/${item.id}`}>查看详情 →</Link></div>
              </div>
            </article>
          ))}
          {list.length === 0 ? <div className="empty-state">暂无匹配动态，可以调整动态类型或学科领域。</div> : null}
        </div>
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} onChange={goPage} /></section>
    </>
  );
}
