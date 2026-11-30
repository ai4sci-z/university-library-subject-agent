import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { api, canUseApi } from "@/lib/api";
import { useBrowseRecord } from "@/hooks/useBrowseRecord";
import { mapDatabaseFrontier } from "@/lib/apiMappers";
import { frontierItems } from "@/mock/frontier";

export function FrontierDetailPage() {
  const { id } = useParams();
  const databaseId = id?.match(/^db-frontier-(\d+)$/)?.[1];
  const databaseQuery = useQuery({
    queryKey: ["frontier-detail", databaseId],
    queryFn: () => api.frontier.byId.query({ id: Number(databaseId) }),
    enabled: canUseApi() && Boolean(databaseId),
    retry: 1
  });
  const item = databaseQuery.data ? mapDatabaseFrontier(databaseQuery.data) : frontierItems.find((entry) => entry.id === id);
  useBrowseRecord("前沿动态", id, item?.title, item?.subject);

  if (databaseId && databaseQuery.isPending) {
    return <section className="container page-content"><div className="empty-state">正在读取前沿动态…</div></section>;
  }

  if (!item) {
    return <section className="container page-content"><div className="empty-state">未找到该前沿动态。</div></section>;
  }

  return (
    <>
      <section className="page-banner frontier-banner">
        <div className="container">
          <span>{item.type.toUpperCase()}</span>
          <h1>{item.title}</h1>
          <p>{item.date} · {item.source}</p>
        </div>
      </section>
      <section className="container page-content detail-page">
        {item.correctionNotice ? <div className="frontier-correction-notice"><b>修订提示</b><p>{item.correctionNotice}</p></div> : null}
        <div className="detail-section">
          <b>内容摘要</b>
          <p>{item.summary}</p>
        </div>
        <div className="detail-section">
          <b>正文与材料说明</b>
          <p className="frontier-body">{item.body ?? "该条目尚未发布正文，请通过官方来源核验完整内容。"}</p>
        </div>
        <div className="detail-section">
          <b>重点观察</b>
          {item.highlights.length ? <ul>{item.highlights.map((highlight) => <li key={highlight}>{highlight}</li>)}</ul> : <p>尚未发布结构化重点。</p>}
        </div>
        <div className="detail-section frontier-facts">
          <b>来源与版本</b>
          <dl>
            <div><dt>发布机构</dt><dd>{item.source}</dd></div>
            <div><dt>作者/编辑</dt><dd>{item.author ?? "未单列"}</dd></div>
            {item.documentNumber ? <div><dt>{item.type === "行业标准" ? "标准号" : "报告号"}</dt><dd>{item.documentNumber}</dd></div> : null}
            {item.versionLabel ? <div><dt>版本</dt><dd>{item.versionLabel}</dd></div> : null}
            {item.issuingBody ? <div><dt>发布机构</dt><dd>{item.issuingBody}</dd></div> : null}
            {item.effectiveAt ? <div><dt>实施日期</dt><dd>{item.effectiveAt}</dd></div> : null}
            <div><dt>权利说明</dt><dd>{item.rightsNote ?? "仅展示元数据，请以来源机构权利说明为准"}</dd></div>
            <div><dt>最后核验</dt><dd>{item.metadataVerifiedAt ? new Date(item.metadataVerifiedAt).toLocaleDateString("zh-CN") : "待核验"}</dd></div>
          </dl>
        </div>
        {item.methodology ? <div className="detail-section"><b>方法与数据基础</b><p>{item.methodology}</p>{item.dataSources?.length ? <ul>{item.dataSources.map((line) => <li key={line}>{line}</li>)}</ul> : null}</div> : null}
        {item.evidenceSources?.length ? <div className="detail-section"><b>趋势证据来源</b><ol>{item.evidenceSources.map((line) => <li key={line}>{line}</li>)}</ol></div> : null}
        <div className="detail-section frontier-source-actions">
          <b>权威入口</b>
          <div>
            {item.sourceUrl ? <a className="btn primary" href={item.sourceUrl} target="_blank" rel="noreferrer">查看原始来源</a> : null}
            {item.officialDocumentUrl ? <a className="outline-btn" href={item.officialDocumentUrl} target="_blank" rel="noreferrer">官方文件/报告</a> : null}
            {item.relatedEventUrl ? <a className="outline-btn" href={item.relatedEventUrl} target="_blank" rel="noreferrer">{item.relatedEventTitle ?? "关联会议官网"}</a> : null}
            {!item.sourceUrl && !item.officialDocumentUrl && !item.relatedEventUrl ? <p>尚未提供经核验的官方入口。</p> : null}
          </div>
        </div>
        <div className="detail-section">
          <b>学科与类型</b>
          <p><span className="chip blue">{item.subject}</span><span className="chip">{item.type}</span></p>
        </div>
        <Link className="outline-btn" to={`/frontier?subject=${item.subject}&type=${item.type}`}>← 返回筛选结果</Link>
      </section>
    </>
  );
}
