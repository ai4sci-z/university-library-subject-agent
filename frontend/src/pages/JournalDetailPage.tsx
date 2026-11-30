import { FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { useAuth } from "@/hooks/useAuth";
import { useRequireAuth } from "@/hooks/useRequireAuth";
import { useToast } from "@/hooks/useToast";
import { useBrowseRecord } from "@/hooks/useBrowseRecord";
import { api, canUseApi } from "@/lib/api";
import { mapDatabaseJournal } from "@/lib/apiMappers";
import { addUserAction } from "@/lib/userActions";
import { journals } from "@/mock/journals";

type PublishedReview = {
  id: number;
  userName: string;
  reviewCycle: string | null;
  acceptanceExperience: string | null;
  pitfalls: string | null;
  rating: number;
};

export function JournalDetailPage() {
  const { id } = useParams();
  const queryClient = useQueryClient();
  const { isAuthed } = useAuth();
  const requireAuth = useRequireAuth(isAuthed);
  const { showToast, toastNode } = useToast();
  const [showReviewForm, setShowReviewForm] = useState(false);
  const [reviewCycle, setReviewCycle] = useState("");
  const [acceptanceExperience, setAcceptanceExperience] = useState("");
  const [pitfalls, setPitfalls] = useState("");
  const [rating, setRating] = useState(5);
  const databaseId = id?.match(/^db-journal-(\d+)$/)?.[1];
  const databaseQuery = useQuery({
    queryKey: ["journal-detail", databaseId],
    queryFn: () => api.databases.byId.query({ id: Number(databaseId) }),
    enabled: canUseApi() && Boolean(databaseId),
    retry: 1
  });
  const item = databaseQuery.data
    ? mapDatabaseJournal(databaseQuery.data as Parameters<typeof mapDatabaseJournal>[0])
    : canUseApi() && databaseId ? undefined : journals.find((journal) => journal.id === id);
  useBrowseRecord("期刊导航", id, item?.name, item?.subject);
  const publishedReviews = useQuery({
    queryKey: ["journal-reviews", databaseId, item?.name],
    queryFn: () => api.journalReviews.published.query({
      databaseId: databaseId ? Number(databaseId) : undefined,
      journalName: item?.name
    }),
    enabled: canUseApi() && Boolean(item),
    retry: 1
  });
  const reviews = ((publishedReviews.data as { items: PublishedReview[] } | undefined)?.items ?? []);
  const reviewMutation = useMutation({
    mutationFn: () => api.journalReviews.submit.mutate({
      databaseId: databaseId ? Number(databaseId) : undefined,
      journalName: item!.name,
      reviewCycle,
      acceptanceExperience,
      pitfalls,
      rating
    }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["journal-reviews", databaseId, item?.name] });
      addUserAction({ kind: "投稿评价", title: item!.name, module: "期刊导航", status: "待管理员审核" });
      setReviewCycle("");
      setAcceptanceExperience("");
      setPitfalls("");
      setRating(5);
      setShowReviewForm(false);
      showToast("评价已提交，审核通过后公开展示");
    },
    onError: () => showToast("提交失败，请确认完整开发环境正在运行。")
  });

  if (databaseId && databaseQuery.isPending) return <div className="container page-content empty-state">正在读取期刊详情…</div>;
  if (databaseId && databaseQuery.isError) return <div className="container page-content empty-state">期刊详情暂时无法读取。<button type="button" className="outline-btn" onClick={() => databaseQuery.refetch()}>重新加载</button></div>;
  if (!item) return <div className="container page-content empty-state">期刊不存在</div>;
  const journal = item;

  function openReviewForm() {
    if (!requireAuth({ returnTo: `/journals/${id ?? ""}` })) return;
    setShowReviewForm(true);
  }

  function submitReview(event: FormEvent) {
    event.preventDefault();
    if (!requireAuth({ returnTo: `/journals/${id ?? ""}` })) return;
    if (!reviewCycle.trim() || !acceptanceExperience.trim() || !pitfalls.trim()) return;
    reviewMutation.mutate();
  }

  return (
    <>
      <section className="simple-hero">
        <div className="container"><span>JOURNAL DETAIL</span><h1>{journal.name}</h1><p>{journal.englishName} · {journal.subject}</p></div>
      </section>
      <section className="container page-content journal-detail-page">
        <Link className="detail-link" to={`/journals?subject=${journal.subject}`}>← 返回筛选结果</Link>
        {toastNode}
        <div className="detail-section journal-profile">
          <div className="journal-profile-title"><div className="journal-logo">{journal.subject.slice(0, 1)}</div><div><b>{journal.name}</b><p>{journal.englishName}</p></div></div>
          <div className="journal-facts">
            <span><small>ISSN</small><b>{journal.issn}</b></span>
            {journal.eissn ? <span><small>eISSN</small><b>{journal.eissn}</b></span> : null}
            <span><small>出版周期</small><b>{journal.period}</b></span>
            <span><small>主办单位</small><b>{journal.publisher}</b></span>
            <span><small>语种</small><b>{journal.language}</b></span>
          </div>
          <p>期刊简介：{journal.direction}</p>
          {journal.scope ? <p><strong>收稿范围：</strong>{journal.scope}</p> : null}
          {journal.indexingInfo || journal.openAccessPolicy ? (
            <div className="journal-policy-grid">
              {journal.indexingInfo ? <article><span>收录与索引</span><b>{journal.indexingInfo}</b></article> : null}
              {journal.openAccessPolicy ? <article><span>开放获取政策</span><b>{journal.openAccessPolicy}</b></article> : null}
            </div>
          ) : null}
          <div className="journal-access-panel" data-access-mode={journal.journalAccessMode ?? "unknown"}>
            <div><span>访问许可</span><b>{journal.journalAccessMode === "open_access" ? "开放获取" : journal.journalAccessMode === "hybrid" ? "混合开放" : journal.journalAccessMode === "subscription" ? "订阅 / 校园许可" : "尚未核验"}</b></div>
            <p>{journal.accessNote ?? "访问条件尚待来源复核，请以期刊官方页面和本馆订阅状态为准。"}</p>
            {journal.licenseName ? <p><strong>许可证：</strong>{journal.licenseUrl ? <a href={journal.licenseUrl} target="_blank" rel="noreferrer">{journal.licenseName}</a> : journal.licenseName}</p> : null}
          </div>
          <dl className="journal-provenance">
            <div><dt>元数据来源</dt><dd>{journal.metadataSourceUrl ? <a href={journal.metadataSourceUrl} target="_blank" rel="noreferrer">{journal.metadataSourceName ?? "期刊官方页面"}</a> : journal.metadataSourceName ?? "待核验"}</dd></div>
            <div><dt>最后核验</dt><dd>{journal.metadataVerifiedAt ? new Date(journal.metadataVerifiedAt).toLocaleDateString("zh-CN") : "待核验"}</dd></div>
            <div><dt>权利边界</dt><dd>{journal.rightsNote ?? "平台仅提供书目元数据和经核验的官方入口。"}</dd></div>
          </dl>
          {journal.officialUrl || journal.authorGuidelinesUrl || journal.submissionUrl ? (
            <div className="journal-official-actions" aria-label="期刊官方入口">
              {journal.officialUrl ? <a className="btn" href={journal.officialUrl} target="_blank" rel="noreferrer">访问期刊官网</a> : null}
              {journal.authorGuidelinesUrl ? <a className="btn" href={journal.authorGuidelinesUrl} target="_blank" rel="noreferrer">查看作者指南</a> : null}
              {journal.submissionUrl ? <a className="btn primary" href={journal.submissionUrl} target="_blank" rel="noreferrer">前往官方投稿系统</a> : null}
            </div>
          ) : <p className="metadata-note">官方入口尚未完成来源核验，平台不提供未经确认的下载或投稿链接。</p>}
        </div>
        <div className="detail-section journal-latest-issue">
          <div className="panel-head"><div><b>最新期次与目录</b><p>{journal.latestIssueLabel ?? "尚未收录最新期次"}{journal.latestIssuePublishedAt ? ` · ${new Date(journal.latestIssuePublishedAt).toLocaleDateString("zh-CN")}` : ""}</p></div>{journal.latestIssueUrl ? <a className="outline-btn" href={journal.latestIssueUrl} target="_blank" rel="noreferrer">查看官方期次目录</a> : null}</div>
          {journal.latestIssueContents?.length ? <ol>{journal.latestIssueContents.map((article) => <li key={`${article.title}-${article.landingUrl}`}><div><b>{article.title}</b>{article.authors ? <span>{article.authors}</span> : null}</div><span className={`chip ${article.access === "open" ? "green" : article.access === "restricted" ? "orange" : "gray"}`}>{article.access === "open" ? "开放访问" : article.access === "restricted" ? "许可访问" : "待核验"}</span><a href={article.landingUrl} target="_blank" rel="noreferrer">官方落地页</a></li>)}</ol> : <p className="metadata-note">平台尚未收录本期文章目录，请通过期刊官方目录查看；不缓存或提供未经授权的 PDF。</p>}
        </div>
        <div className="detail-section">
          <b>投稿指南</b>
          <ol className="submission-guide">
            <li>先核对期刊栏目范围、文章类型、篇幅与参考文献格式。</li>
            <li>按照匿名审稿要求处理作者、项目和机构识别信息。</li>
            <li>准备标题页、摘要、关键词、图表源文件及数据可用性声明。</li>
            <li>仅通过期刊官方网站投稿，并保存稿件编号与往来邮件。</li>
          </ol>
          <div className="journal-experience-grid">
            <article><span>审稿周期实测</span><b>{journal.reviewCycle}</b></article>
            <article><span>录用经验分享</span><b>{journal.acceptanceNote}</b></article>
            <article><span>投稿踩雷避坑</span><b>{journal.pitfallNote}</b></article>
          </div>
        </div>
        <div className="detail-section">
          <div className="panel-head"><b>学子投稿真实评价</b><button type="button" className="outline-btn" onClick={openReviewForm}>{isAuthed ? "发表评价" : "登录后发表评价"}</button></div>
          <div className="published-reviews">
            {reviews.length ? reviews.map((review) => (
              <article key={review.id}>
                <div><b>{review.userName}</b><span>{"★".repeat(review.rating)}{"☆".repeat(5 - review.rating)}</span></div>
                <p><strong>审稿周期：</strong>{review.reviewCycle ?? "未填写"}</p>
                <p><strong>录用经验：</strong>{review.acceptanceExperience ?? "未填写"}</p>
                {review.pitfalls ? <p><strong>避坑提醒：</strong>{review.pitfalls}</p> : null}
              </article>
            )) : <p>暂无已审核评价，登录后可以分享第一条投稿经验。</p>}
          </div>
        </div>
      </section>
      <ResponsiveFormDialog
        open={showReviewForm}
        title="分享真实投稿经验"
        onClose={() => setShowReviewForm(false)}
        onSubmit={submitReview}
        formClassName="admin-form-preview journal-review-form"
        testId="journal-review-dialog"
        actions={<>
          <button type="button" className="outline-btn" onClick={() => setShowReviewForm(false)}>取消</button>
          <button type="submit" className="btn primary" disabled={reviewMutation.isPending}>{reviewMutation.isPending ? "正在提交…" : "提交并等待审核"}</button>
        </>}
      >
        <div className="form-grid">
          <label>审稿周期<input required value={reviewCycle} onChange={(event) => setReviewCycle(event.target.value)} placeholder="例如：首轮约8周" /></label>
          <label>综合评分<select value={rating} onChange={(event) => setRating(Number(event.target.value))}>{[5, 4, 3, 2, 1].map((value) => <option key={value} value={value}>{value} 星</option>)}</select></label>
        </div>
        <label>录用经验<textarea required rows={5} value={acceptanceExperience} onChange={(event) => setAcceptanceExperience(event.target.value)} placeholder="请说明选题、方法、修改轮次等经验" /></label>
        <label>投稿踩雷避坑<textarea required rows={4} value={pitfalls} onChange={(event) => setPitfalls(event.target.value)} placeholder="请分享格式、栏目、审稿沟通等注意事项" /></label>
      </ResponsiveFormDialog>
    </>
  );
}
