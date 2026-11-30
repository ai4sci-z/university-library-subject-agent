import { FormEvent, useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronRight, Minus } from "lucide-react";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { useToast } from "@/components/common/Toast";
import { useAuth } from "@/hooks/useAuth";
import { useRequireAuth } from "@/hooks/useRequireAuth";
import { api, canUseApi } from "@/lib/api";

const categories = {
  使用指南: "01",
  功能介绍: "02",
  数据溯源: "03",
  账户问题: "04"
} as const;

type Category = keyof typeof categories;

export function Help() {
  const [section, setSection] = useState<Category>("使用指南");
  const [keyword, setKeyword] = useState("");
  const [keywordDraft, setKeywordDraft] = useState("");
  const [openArticles, setOpenArticles] = useState<Set<number>>(() => new Set());
  const [showFeedback, setShowFeedback] = useState(false);
  const [feedbackContent, setFeedbackContent] = useState("");
  const contentPanelRef = useRef<HTMLElement>(null);
  const { toast, toastNode } = useToast();
  const { isAuthed } = useAuth();
  const requireAuth = useRequireAuth(isAuthed);
  const query = useQuery({
    queryKey: ["faqs", section, keyword],
    queryFn: () => api.faqs.list.query({ type: section, keyword: keyword || undefined, page: 1, pageSize: 100 }),
    enabled: canUseApi(), retry: 1
  });
  const items = query.data?.items ?? [];
  useEffect(() => {
    const availableItems = query.data?.items ?? [];
    setOpenArticles((currentOpen) => {
      const validIds = new Set(availableItems.map((item) => item.id));
      const next = new Set([...currentOpen].filter((id) => validIds.has(id)));
      return next;
    });
  }, [query.data?.items]);
  const submitFeedback = useMutation({
    mutationFn: () => api.feedback.submit.mutate({ feedbackType: "suggestion", title: "帮助中心在线反馈", content: feedbackContent }),
    onSuccess: () => { setFeedbackContent(""); setShowFeedback(false); toast("反馈已提交，可在个人中心查看处理进度。"); },
    onError: () => toast("提交失败，请稍后重试。")
  });
  function handleFeedback(event: FormEvent) {
    event.preventDefault();
    if (!requireAuth({ returnTo: "/help" })) return;
    if (feedbackContent.trim()) submitFeedback.mutate();
  }
  function showRelated(question: string) {
    setKeywordDraft(question);
    setKeyword(question);
    contentPanelRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }
  function selectSection(nextSection: Category) {
    setSection(nextSection);
    setKeyword("");
    setKeywordDraft("");
    setOpenArticles(new Set());
    window.requestAnimationFrame(() => contentPanelRef.current?.scrollTo({ top: 0 }));
  }
  function openFeedback() {
    if (requireAuth({ returnTo: "/help" })) setShowFeedback(true);
  }
  function toggleArticle(id: number) {
    setOpenArticles((currentOpen) => {
      const next = new Set(currentOpen);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }
  return <>
    <section className="container help-page">
      {toastNode}
      <div className="help-head">
        <div><span>HELP CENTER</span><h1>帮助中心</h1><p>按使用场景查找操作指南、功能说明与常见问题</p></div>
        <form className="hero-search" onSubmit={(event) => { event.preventDefault(); setKeyword(keywordDraft.trim()); contentPanelRef.current?.scrollTo({ top: 0 }); }}>
          <input aria-label="搜索帮助内容" value={keywordDraft} onChange={(event) => setKeywordDraft(event.target.value)} placeholder="搜索帮助内容" />
          <button type="submit">搜索</button>
        </form>
      </div>
      <div className="help-layout">
        <aside aria-label="帮助分类">
          {(Object.keys(categories) as Category[]).map((item) => <button key={item} type="button" aria-current={item === section ? "page" : undefined} onClick={() => selectSection(item)} className={item === section ? "active" : ""}><span>{categories[item]}</span>{item}</button>)}
        </aside>
        <section ref={contentPanelRef} className="faq-panel" aria-live="polite" aria-label={`${section}帮助内容`} tabIndex={0}>
          <h2>{section}</h2>
          <div className="help-articles">
            {query.isPending ? <div className="empty-state">正在读取帮助内容…</div> : null}
            {query.isError ? <div className="empty-state">帮助内容暂时无法读取。<button className="btn ghost" onClick={() => query.refetch()}>重试</button></div> : null}
            {items.map((item) => {
              const isOpen = openArticles.has(item.id);
              const questionId = `help-question-${item.id}`;
              const answerId = `help-answer-${item.id}`;
              return <article id={`help-${item.id}`} className="help-article" data-expanded={isOpen} key={item.id}>
                <h3 id={questionId}>
                  <button type="button" className="help-article-toggle" aria-expanded={isOpen} aria-controls={answerId} onClick={() => toggleArticle(item.id)}>
                    <span>{item.question}</span>
                    {isOpen ? <Minus aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                  </button>
                </h3>
                <div id={answerId} className="help-article-content" role="region" aria-labelledby={questionId} hidden={!isOpen}>
                  <p>{item.answer}</p>
                  {item.steps?.length ? <section className="help-steps"><b>操作步骤</b><ol>{item.steps.map((step) => <li key={step}>{step}</li>)}</ol></section> : null}
                  {item.relatedQuestions?.length ? <div className="help-related"><b>相关问题</b>{item.relatedQuestions.map((question) => <button key={question} type="button" onClick={() => showRelated(question)}>{question}</button>)}</div> : null}
                </div>
              </article>;
            })}
            {!query.isPending && !query.isError && items.length === 0 ? <div className="empty-state">没有找到已发布的帮助内容。可清空搜索词或提交在线反馈。</div> : null}
          </div>
          <div className="feedback-box"><div><b>没有找到答案？</b><p>提交问题或建议，学科服务团队会在个人中心反馈处理进度。</p></div><button className="btn primary" onClick={openFeedback}>在线反馈</button></div>
        </section>
      </div>
    </section>
    <ResponsiveFormDialog
      open={showFeedback}
      title="在线反馈"
      description="请描述遇到的问题或建议，处理进度会同步到个人中心。"
      onClose={() => setShowFeedback(false)}
      onSubmit={handleFeedback}
      size="compact"
      testId="help-feedback-dialog"
      actions={<><button type="button" className="outline-btn" onClick={() => setShowFeedback(false)}>取消</button><button className="btn primary" disabled={submitFeedback.isPending}>{submitFeedback.isPending ? "提交中…" : "提交反馈"}</button></>}
    >
      <label>问题或建议<textarea required value={feedbackContent} onChange={(event) => setFeedbackContent(event.target.value)} rows={6} /></label>
    </ResponsiveFormDialog>
  </>;
}
