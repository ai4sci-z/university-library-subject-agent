import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { ExpertAvatar } from "@/components/common/ExpertAvatar";
import { Pagination } from "@/components/common/Pagination";
import { api, canUseApi } from "@/lib/api";
import { mapDatabaseExpert } from "@/lib/apiMappers";
import { subjects } from "@/lib/constants";
import { experts } from "@/mock/experts";

function metric(label: string, value: number | undefined) {
  return `${label} ${typeof value === "number" ? value : "未提供"}`;
}

export function Experts() {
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
  const requestedSubject = params.get("subject") ?? "全部学科";
  const subject = subjects.includes(requestedSubject as (typeof subjects)[number]) ? requestedSubject : "全部学科";
  const [keyword, setKeyword] = useState("");
  const databaseQuery = useQuery({
    queryKey: ["experts", subject, keyword, page],
    queryFn: () => api.experts.list.query({ subject, keyword: keyword || undefined, page, pageSize: PAGE_SIZE }),
    enabled: canUseApi(),
    retry: 1
  });
  const list = useMemo(
    () => {
      const localItems = experts.filter(
        (item) =>
          (subject === "全部学科" || item.subject === subject) &&
          `${item.name}${item.institution}${item.researchAreas.join("")}`.includes(keyword)
      );
      const databaseItems = databaseQuery.data?.items.map(mapDatabaseExpert) ?? [];
      // 在线时只展示数据库真实数据，静态清单仅供离线单文件预览
      return canUseApi() ? databaseItems : localItems;
    },
    [subject, keyword, databaseQuery.data]
  );
  const total = canUseApi() ? (databaseQuery.data?.total ?? 0) : list.length;
  return (
    <>
      <section className="simple-hero">
        <div className="container">
          <span>EXPERTS</span>
          <h1>专家学者</h1>
          <p>汇聚各学科领域专家，连接学术指导与研究合作</p>
          <div className="hero-search">
            <input value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="搜索专家、机构或研究方向" />
            <button type="button">搜索</button>
          </div>
        </div>
      </section>
      <section className="container page-content public-filter-page">
        <div className="subject-tabs expert-tabs">
          {["全部学科", ...subjects].map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={subject === item}
              onClick={() => setParams({ subject: item })}
              className={subject === item ? "active" : ""}
            >
              {item}
            </button>
          ))}
        </div>
        <div className="result-bar">
          <b>{subject} · 专家学者</b>
          <span>共 {total} 位</span>
        </div>
        <div className="expert-grid">
          {list.map((item, index) => (
            <article key={item.id} className="expert-card">
              <div className="expert-top">
                <ExpertAvatar name={item.name} avatarUrl={item.avatarUrl} className={`ep-${index % 4}`} />
                <div className="expert-identity">
                  <h3>{item.name} {item.residencyStatus === "bound" ? <span className="expert-residency-mark" aria-label="已入驻专家">已入驻</span> : null}</h3>
                  <p>{item.title}</p>
                  <small className="expert-institution">{item.institution}</small>
                  <small className={`expert-residency expert-residency-${item.residencyStatus}`}>{item.residencyStatus === "bound" ? "可在平台联系" : item.residencyStatus === "claimed_pending_review" ? "账号已关联 · 资料待核验" : "公开学术档案"}</small>
                </div>
                <strong className="expert-influence"><span>{item.influence}</span><small>影响力</small></strong>
              </div>
              <section className="research" aria-label="研究方向"><b>研究方向</b><span>{item.researchAreas.length ? item.researchAreas.join("、") : "暂未提供"}</span></section>
              <div className="expert-stats"><span>{metric("论文", item.papers)}</span><span>{metric("项目", item.projects)}</span><span>{metric("咨询", item.consultations)}</span></div>
              <div className="expert-actions">
                <Link className="outline-btn" to={`/experts/${item.id}`}>查看专家详情</Link>
                {item.consultationAvailable === true ? <Link className="btn primary" to={`/experts/${item.id}`}>AI 咨询</Link> : null}
              </div>
            </article>
          ))}
          {list.length === 0 ? <div className="empty-state">未找到符合条件的专家。</div> : null}
        </div>
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} onChange={goPage} /></section>
    </>
  );
}
