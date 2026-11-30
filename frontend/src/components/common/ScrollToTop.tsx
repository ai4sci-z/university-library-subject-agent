import { useEffect, useRef } from "react";
import { useLocation, useNavigationType } from "react-router";

// 切换栏目后回到页面顶部。
//
// 单页应用换页时浏览器不会自动重置滚动位置，于是从「学科资源」滑到中间再点「期刊导航」，
// 新页面会停在同样的高度，看起来像是"没跳转"或"跳到了页面中间"。
//
// 三种情况分别处理：
//   1. 点导航进入新页面（PUSH / REPLACE）→ 回到顶部；
//   2. 点浏览器后退或前进（POP）→ 保留浏览器自己恢复的位置，符合用户预期；
//   3. 同一页内只是查询参数变化（如翻页、筛选）→ 也回到顶部，否则翻页后还停在上一页的底部。
export function ScrollToTop() {
  const { pathname, search, hash } = useLocation();
  const navigationType = useNavigationType();
  const previousPath = useRef(pathname);

  useEffect(() => {
    if (hash) {
      const frame = window.requestAnimationFrame(() => {
        const target = document.getElementById(decodeURIComponent(hash.slice(1)));
        target?.scrollIntoView({ block: "start", behavior: "auto" });
      });
      previousPath.current = pathname;
      return () => window.cancelAnimationFrame(frame);
    }

    // 后退/前进交给浏览器自己的滚动恢复，不要抢
    if (navigationType === "POP") {
      previousPath.current = pathname;
      return;
    }

    const changedPage = previousPath.current !== pathname;
    previousPath.current = pathname;

    // 换页立即回顶；同页仅参数变化（翻页、筛选）也回顶，避免停在上一页底部
    if (changedPage || search) {
      window.scrollTo({ top: 0, left: 0, behavior: "auto" });
      // 少数页面把滚动放在内部容器里（如知识图谱），一并归零
      document.querySelectorAll<HTMLElement>("[data-scroll-reset]").forEach((node) => {
        node.scrollTop = 0;
      });
    }
  }, [pathname, search, hash, navigationType]);

  return null;
}
