import { useEffect, useState } from "react";
import { api, canUseApi } from "@/lib/api";
import { getStoredToken, getStoredUser, logout, storeOAuthDisplayUser, type CurrentUser } from "@/lib/auth";

export function emitAuthChange() {
  window.dispatchEvent(new Event("auth-change"));
}

export function useAuth(): { user: CurrentUser | null; isAdmin: boolean; isExpert: boolean; isAuthed: boolean } {
  const [user, setUser] = useState<CurrentUser | null>(() => getStoredUser());
  useEffect(() => {
    let cancelled = false;
    const syncRemote = async () => {
      if (!canUseApi()) return;
      const localToken = getStoredToken();
      const [oauthResult, localResult] = await Promise.allSettled([
        api.auth.oauthMe.query(),
        localToken ? api.localAuth.currentUser.query() : Promise.resolve(null)
      ]);
      if (cancelled) return;
      // 单设备互踢：本地会话被更晚的登录顶掉时，后端会用这句固定文案拒绝。
      // 此时要立刻清掉本地凭证并送回登录页说明原因——
      // 否则界面还挂着旧登录态，用户每点一下都是一个 401，比直接退出更困惑。
      if (localResult.status === "rejected" && getStoredToken()) {
        const message = String((localResult.reason as Error | undefined)?.message ?? "");
        if (message.includes("其他设备登录")) {
          logout();
          setUser(null);
          if (!window.location.pathname.startsWith("/login")) {
            window.location.assign("/login?reason=kicked");
          }
          return;
        }
      }
      const oauthPayload = oauthResult.status === "fulfilled"
        ? oauthResult.value as { user: { id: number; name: string; role: CurrentUser["role"] } | null }
        : null;
      const localPayload = localResult.status === "fulfilled"
        ? localResult.value as { id: number; name: string; role: CurrentUser["role"] }
        : null;
      const remoteUser = oauthPayload?.user ?? localPayload;
      if (remoteUser) {
        const current = { id: String(remoteUser.id), name: remoteUser.name, role: remoteUser.role };
        if (oauthPayload?.user) storeOAuthDisplayUser(current);
        setUser(current);
      } else if (oauthResult.status === "fulfilled" && !getStoredToken()) {
        logout();
        setUser(null);
      }
    };
    const sync = () => {
      setUser(getStoredUser());
      void syncRemote();
    };
    window.addEventListener("storage", sync);
    window.addEventListener("auth-change", sync);
    // 浏览器往返缓存（bfcache）恢复页面时强制重读登录态，避免退出后后退仍显示已登录界面
    window.addEventListener("pageshow", sync);
    void syncRemote();
    return () => {
      cancelled = true;
      window.removeEventListener("storage", sync);
      window.removeEventListener("auth-change", sync);
      window.removeEventListener("pageshow", sync);
    };
  }, []);
  return {
    user,
    isAdmin: user?.role === "admin",
    isExpert: user?.role === "expert",
    isAuthed: Boolean(user)
  };
}
