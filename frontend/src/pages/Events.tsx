import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, CalendarDays, MapPin, Users } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { FilterLine } from "@/components/common/FilterLine";
import { Pagination } from "@/components/common/Pagination";
import { api, canUseApi } from "@/lib/api";
import { eventTypeValues, mapDatabaseEvent } from "@/lib/apiMappers";
import { subjects } from "@/lib/constants";
import { events } from "@/mock/events";

const eventTypes = ["全部活动", "学术会议", "学术竞赛", "学术沙龙", "学术论坛", "学术研讨会", "工作坊"] as const;

export function Events() {
  const [params, setParams] = useSearchParams();
  // 服务器端分页：每页只取 10 条，数据量增长不影响加载速度
  const PAGE_SIZE = 10;
  const page = Math.max(1, Number(params.get("page") ?? 1));
  function goPage(nextPage: number) {
    const query = new URLSearchParams(params);
    if (nextPage > 1) query.set("page", String(nextPage)); else query.delete("page");
    setParams(query);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  const requestedType = params.get("type") ?? "全部活动";
  const requestedSubject = params.get("subject") ?? "全部学科";
  const type = eventTypes.includes(requestedType as (typeof eventTypes)[number]) ? requestedType : "全部活动";
  const subject = subjects.includes(requestedSubject as (typeof subjects)[number]) ? requestedSubject : "全部学科";
  const databaseQuery = useQuery({
    queryKey: ["events", type, subject, page],
    queryFn: () => api.events.list.query({
      type: type === "全部活动" ? undefined : eventTypeValues[type as keyof typeof eventTypeValues],
      subject,
      page,
      pageSize: PAGE_SIZE
    }),
    enabled: canUseApi(),
    retry: 1
  });

  const list = useMemo(
    () => {
      const localItems = events.filter(
        (item) =>
          (type === "全部活动" || item.type === type) &&
          (subject === "全部学科" || item.subject === subject)
      );
      const databaseItems = databaseQuery.data?.items.map(mapDatabaseEvent) ?? [];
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
      <section className="simple-hero">
        <div className="container">
          <span>ACADEMIC EVENTS</span>
          <h1>学术活动报名</h1>
          <p>汇聚学术会议、竞赛、沙龙、论坛与研讨会</p>
        </div>
      </section>
      <section className="container page-content public-filter-page">
        <div className="filter-box compact">
          <FilterLine title="活动类型" values={eventTypes} active={type} onChange={(value) => updateFilters(value, subject)} />
          <FilterLine title="学科领域" values={["全部学科", ...subjects]} active={subject} onChange={(value) => updateFilters(type, value)} />
        </div>
        <div className="result-bar">
          <b>{type} · {subject}</b>
          <span>共 {total} 场</span>
        </div>
        <div className="event-list">
          {list.map((item, index) => (
            <article key={item.id}>
              <div className={`event-image event-${index % 4}`}>{item.type}</div>
              <div className="event-main">
                <div className="event-badges"><span className="chip blue">{item.status}</span><span className="chip">{item.subject}</span></div>
                <h3>{item.title}</h3>
                <p>{item.summary}</p>
                <div className="event-meta">
                  <span><CalendarDays aria-hidden="true" />{item.date}</span>
                  <span><MapPin aria-hidden="true" />{item.location}</span>
                  <span><Users aria-hidden="true" />已报名 {item.attendees} 人</span>
                </div>
              </div>
              <Link className="btn primary enroll" to={`/events/${item.id}`}>查看详情<ArrowRight aria-hidden="true" /></Link>
            </article>
          ))}
          {list.length === 0 ? <div className="empty-state">暂无匹配活动，可以调整活动类型或学科领域。</div> : null}
        </div>
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} onChange={goPage} /></section>
    </>
  );
}
