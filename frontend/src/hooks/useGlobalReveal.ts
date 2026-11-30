import { useEffect } from "react";
import { useLocation } from "react-router";

// 全站滚动浮现（借鉴北大/清华主页）：进入视口时淡入上移。
// 实现要点：只用内联样式，不写 class——React 重渲染会重写 className，
// 用 class 标记会被抹掉导致元素卡在透明态（负优化事故已发生过一次，勿回退）。
const REVEAL_SELECTORS = [
  ".page-banner .container",
  ".simple-hero .container",
  ".resource-card",
  ".journal-item",
  ".expert-card",
  ".event-list article",
  ".frontier-card",
  // 帮助中心：原先一条动效都没有，用起来比期刊导航、学科资源页明显呆板。
  // 补上同一套浮现，卡片与问答条目逐条错峰出现。
  ".help-layout aside",
  ".faq-panel .guide-card",
  ".faq-panel details",
  ".feedback-box",
  // 智能问答页：只给装饰性区块加浮现。
  // ⚠️ 对话面板 .conversation-panel 与输入框 .chat-input 绝不能纳入——
  // 它们是功能控件，被 opacity:0 挡住就等于"对话框要等半天才出现"（用户实测反馈）。
  // 判断标准：用户要用它做事的元素立即可见，只有纯展示区块才可以淡入。
  ".chat-banner",
  ".assistant-tip",
  ".tool-card",
  // 个人中心与两个后台同样纳入，全站一致
  ".profile-card",
  ".profile-content",
  ".admin-kpis > *",
  ".ops-cards article",
  ".admin-table",
  ".admin-chart"
].join(",");

const EASING = "cubic-bezier(.22,.61,.36,1)";

function revealNow(node: HTMLElement, delayMs: number) {
  // 隐藏标签页/预渲染中 CSS 过渡不推进，会把元素永远卡在透明态：不可见时直接呈现最终状态
  if (document.visibilityState === "hidden") {
    node.style.transition = "none";
    node.style.opacity = "1";
    node.style.transform = "none";
    return;
  }
  node.style.transition = `opacity .65s ${EASING} ${delayMs}ms, transform .65s ${EASING} ${delayMs}ms`;
  node.style.opacity = "1";
  node.style.transform = "none";
}

export function useGlobalReveal() {
  const location = useLocation();
  useEffect(() => {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion || !("IntersectionObserver" in window)) return;

    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          revealNow(entry.target as HTMLElement, 0);
          observer.unobserve(entry.target);
        }
      }
    }, { threshold: 0.1, rootMargin: "0px 0px -6% 0px" });

    let batchIndex = 0;
    const apply = () => {
      const nodes = document.querySelectorAll<HTMLElement>(REVEAL_SELECTORS);
      for (const node of nodes) {
        if (node.dataset.revealDone !== undefined) continue;
        node.dataset.revealDone = "";
        if (node.getBoundingClientRect().top < window.innerHeight * 0.94) {
          // 视口内：从透明起步，强制回流后立即淡入（不依赖 rAF——后台标签页会节流 rAF 导致卡在透明态）
          node.style.opacity = "0";
          node.style.transform = "translateY(22px)";
          const delay = (batchIndex % 6) * 55;
          batchIndex += 1;
          void node.offsetWidth;
          revealNow(node, delay);
        } else {
          node.style.opacity = "0";
          node.style.transform = "translateY(22px)";
          observer.observe(node);
          // 兜底：无论观察器是否触发，2.5 秒后强制显示，内容永远不允许被动画藏住
          window.setTimeout(() => { if (node.style.opacity === "0") revealNow(node, 0); }, 2_500);
        }
      }
    };

    apply();
    // 数据加载后新渲染的卡片同样纳入
    const mutations = new MutationObserver(() => apply());
    mutations.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      mutations.disconnect();
    };
  }, [location.pathname]);
}
