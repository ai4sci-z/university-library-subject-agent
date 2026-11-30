import { api, canUseApi } from "./api";
import { getStoredToken, logoutEverywhere } from "./auth";

/**
 * 先在服务端撤销本地 JWT 批次，再清理浏览器状态。
 * 即便后端暂时不可达，也必须继续本地退出，避免把用户困在失效会话中。
 */
export async function terminateSession() {
  if (canUseApi() && getStoredToken()) {
    try {
      await api.auth.logout.mutate();
    } catch {
      // logoutEverywhere 仍会清理本地令牌；服务恢复后旧令牌按原有效期处理。
    }
  }
  await logoutEverywhere();
}

/**
 * Reload the public shell only after credentials are cleared so protected-route
 * redirects and stale auth queries cannot race the intended home-page landing.
 */
export async function terminateSessionAndReturnHome() {
  await terminateSession();
  window.location.replace("/");
}
