import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, NavLink, useNavigate } from "react-router";
import { api, canUseApi } from "@/lib/api";
import { terminateSessionAndReturnHome } from "@/lib/session-actions";
import { useAuth } from "@/hooks/useAuth";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { PersonAvatar } from "@/components/common/PersonAvatar";

const navItems = [
  ["/", "首页"],
  ["/resources", "学科资源"],
  ["/chat", "智能问答"],
  ["/journals", "期刊导航"],
  ["/events", "学术活动"],
  ["/frontier", "前沿动态"],
  ["/graph", "知识图谱"],
  ["/experts", "专家学者"],
  ["/help", "帮助"]
] as const;

export function Header() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const notificationsQuery = useQuery({
    queryKey: ["my-notifications"],
    queryFn: () => api.notifications.listMine.query(),
    enabled: canUseApi() && Boolean(user),
    refetchInterval: 60_000,
    retry: 1
  });
  const expertProfileQuery = useQuery({
    queryKey: ["expert-my-profile"],
    queryFn: () => api.experts.myProfile.query(),
    enabled: canUseApi() && user?.role === "expert",
    retry: 1
  });
  const notificationItems = notificationsQuery.data?.items ?? [];
  // 未读数来自服务端统计（面板只拉最近 30 条，靠前端数会低估）；徽标封顶 99+
  const unreadCount = notificationsQuery.data?.unreadTotal ?? 0;
  const unreadBadge = unreadCount > 99 ? "99+" : String(unreadCount);
  const markRead = useMutation({
    mutationFn: (id: number) => api.notifications.markRead.mutate({ id }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["my-notifications"] })
  });
  const markAllRead = useMutation({
    mutationFn: () => api.notifications.markAllRead.mutate(),
    onSuccess: () => client.invalidateQueries({ queryKey: ["my-notifications"] })
  });
  // 投稿类通知进入对应的结果分组；当前通知表没有业务记录 ID，不能伪造“精确记录”链接。
  // 待通知契约增加 targetType/targetId 后，结果卡已预留稳定 id 可直接承接精确深链。
  const notificationTarget = (type: string) => {
    if (type === "event") return "/profile?tab=报名活动";
    if (type === "feedback") return "/profile?tab=反馈记录&group=feedback";
    if (type === "report") return "/profile?tab=反馈记录&group=reports";
    if (type === "journal-review") return "/profile?tab=反馈记录&group=journalReviews";
    if (type === "consultation") return "/profile?tab=反馈记录";
    return "/profile";
  };
  // 相对时间：通知讲究时效，「3 分钟前」比裸时间戳可读得多
  const relativeTime = (value: string | Date) => {
    const time = new Date(value).getTime();
    if (!Number.isFinite(time)) return "";
    const diff = Date.now() - time;
    if (diff < 60_000) return "刚刚";
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
    const d = new Date(time);
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  };

  useEffect(() => {
    document.body.dataset.auth = user ? "true" : "false";
  }, [user]);

  // 点击面板外部或按 ESC 关闭通知下拉（通行交互习惯）
  useEffect(() => {
    if (!notificationsOpen) return;
    const onPointer = (event: MouseEvent) => {
      if (!(event.target as HTMLElement).closest("[data-notifications]")) setNotificationsOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setNotificationsOpen(false); };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [notificationsOpen]);

  const signOut = async () => {
    setSignOutOpen(false);
    setMobileOpen(false);
    await terminateSessionAndReturnHome();
  };

  const handleSearchTrigger = () => {
    setSearchOpen((value) => !value);
  };

  return (
    <header className={`topbar${searchOpen ? " search-open" : ""}`}>
      <Link className="logo" to="/" aria-label="学科智能体服务首页" onClick={() => setMobileOpen(false)}>
        <span>✦</span><b>学科智能体服务</b>
      </Link>
      <nav id="mainNav" aria-label="主导航">
        {navItems.map(([to, label]) => <NavLink key={to} end={to === "/"} to={to}>{label}</NavLink>)}
      </nav>
      <div className="top-actions">
        <div className="header-search-shell">
          <button
            className="icon-btn header-search-trigger"
            type="button"
            onClick={handleSearchTrigger}
            aria-label="搜索"
            aria-expanded={searchOpen}
          >
            <SearchIcon />
          </button>
          {searchOpen ? (
            <form
              className="header-search-form"
              onSubmit={(event) => {
                event.preventDefault();
                const keyword = searchTerm.trim();
                setSearchOpen(false);
                setSearchTerm("");
                navigate(keyword ? `/resources?keyword=${encodeURIComponent(keyword)}` : "/resources");
              }}
            >
              <input
                autoFocus
                value={searchTerm}
                onChange={(event) => setSearchTerm(event.target.value)}
                onBlur={() => { if (!searchTerm.trim()) setSearchOpen(false); }}
                placeholder="搜索学科资源…"
                className="h-9 w-44 rounded-full border border-slate-200 bg-slate-50 px-3.5 text-xs outline-none transition focus:border-sky-300 focus:bg-white"
              />
              <button className="icon-btn header-search-submit" type="submit" aria-label="执行搜索"><SearchIcon /></button>
            </form>
          ) : null}
        </div>
        {user ? (
          <>
            {user.role === "admin" ? (
              <Link className="admin-entry" to="/admin" aria-label="进入管理员工作台">
                <span className="workspace-entry-full">管理员工作台</span>
                <span className="workspace-entry-short" aria-hidden="true">管理台</span>
              </Link>
            ) : null}
            {user.role === "expert" ? (
              <Link className="admin-entry" to="/expert" aria-label="进入专家工作台">
                <span className="workspace-entry-full">专家工作台</span>
                <span className="workspace-entry-short" aria-hidden="true">专家台</span>
              </Link>
            ) : null}
            <div className="relative flex items-center self-center" data-notifications>
              <button
                type="button"
                className="icon-btn"
                aria-label={`站内通知，${unreadCount} 条未读`}
                onClick={() => setNotificationsOpen((value) => !value)}
              >
                <span className="notification-anchor"><BellIcon />{unreadCount > 0 ? <i className="notification-badge">{unreadBadge}</i> : null}</span>
              </button>
              {notificationsOpen ? (
                <div className="notification-panel absolute right-0 top-11 z-50 w-80 rounded-xl border border-slate-200 bg-white p-2 shadow-xl">
                  <div className="flex items-center justify-between px-2 py-1">
                    <b className="text-sm">站内通知</b>
                    {unreadCount > 0 ? (
                      <button
                        type="button"
                        className="text-xs text-[#1789ee] hover:underline disabled:opacity-50"
                        disabled={markAllRead.isPending}
                        onClick={() => markAllRead.mutate()}
                      >全部已读</button>
                    ) : null}
                  </div>
                  {notificationItems.length === 0 ? <p className="px-2 py-3 text-sm text-slate-500">暂无通知。</p> : null}
                  <div className="max-h-80 overflow-y-auto">
                    {notificationItems.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`block w-full rounded-lg px-2 py-2 text-left text-sm hover:bg-slate-50 ${item.read ? "text-slate-400" : "text-slate-700"}`}
                        onClick={() => {
                          if (!item.read) markRead.mutate(item.id);
                          setNotificationsOpen(false);
                          navigate(notificationTarget(item.notificationType));
                        }}
                      >
                        <span className="flex items-baseline justify-between gap-2">
                          <b className="block">{item.read ? "" : "● "}{item.title}</b>
                          <em className="shrink-0 text-[11px] not-italic text-slate-400">{relativeTime(item.createdAt)}</em>
                        </span>
                        <span className="block text-xs">{item.content}</span>
                      </button>
                    ))}
                  </div>
                  {notificationItems.length > 0 ? (
                    <Link
                      className="block rounded-lg px-2 py-2 text-center text-xs text-[#1789ee] hover:bg-slate-50"
                      to="/profile?tab=反馈记录"
                      onClick={() => setNotificationsOpen(false)}
                    >前往个人中心查看相关记录</Link>
                  ) : null}
                </div>
              ) : null}
            </div>
            <Link className="header-avatar-link" to="/profile" aria-label="个人中心">
              <PersonAvatar name={user.name} imageUrl={expertProfileQuery.data?.avatarUrl ?? undefined} className="avatar" />
            </Link>
            <button type="button" className="header-signout" onClick={() => setSignOutOpen(true)}>退出</button>
            <ConfirmDialog open={signOutOpen} title="退出登录" description="确定要退出当前账号吗？" confirmText="退出登录" onConfirm={signOut} onCancel={() => setSignOutOpen(false)} />
          </>
        ) : (
          <Link className="login-link" to="/login">登录</Link>
        )}
        <button
          type="button"
          className="mobile-menu-button"
          aria-label={mobileOpen ? "关闭导航菜单" : "打开导航菜单"}
          aria-expanded={mobileOpen}
          onClick={() => setMobileOpen((value) => !value)}
        >
          {mobileOpen ? "×" : "☰"}
        </button>
      </div>
      {mobileOpen ? (
        <nav className="mobile-nav" aria-label="移动端导航">
          {navItems.map(([to, label]) => <NavLink key={to} end={to === "/"} to={to} onClick={() => setMobileOpen(false)}>{label}</NavLink>)}
          {user?.role === "admin" ? <Link to="/admin" onClick={() => setMobileOpen(false)}>管理员工作台</Link> : null}
          {user?.role === "expert" ? <Link to="/expert" onClick={() => setMobileOpen(false)}>专家工作台</Link> : null}
          {user
            ? <>
                <Link to="/profile" onClick={() => setMobileOpen(false)}>个人中心</Link>
                <button type="button" className="mobile-signout" onClick={() => { setMobileOpen(false); setSignOutOpen(true); }}>退出登录</button>
              </>
            : <Link to="/login" onClick={() => setMobileOpen(false)}>登录 / 注册</Link>}
        </nav>
      ) : null}
    </header>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <circle cx="10.5" cy="10.5" r="6.2" />
      <path d="m15.3 15.3 5.2 5.2" />
    </svg>
  );
}

function BellIcon() {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M18 8.4a6 6 0 1 0-12 0c0 6-2.4 7.2-2.4 7.2h16.8S18 14.4 18 8.4Z" />
      <path d="M13.9 19.2a2.2 2.2 0 0 1-3.8 0" />
    </svg>
  );
}
