import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router";
import { terminateSessionAndReturnHome } from "@/lib/session-actions";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ScrollToTop } from "@/components/common/ScrollToTop";

const mainItems = [
  ["/admin", "数据概览"],
  ["/admin/resources", "资源管理"],
  ["/admin/experts", "专家管理"],
  ["/admin/events", "学术活动管理"],
  ["/admin/journals", "期刊管理"],
  ["/admin/metadata-imports", "CSV 质量批次"],
  ["/admin/graph-updates", "图谱更新任务"],
  ["/admin/frontier", "前沿动态管理"],
  ["/admin/users", "用户管理"],
  ["/admin/publications", "学术成果管理"],
  ["/admin/feedback", "反馈管理"],
  ["/admin/partners", "合作伙伴管理"],
  ["/admin/friend-links", "友情链接管理"],
  ["/admin/help", "帮助 FAQ"],
  ["/admin/analytics", "数据分析"],
  ["/admin/audit", "操作审计"],
  ["/admin/llm-ops", "问答运行监控"],
  ["/admin/llm", "LLM 配置"]
] as const;

const subItems = [
  ["/admin/journal-reviews", "期刊评价管理"],
  ["/admin/consultations", "专家咨询管理"],
  ["/admin/roles", "系统权限与角色"],
  ["/admin/user-center", "用户个人中心管理"]
] as const;

export function AdminLayout() {
  // 移动端抽屉：默认收起。换页后自动关闭，避免点了菜单还挡着内容
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { pathname } = useLocation();
  useEffect(() => { setDrawerOpen(false); }, [pathname]);
  const [signOutOpen, setSignOutOpen] = useState(false);
  useEffect(() => {
    document.body.dataset.route = "admin";
    return () => { delete document.body.dataset.route; };
  }, []);
  return (
    <section className={`admin-shell ${drawerOpen ? "drawer-open" : ""}`}>
      <ScrollToTop />
      <div className="admin-mobile-toolbar">
        <button type="button" className="drawer-toggle" aria-label={drawerOpen ? "关闭菜单" : "打开菜单"} aria-expanded={drawerOpen} onClick={() => setDrawerOpen((value) => !value)}>{drawerOpen ? "✕" : "☰"}</button>
        <span>管理端导航</span>
      </div>
      <div className="drawer-mask" role="presentation" onClick={() => setDrawerOpen(false)} />
      <aside className="admin-side">
        <Link className="logo" to="/"><span>✦</span><b>学科智能体管理端</b></Link>
        <span className="admin-nav-label">平台管理</span>
        {mainItems.map(([to, label]) => (
          <NavLink key={to} end={to === "/admin"} to={to} className={({ isActive }) => isActive ? "active" : ""}>
            {label}
          </NavLink>
        ))}
        <span className="admin-nav-label">业务审核</span>
        {subItems.map(([to, label]) => (
          <NavLink key={to} to={to} className={({ isActive }) => isActive ? "active" : ""}>
            {label}
          </NavLink>
        ))}
        <Link className="admin-return" to="/">← 返回前台</Link>
        <button type="button" className="logout-btn" onClick={() => setSignOutOpen(true)}>
          退出管理端
        </button>
        <ConfirmDialog open={signOutOpen} title="退出管理端" description="确定要退出管理后台吗？" confirmText="退出登录" onConfirm={async () => { setSignOutOpen(false); await terminateSessionAndReturnHome(); }} onCancel={() => setSignOutOpen(false)} />
      </aside>
      <main className="admin-main"><Outlet /></main>
    </section>
  );
}
