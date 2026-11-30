import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Link } from "react-router";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { useAuth } from "@/hooks/useAuth";
import { useRequireAuth } from "@/hooks/useRequireAuth";
import { useToast } from "@/hooks/useToast";
import { useReveal } from "@/hooks/useReveal";
import { api, canUseApi } from "@/lib/api";
import { assetUrl } from "@/lib/assets";
import { mapDatabaseFrontier } from "@/lib/apiMappers";
import { resourceTypes, subjects } from "@/lib/constants";
import { frontierItems, type FrontierItem } from "@/mock/frontier";

// 学科符号：哲学-思辨、经济学-增长、法学-天平、教育学-执笔、文学-羽笔、历史学-沙漏、
// 理学-求和、工学-齿轮、农学-新芽、医学-十字、管理学-目标、艺术学-明暗、交叉学科-无穷
const subjectIcons = ["◈", "⇗", "⚖", "✎", "✒", "⧗", "∑", "⚙", "♧", "✚", "◉", "◐", "∞"];
const quickLinks = [
  ["◉", "AI智能问答", "研究问题即时解答", "/chat"],
  ["▥", "学科资源", "多类型资源聚合检索", "/resources"],
  ["◎", "期刊导航", "投稿与核心期刊指引", "/journals"],
  ["♙", "专家学者", "连接学科领域专家", "/experts"]
] as const;
// 合作伙伴标识本地自托管（frontend/public/partners/），来源为各机构公开标识资源，不再依赖外链稳定性。
const staticPartners = [
  ["北京大学", "/partners/pku.svg", "https://www.pku.edu.cn"],
  ["清华大学", "/partners/tsinghua.svg", "https://www.tsinghua.edu.cn"],
  ["复旦大学", "/partners/fudan.svg", "https://www.fudan.edu.cn"],
  ["浙江大学", "/partners/zju.png", "https://www.zju.edu.cn"],
  ["国家图书馆", "/partners/nlc.svg", "https://www.nlc.cn"],
  ["CALIS", "/partners/calis.jpg", "https://www.calis.edu.cn"]
] as const;
const newsImages = [
  "https://images.unsplash.com/photo-1531482615713-2afd69097998?auto=format&fit=crop&w=1400&q=84",
  "https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&w=1400&q=84",
  "https://images.unsplash.com/photo-1504384308090-c894fdcc538d?auto=format&fit=crop&w=1400&q=84",
  "https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?auto=format&fit=crop&w=1400&q=84"
] as const;
// 登录后按角色显示不同欢迎语与入口
const roleWelcome: Record<string, string> = {
  user: "继续你的学科资源检索与研究辅助。",
  expert: "你有专家工作台可以处理学术咨询。",
  admin: "平台运行状态与待办事项已在管理端就绪。"
};

type PartnerRecord = { name: string; logoUrl: string | null; websiteUrl?: string | null };
type ReviewRecord = { id: number; content: string; userName: string; rating: number; likes: number; createdAt: string | Date };

