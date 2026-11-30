import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { Pagination } from "@/components/common/Pagination";
import { api, canUseApi } from "@/lib/api";
import { mapDatabaseJournal } from "@/lib/apiMappers";
import { subjects } from "@/lib/constants";
import { journals, type JournalItem } from "@/mock/journals";

export function Journals() {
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
  const subject = params.get("subject") || subjects[0];
  const [keyword, setKeyword] = useState("");
  const query = useQuery({
    queryKey: ["journals", subject, keyword, page],
    queryFn: () => api.databases.list.query({ subject, type: "journal", keyword: keyword || undefined, page, pageSize: PAGE_SIZE }),
    enabled: canUseApi(),
    retry: 1
  });
  const list = useMemo(() => {
    const normalizedKeyword = keyword.trim().toLowerCase();
    const local = journals.filter((item) =>
      item.subject === subject &&
      `${item.name}${item.englishName}${item.issn}${item.publisher}${item.direction}`.toLowerCase().includes(normalizedKeyword)
    );
    const databaseItems = ((query.data as { items: Parameters<typeof mapDatabaseJournal>[0][] } | undefined)?.items ?? [])
      .map(mapDatabaseJournal);
    // 联网环境只允许展示公开 API 数据；静态清单仅供明确的 file:// 单文件预览。
    return canUseApi() ? databaseItems : local;
  }, [subject, keyword, query.data]);
  const total = canUseApi() ? (query.data?.total ?? 0) : list.length;

  return (
    <>
      <section className="simple-hero">
        <div className="container">
          <span>JOURNAL NAVIGATION</span>
          <h1>期刊导航</h1>
          <p>定位投稿方向，了解核心期刊信息与投稿经验</p>
          <div className="hero-search">
            <input value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="搜索期刊名称、英文名或 ISSN" />
            <button type="button">搜索</button>
          </div>
        </div>
      </section>
      <section className="container page-content">
        <div className="subject-tabs">
          {subjects.map((item) => <button key={item} onClick={() => setParams({ subject: item })} className={item === subject ? "active" : ""}>{item}</button>)}
        </div>
        <div className="result-bar"><b>{subject} · 顶级/代表性期刊</b><span>共收录 {total} 种</span></div>
        <div className="journal-list">
          {query.isPending && canUseApi() ? <div className="empty-state">正在读取期刊目录…</div> : null}
          {query.isError && canUseApi() ? <div className="empty-state">期刊目录暂时无法读取。<button type="button" className="outline-btn" onClick={() => query.refetch()}>重新加载</button></div> : null}
          {list.map((item) => (
            <article key={item.id}>
              <div className="journal-logo">{item.subject.slice(0, 1)}</div>
              <div className="journal-main">
                <div className="journal-heading"><h3>{item.name}</h3>{item.isCore ? <span>核心收录</span> : null}</div>
                <small>英文名称：{item.englishName}</small>
                <p><span>ISSN：{item.issn}</span><span>语种：{item.language}</span></p>
                <p><span>出版周期：{item.period}</span><span>主办单位：{item.publisher}</span></p>
                {item.journalAccessMode ? <p><span>访问方式：{item.journalAccessMode === "open_access" ? "开放获取" : item.journalAccessMode === "hybrid" ? "混合开放" : item.journalAccessMode === "subscription" ? "订阅/许可访问" : "待核验"}</span>{item.latestIssueLabel ? <span>最新期次：{item.latestIssueLabel}</span> : null}</p> : null}
                <div className="journal-tags">
                  <span className="chip orange">审稿周期实测 · {item.reviewCycle}</span>
                  <span className="chip purple">录用经验分享</span>
                  <span className="chip red">投稿踩雷避坑</span>
                </div>
              </div>
              <Link className="outline-btn" to={`/journals/${item.id}`}>查看详情</Link>
            </article>
          ))}
          {!query.isPending && !query.isError && list.length === 0 ? <div className="empty-state">暂无匹配期刊，可以尝试英文刊名或 ISSN。</div> : null}
        </div>
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} onChange={goPage} /></section>
    </>
  );
}
