import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router";
import { terminateSessionAndReturnHome } from "@/lib/session-actions";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ScrollToTop } from "@/components/common/ScrollToTop";

const items = [
  ["/expert", "工作台概览"],
  ["/expert/consultations", "咨询管理"],
  ["/expert/profile", "专家主页维护"]
] as const;

export function ExpertLayout() {
  // 移动端抽屉：默认收起。换页后自动关闭，避免点了菜单还挡着内容
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { pathname } = useLocation();
  useEffect(() => { setDrawerOpen(false); }, [pathname]);
  const [signOutOpen, setSignOutOpen] = useState(false);
  useEffect(() => {
    document.body.dataset.route = "expert";
    return () => { delete document.body.dataset.route; };
  }, []);
  return <section className={`admin-shell expert-shell ${drawerOpen ? "drawer-open" : ""}`}>
    <ScrollToTop />
    <div className="admin-mobile-toolbar">
      <button type="button" className="drawer-toggle" aria-label={drawerOpen ? "关闭菜单" : "打开菜单"} aria-expanded={drawerOpen} onClick={() => setDrawerOpen((value) => !value)}>{drawerOpen ? "✕" : "☰"}</button>
      <span>专家工作台导航</span>
    </div>
      <div className="drawer-mask" role="presentation" onClick={() => setDrawerOpen(false)} />
      <aside className="admin-side">
      <Link className="logo" to="/"><span>✦</span><b>学科专家工作台</b></Link>
      {items.map(([to, label]) => <NavLink key={to} end={to === "/expert"} to={to} className={({ isActive }) => isActive ? "active" : ""}>{label}</NavLink>)}
      <Link className="admin-return" to="/profile">← 返回个人中心</Link>
      <button type="button" className="logout-btn" onClick={() => setSignOutOpen(true)}>退出专家账号</button>
      <ConfirmDialog open={signOutOpen} title="退出专家账号" description="确定要退出专家工作台吗？" confirmText="退出登录" onConfirm={async () => { setSignOutOpen(false); await terminateSessionAndReturnHome(); }} onCancel={() => setSignOutOpen(false)} />
    </aside>
    <main className="admin-main"><Outlet /></main>
  </section>;
}