export function Home() {
  const { isAuthed, user } = useAuth();
  const requireAuth = useRequireAuth(isAuthed);
  const [newsIndex, setNewsIndex] = useState(0);
  const [reviewIndex, setReviewIndex] = useState(0);
  const [reviewSort, setReviewSort] = useState<"latest" | "likes">("latest");
  const [showReviewForm, setShowReviewForm] = useState(false);
  const [reviewContent, setReviewContent] = useState("");
  const [reviewRating, setReviewRating] = useState(5);
  const reviewSwipeStartX = useRef<number | null>(null);
  const { showToast, toastNode } = useToast();
  const likeReview = useMutation({
    mutationFn: (id: number) => api.reviews.like.mutate({ id }),
    onSuccess: () => { showToast("点赞成功"); reviewQuery.refetch(); },
    onError: (error) => showToast(error instanceof Error && error.message.includes("已经赞过") ? "你已经赞过这条评价了" : "点赞失败，请稍后重试")
  });
  const submitReview = useMutation({
    mutationFn: () => api.reviews.submit.mutate({ rating: reviewRating, content: reviewContent }),
    onSuccess: () => { setShowReviewForm(false); setReviewContent(""); showToast("评价已提交，审核通过后会展示在这里"); },
    onError: () => showToast("提交失败，请确认已登录")
  });
  const partnerQuery = useQuery({ queryKey: ["home-partners"], queryFn: () => api.partners.list.query(), enabled: canUseApi(), retry: 1 });
  const reviewQuery = useQuery({ queryKey: ["home-reviews"], queryFn: () => api.reviews.featured.query(), enabled: canUseApi(), retry: 1 });
  const frontierQuery = useQuery({
    queryKey: ["home-frontier-carousel"],
    queryFn: () => api.frontier.list.query({ page: 1, pageSize: 6 }),
    enabled: canUseApi(),
    retry: 1,
    staleTime: 60_000
  });
  const partnerData = (partnerQuery.data as { items: PartnerRecord[] } | undefined)?.items ?? [];
  const partnerNames = new Set(partnerData.map((item) => item.name));
  const partnerItems = [
    ...partnerData.map((item) => [item.name, item.logoUrl ?? "", item.websiteUrl ?? ""] as const),
    ...staticPartners.filter(([name]) => !partnerNames.has(name))
  ].slice(0, 6);
  const newsItems = useMemo(() => {
    const databaseItems = ((frontierQuery.data as { items: Parameters<typeof mapDatabaseFrontier>[0][] } | undefined)?.items ?? [])
      .map(mapDatabaseFrontier);
    const staticSelection = [frontierItems[64], frontierItems[37], frontierItems[19], frontierItems[8]].filter(Boolean);
    const titles = new Set(databaseItems.map((item) => item.title));
    return [...databaseItems, ...staticSelection.filter((item) => !titles.has(item.title))].slice(0, 4);
  }, [frontierQuery.data]);
  const reviewData = (reviewQuery.data as { items: ReviewRecord[] } | undefined)?.items ?? [];
  useReveal([partnerData.length, reviewData.length, frontierQuery.data]);
  const reviewItems: ReviewRecord[] = useMemo(() => {
    const merged = [...reviewData];
    if (reviewSort === "likes") return merged.sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0));
    return merged.sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime());
  }, [reviewData, reviewSort]);
  const currentNews = newsItems[newsIndex % Math.max(newsItems.length, 1)] as FrontierItem | undefined;
  const currentReview = reviewItems.length ? reviewItems[reviewIndex % reviewItems.length] : undefined;

  useEffect(() => {
    if (newsItems.length < 2) return;
    const timer = window.setInterval(() => setNewsIndex((index) => (index + 1) % newsItems.length), 6000);
    return () => window.clearInterval(timer);
  }, [newsItems.length]);

  useEffect(() => {
    if (reviewItems.length < 2) return;
    const timer = window.setInterval(() => setReviewIndex((index) => (index + 1) % reviewItems.length), 7000);
    return () => window.clearInterval(timer);
  }, [reviewItems.length]);

  function moveNews(direction: number) {
    setNewsIndex((index) => (index + direction + newsItems.length) % newsItems.length);
  }

  function moveReview(direction: number) {
    if (!reviewItems.length) return;
    setReviewIndex((index) => (index + direction + reviewItems.length) % reviewItems.length);
  }

  function finishReviewSwipe(clientX: number) {
    if (reviewSwipeStartX.current == null || reviewItems.length < 2) return;
    const delta = clientX - reviewSwipeStartX.current;
    reviewSwipeStartX.current = null;
    if (Math.abs(delta) < 46) return;
    moveReview(delta < 0 ? 1 : -1);
  }

  return (
    <>
      <section className="home-hero">
        <div className="hero-collage" aria-hidden="true">
          {Array.from({ length: 8 }, (_, index) => <span key={index} className={`tile t${index + 1}`} />)}
        </div>
        <div className="hero-glass">
          <span className="en-label">LIBRARY SUBJECT AGENT</span>
          <h1>智联学科资源<br /><em>赋能学术探索</em></h1>
          <p>聚合高校图书馆优质学科资源，以人工智能连接知识与研究，<br />为高校师生提供一站式学术支持。</p>
          {user ? (
            <>
              <p className="hero-welcome">欢迎回来，<b>{user.name}</b>。{roleWelcome[user.role] ?? "开始今天的学术探索吧。"}</p>
              <div className="hero-buttons">
                {user.role === "admin"
                  ? <Link className="btn primary" to="/admin">进入管理端工作台 →</Link>
                  : user.role === "expert"
                    ? <Link className="btn primary" to="/expert">进入专家工作台 →</Link>
                    : <Link className="btn primary" to="/chat">开始智能问答 →</Link>}
                <button className="btn ghost" type="button" onClick={() => document.getElementById("subject-entry")?.scrollIntoView({ behavior: "smooth" })}>浏览十三大学科</button>
              </div>
            </>
          ) : (
            <>
              <div className="hero-buttons">
                <Link className="btn primary" to="/login">登录开始探索 →</Link>
                <button className="btn ghost" type="button" onClick={() => document.getElementById("subject-entry")?.scrollIntoView({ behavior: "smooth" })}>以游客身份开始探索</button>
              </div>
              <p className="hero-register-prompt">还没有帐号？<Link to="/register">点击开始注册</Link></p>
            </>
          )}
          <div className="hero-notes"><span>✓ 权威学术资源</span><span>✓ 13大学科覆盖</span><span>✓ 智能研究辅助</span></div>
        </div>
      </section>

      <section className="container home-subjects" id="subject-entry" data-reveal>
        <SectionTitle en="SUBJECT AREAS" title="十三大学科 · 全部服务" subtitle="汇聚多学科资源，构建面向高校师生的知识服务入口" />
        <div className="discipline-grid">
          {subjects.map((subject, index) => <Link key={subject} to={`/subject/${subject}`}><i>{subjectIcons[index]}</i><b>{subject}</b></Link>)}
        </div>
      </section>

      <section className="soft-section home-public-services" data-reveal>
        <div className="container home-columns">
          <div>
          <div className="panel-head mb-3 home-public-heading"><h3>新闻动态</h3><Link to="/frontier">查看全部 →</Link></div>
          <article className="headline-card home-news-card" aria-live="polite">
            <span className="chip blue">{currentNews?.type ?? "最新动态"}</span>
            <div
              className="headline-art"
              style={{ backgroundImage: `linear-gradient(180deg,rgba(6,28,52,.05) 55%,rgba(6,28,52,.45)),url("${newsImages[newsIndex % newsImages.length]}")` }}
            >
              <button type="button" className="carousel-arrow previous" onClick={() => moveNews(-1)} aria-label="上一条新闻"><ChevronLeft aria-hidden="true" /></button>
              <span className="art-tag">{currentNews?.subject ?? "交叉学科"}</span>
              <button type="button" className="carousel-arrow next" onClick={() => moveNews(1)} aria-label="下一条新闻"><ChevronRight aria-hidden="true" /></button>
            </div>
            <h3 className="home-news-title">{currentNews?.title ?? "全球学术资源与AI知识服务融合发展报告发布"}</h3>
            <p className="home-news-summary">{currentNews?.summary ?? "关注高校图书馆智慧化升级与学科服务创新。"}</p>
            <small className="headline-meta home-news-date">{currentNews ? `${currentNews.date} · ${currentNews.source}` : "2026-07-20 · 学科前沿编辑部"}</small>
            <Link className="detail-link home-news-action" to={currentNews ? `/frontier/${currentNews.id}` : "/frontier"}>查看详情 →</Link>
            <div className="carousel-dots" aria-label="新闻轮播位置">
              {newsItems.map((item, index) => <button key={item.id} type="button" className={index === newsIndex % newsItems.length ? "active" : ""} onClick={() => setNewsIndex(index)} aria-label={`查看第${index + 1}条新闻`} />)}
            </div>
          </article>
          </div>
          <div>
          <div className="panel-head mb-3 home-public-heading"><h3>热门功能</h3><Link to="/help">更多服务 →</Link></div>
          <aside className="quick-panel home-feature-panel">
            {quickLinks.map(([icon, title, subtitle, to]) => (
              <Link key={title} className="quick-item home-feature-item" to={to}>
                <i>{icon}</i><span className="home-feature-copy"><b className="home-feature-title">{title}</b><small className="home-feature-summary">{subtitle}</small></span><strong>›</strong>
              </Link>
            ))}
            <div className="resource-index home-resource-index">
              <b className="home-resource-index-title">资源类型索引</b>
              <div>
                {resourceTypes.map((item) => <Link key={item.value} to={`/resources?type=${item.value}`}>{item.label}</Link>)}
              </div>
            </div>
          </aside>
          </div>
        </div>
      </section>

      <section className="container review-section" data-reveal>
        <SectionTitle en="USER REVIEWS" title="用户评价" />
        <div className="flex justify-end gap-2 mb-4" role="group" aria-label="评价排序方式">
          <button type="button" className="filter-pill" onClick={() => { if (requireAuth({ returnTo: "/" })) setShowReviewForm(true); }}>{isAuthed ? "写评价" : "登录后写评价"}</button>
          <button type="button" className={`filter-pill ${reviewSort === "latest" ? "active" : ""}`} onClick={() => { setReviewSort("latest"); setReviewIndex(0); }}>最新</button>
          <button type="button" className={`filter-pill ${reviewSort === "likes" ? "active" : ""}`} onClick={() => { setReviewSort("likes"); setReviewIndex(0); }}>点赞最多</button>
        </div>
        <ResponsiveFormDialog
          open={showReviewForm}
          title="分享你的使用评价"
          description="你的评价会经管理员审核后展示在首页，帮助更多师生了解平台。"
          onClose={() => setShowReviewForm(false)}
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            if (requireAuth({ returnTo: "/" }) && reviewContent.trim()) submitReview.mutate();
          }}
          size="compact"
          testId="home-review-dialog"
          actions={(
            <>
              <button type="button" className="outline-btn" onClick={() => setShowReviewForm(false)}>取消</button>
              <button type="submit" className="btn primary" disabled={submitReview.isPending}>{submitReview.isPending ? "正在提交…" : "提交评价"}</button>
            </>
          )}
        >
          <label className="review-field">
            评分
            <select value={reviewRating} onChange={(event) => setReviewRating(Number(event.target.value))}>
              {[5, 4, 3, 2, 1].map((value) => <option key={value} value={value}>{"★".repeat(value)}（{value} 星）</option>)}
            </select>
          </label>
          <label className="review-field">
            评价内容
            <textarea
              required
              rows={4}
              maxLength={300}
              value={reviewContent}
              onChange={(event) => setReviewContent(event.target.value)}
              placeholder="谈谈平台对你研究或学习的帮助，例如资源检索、智能问答或专家咨询的使用体验"
            />
            <small className="review-count">{reviewContent.length} / 300</small>
          </label>
        </ResponsiveFormDialog>
        {reviewQuery.isLoading ? <div className="empty-state" role="status">正在读取经审核的用户评价…</div> : null}
        {reviewQuery.isError || (!canUseApi() && !reviewQuery.data) ? <div className="empty-state" role="alert">用户评价暂时无法读取，请稍后重试。</div> : null}
        {reviewQuery.isSuccess && reviewItems.length === 0 ? <div className="empty-state" role="status">暂无已精选评价，已通过审核的真实评价经管理员精选后会展示在这里。</div> : null}
        {currentReview ? <div
          className="review-carousel"
          onPointerDown={(event) => {
            if (event.pointerType === "touch") reviewSwipeStartX.current = event.clientX;
          }}
          onPointerUp={(event) => {
            if (event.pointerType === "touch") finishReviewSwipe(event.clientX);
          }}
          onPointerCancel={() => { reviewSwipeStartX.current = null; }}
        >
          <button type="button" className="review-arrow" onClick={() => moveReview(-1)} aria-label="上一条用户评价"><ChevronLeft aria-hidden="true" /></button>
          <div className="review-card" aria-live="polite">
            <div className="quote">“</div>
            <div className="review-stars" aria-label={`${currentReview.rating}星评价`}>{"★".repeat(currentReview.rating)}{"☆".repeat(5 - currentReview.rating)}</div>
            <p>{currentReview.content}</p>
            <div className="reviewer"><span className="person-avatar">{currentReview.userName.slice(0, 1)}</span><div><b>{currentReview.userName}</b><small>{`用户评分 · ${currentReview.rating} 星`}</small></div></div>
            <button
              type="button"
              className="mt-2 inline-flex items-center gap-1 rounded-full px-3 py-1 text-sm text-slate-500 transition hover:bg-blue-50 hover:text-blue-600"
              aria-label="为这条评价点赞"
              onClick={() => {
                if (!requireAuth({ returnTo: "/" })) return;
                likeReview.mutate(currentReview.id);
              }}
            >👍 {currentReview.likes ?? 0}</button>
            <div className="dots">{reviewItems.map((item, index) => <button key={item.id} type="button" className={index === reviewIndex % reviewItems.length ? "active" : ""} onClick={() => setReviewIndex(index)} aria-label={`查看第${index + 1}条评价`} />)}</div>
          </div>
          <button type="button" className="review-arrow" onClick={() => moveReview(1)} aria-label="下一条用户评价"><ChevronRight aria-hidden="true" /></button>
        </div> : null}
      </section>

      <section className="partners" id="partners" data-reveal>
        <div className="container">
          <SectionTitle en="PARTNERS" title="合作伙伴" />
          <div className="partner-row">
            {partnerItems.map(([name, logo, website]) => <PartnerBadge key={name} name={name} logo={logo} website={website} />)}
          </div>
        </div>
      </section>
      {toastNode}
    </>
  );
}

function SectionTitle({ en, title, subtitle }: { en: string; title: string; subtitle?: string }) {
  return <div className="section-title centered"><span>{en}</span><h2>{title}</h2>{subtitle ? <p>{subtitle}</p> : null}</div>;
}

function PartnerBadge({ name, logo, website }: { name: string; logo: string; website?: string }) {
  const [failed, setFailed] = useState(false);
  const inner = (
    <>
      {logo && !failed
        ? <img src={logo} alt={`${name}官方标识`} loading="lazy" onError={() => setFailed(true)} />
        : <i className="partner-fallback">{name.slice(0, 1)}</i>}
      <span>{name}</span>
    </>
  );
  // 有官网地址则整卡可点击，新开标签进入机构主页；任何后续新增伙伴只需提供名称、标识与官网。
  return website
    ? <a className="partner-card" href={website} target="_blank" rel="noreferrer" aria-label={`访问${name}官方网站`}>{inner}</a>
    : <div className="partner-card">{inner}</div>;
}
