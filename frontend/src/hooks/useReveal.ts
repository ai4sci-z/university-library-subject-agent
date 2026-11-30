import { useEffect } from "react";

// 滚动进入视口时让 [data-reveal] 区块淡入上移。
//
// ⚠️ 必须用**内联样式**标记，不能用 class。
//
// 事故复盘：上一版是给节点加 .in 类，由 CSS 的 [data-reveal]{opacity:0} 与 .in{opacity:1} 控制显隐。
// React 每次重渲染都会把 className 重写回 JSX 里写的那个值，.in 被抹掉，区块瞬间变透明；
// 而此时旧的 IntersectionObserver 早已对该节点 unobserve，不会再触发第二次，
// 于是区块永久停在不可见状态——用户看到的现象就是
// 「首次登录进来首页是空的，刷新一下才显示」。
// 内联样式写在 element.style 上，React 不会去动它，不存在被抹掉的问题。
//
// 另一条同样重要：初始的 opacity:0 由 JS 设置，而不是写在 CSS 里。
// 如果 CSS 先把元素藏起来，一旦脚本没跑起来（报错、被拦截、旧浏览器），
// 内容就永远看不见。让 JS 负责「先藏后显」，脚本没跑时页面反而是完整可读的。

const EASING = "cubic-bezier(.22,.61,.36,1)";

function show(node: HTMLElement, delayMs = 0) {
  // 后台标签页里 CSS 过渡不推进，会把元素永远留在透明态：不可见时直接给最终值
  if (document.visibilityState === "hidden") {
    node.style.transition = "none";
    node.style.opacity = "1";
    node.style.transform = "none";
    return;
  }
  node.style.transition = `opacity .62s ${EASING} ${delayMs}ms, transform .62s ${EASING} ${delayMs}ms`;
  node.style.opacity = "1";
  node.style.transform = "none";
}

export function useReveal(deps: readonly unknown[] = []) {
  useEffect(() => {
    const nodes = Array.from(document.querySelectorAll<HTMLElement>("[data-reveal]"));
    if (nodes.length === 0) return;

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion || !("IntersectionObserver" in window)) {
      nodes.forEach((node) => show(node));
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            show(entry.target as HTMLElement);
            observer.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.12, rootMargin: "0px 0px -8% 0px" }
    );

    // ⚠️ 这个 effect 会随 deps（查询数据到达）重跑，而 cleanup 会断开上一轮的 observer。
    // 上一版重跑时直接跳过所有已标记 revealDone 的节点——被断开观察、又还没显示的节点
    // 就永远停在透明态了。表现：首页除了首屏 hero，下面的区块全部看不见。
    // 正确语义是：「已显示的不再重播动画；还没显示的必须重新纳入观察」。
    let batch = 0;
    for (const node of nodes) {
      const fresh = node.dataset.revealDone === undefined;
      if (fresh) {
        node.dataset.revealDone = "";
        node.style.opacity = "0";
        node.style.transform = "translateY(26px)";
      } else if (node.style.opacity !== "0") {
        continue;                               // 已经显示过：不重播动画
      }
      // 未显示的节点（无论新旧）：视口内立即显示，视口外（重新）交给观察器。
      // observe() 对新目标会立刻回调一次当前相交状态，所以重跑间隙里滚进视口的也不会漏。
      if (node.getBoundingClientRect().top < window.innerHeight * 0.92) {
        void node.offsetWidth;                  // 强制回流，保证过渡跑得起来
        show(node, fresh ? (batch++ % 5) * 60 : 0);
      } else {
        observer.observe(node);
      }
    }

    // 兜底：本轮运行 3 秒后，仍未显示的一律强制显示。
    // 内容永远不允许被动画藏住——这是硬约束。重跑会重新武装这个定时器，
    // 所以最后一轮的兜底总是有效的。
    const rescue = window.setTimeout(() => {
      for (const node of nodes) if (node.style.opacity === "0") show(node);
    }, 3_000);

    return () => {
      observer.disconnect();
      window.clearTimeout(rescue);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
