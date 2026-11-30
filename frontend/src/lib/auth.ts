import type { UserRole } from "./constants";
import { API_ORIGIN } from "./api-config";

export interface CurrentUser {
  id: string;
  name: string;
  role: UserRole;
}

const STORAGE_KEY = "library-subject-agent-user";
const TOKEN_KEY = "library-subject-agent-token";
const REMEMBER_KEY = "library-subject-agent-remember";
const LEAVE_KEY = "library-subject-agent-left-at";

// 离站检测：页面卸载时记录时间戳。刷新会在数秒内重新加载（保留登录）；
// 离开站点较久后在同一标签页回来，视为一次新访问，会话级登录失效（「记住我」不受影响）。
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    try { window.sessionStorage.setItem(LEAVE_KEY, String(Date.now())); } catch { /* 忽略存储受限环境 */ }
  });
  try {
    const leftAt = Number(window.sessionStorage.getItem(LEAVE_KEY));
    if (leftAt && Date.now() - leftAt > 5_000) {
      window.sessionStorage.removeItem(STORAGE_KEY);
      window.sessionStorage.removeItem(TOKEN_KEY);
    }
    window.sessionStorage.removeItem(LEAVE_KEY);
  } catch { /* 忽略存储受限环境 */ }
}
let memoryUser: CurrentUser | null = null;
let memoryToken: string | null = null;

export function getStoredUser(): CurrentUser | null {
  try {
    // 会话级登录存 sessionStorage（关浏览器即失效）；勾选「记住我」才落 localStorage。
    // 历史版本曾无条件写 localStorage：没有「记住我」标记的持久登录一律视为过期并清除。
    if (!window.localStorage.getItem(REMEMBER_KEY) && window.localStorage.getItem(TOKEN_KEY)) {
      window.localStorage.removeItem(STORAGE_KEY);
      window.localStorage.removeItem(TOKEN_KEY);
    }
    const raw = window.sessionStorage.getItem(STORAGE_KEY) ?? window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return memoryUser;
    memoryUser = JSON.parse(raw) as CurrentUser;
    return memoryUser;
  } catch {
    // Some embedded browsers deny localStorage on file:// pages.
    // The in-memory fallback keeps the local demonstration usable.
    return memoryUser;
  }
}

export function mockLogin(role: Exclude<UserRole, "guest">): CurrentUser {
  const user: CurrentUser = {
    id: "1",
    name: role === "admin" ? "管理员" : role === "expert" ? "专家用户" : "用户1",
    role
  };
  memoryUser = user;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(user));
  } catch {
    // Keep the session in memory when file:// storage is unavailable.
  }
  return user;
}

export function storeSession(user: CurrentUser, token: string, remember = false) {
  memoryUser = user;
  memoryToken = token;
  try {
    // 通行做法：默认仅本次浏览器会话有效；勾选「记住我」才跨会话保留
    const target = remember ? window.localStorage : window.sessionStorage;
    const other = remember ? window.sessionStorage : window.localStorage;
    target.setItem(STORAGE_KEY, JSON.stringify(user));
    target.setItem(TOKEN_KEY, token);
    other.removeItem(STORAGE_KEY);
    other.removeItem(TOKEN_KEY);
    if (remember) window.localStorage.setItem(REMEMBER_KEY, "1");
    else window.localStorage.removeItem(REMEMBER_KEY);
  } catch {
    // Embedded file previews can deny localStorage; memory keeps the current session usable.
  }
}

export function getStoredToken() {
  try {
    memoryToken = window.sessionStorage.getItem(TOKEN_KEY) ?? window.localStorage.getItem(TOKEN_KEY) ?? memoryToken;
  } catch {
    // Use the memory fallback.
  }
  return memoryToken;
}

export function storeOAuthDisplayUser(user: CurrentUser) {
  memoryUser = user;
  memoryToken = null;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
    window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // OAuth authentication remains in its HttpOnly cookie.
  }
}

export function logout() {
  memoryUser = null;
  memoryToken = null;
  try {
    for (const storage of [window.sessionStorage, window.localStorage]) {
      storage.removeItem(STORAGE_KEY);
      storage.removeItem(TOKEN_KEY);
    }
    window.localStorage.removeItem(REMEMBER_KEY);
  } catch {
    // Nothing else to clear when the browser blocks file:// storage.
  }
}

export async function logoutEverywhere() {
  try {
    await fetch(`${API_ORIGIN}/auth/oauth/logout`, {
      method: "POST",
      credentials: "include"
    });
  } catch {
    // Local state is still cleared when the backend is unavailable.
  }
  logout();
}
