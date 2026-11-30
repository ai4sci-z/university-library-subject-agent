import { expect, type Page } from "@playwright/test";

type Role = "user" | "expert" | "admin";
type CachedSession = { token: string; user: string };

const sessions = new Map<string, CachedSession>();
const TOKEN_KEY = "library-subject-agent-token";
const USER_KEY = "library-subject-agent-user";
const REMEMBER_KEY = "library-subject-agent-remember";

export async function gotoStable(page: Page, url: string) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      return;
    } catch (error) {
      lastError = error;
      const retryableNavigationRace = error instanceof Error && (
        error.message.includes("ERR_ABORTED")
        || error.message.includes("is interrupted by another navigation")
      );
      if (!retryableNavigationRace) throw error;
      // 失效会话触发的客户端重定向可能与测试的下一次 page.goto 竞争。
      // Chromium 对同一竞争有 ERR_ABORTED 与“被另一导航打断”两种文案；只重试
      // 这两类明确的导航取消，不吞掉 DNS、超时或 HTTP 故障。
      await page.waitForTimeout(100 * (attempt + 1));
    }
  }
  throw lastError;
}

export async function loginWithCachedSession(page: Page, input: {
  baseURL?: string;
  username: string;
  password: string;
  role?: Role;
}) {
  const baseURL = input.baseURL?.replace(/\/$/, "") ?? "";
  const role = input.role ?? "user";
  const cacheKey = `${baseURL}:${role}:${input.username}`;
  const cached = sessions.get(cacheKey);

  if (cached) {
    await gotoStable(page, baseURL || "/");
    await page.evaluate(({ token, user, tokenKey, userKey, rememberKey }) => {
      window.localStorage.setItem(tokenKey, token);
      window.localStorage.setItem(userKey, user);
      window.localStorage.setItem(rememberKey, "1");
    }, { ...cached, tokenKey: TOKEN_KEY, userKey: USER_KEY, rememberKey: REMEMBER_KEY });
    await page.reload();
    await expect.poll(() => page.evaluate((tokenKey) => window.localStorage.getItem(tokenKey), TOKEN_KEY))
      .not.toBeNull();
    // 生产采用单账号会话版本：其他测试重新登录或显式退出后，进程内缓存的 JWT
    // 可能已经失效。必须向真实后端校验，不能只看 localStorage 里“还有字符串”就假绿。
    // 校验放在浏览器上下文中完成：Playwright APIRequest 在超时时会把
    // Authorization 请求头打进错误日志，使本应只存在浏览器内的 JWT 泄漏到 CI 产物。
    const validationOk = await page.evaluate(async ({ token }) => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await fetch(`/trpc/auth.me?input=${encodeURIComponent(JSON.stringify({ json: null }))}`, {
          headers: {
            authorization: `Bearer ${token}`,
            "x-local-auth-token": token
          },
          signal: controller.signal
        });
        return response.ok;
      } catch {
        return false;
      } finally {
        window.clearTimeout(timer);
      }
    }, { token: cached.token });
    if (validationOk) return;
    sessions.delete(cacheKey);
    await page.evaluate(({ tokenKey, userKey, rememberKey }) => {
      window.localStorage.removeItem(tokenKey);
      window.localStorage.removeItem(userKey);
      window.localStorage.removeItem(rememberKey);
      window.sessionStorage.removeItem(tokenKey);
      window.sessionStorage.removeItem(userKey);
    }, { tokenKey: TOKEN_KEY, userKey: USER_KEY, rememberKey: REMEMBER_KEY });
  }

  await gotoStable(page, `${baseURL}/login?role=${role}`);
  const usernameInput = page.getByPlaceholder(/账号/);
  await expect(usernameInput).toBeVisible();
  await usernameInput.fill(input.username);
  await page.getByPlaceholder("输入密码").fill(input.password);
  await page.getByLabel("保持登录").check();
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:\?|$)/, { timeout: 20_000 });

  const session = await page.evaluate(({ tokenKey, userKey }) => ({
    token: window.localStorage.getItem(tokenKey) ?? "",
    user: window.localStorage.getItem(userKey) ?? ""
  }), { tokenKey: TOKEN_KEY, userKey: USER_KEY });
  expect(session.token, "真实登录后必须持久化认证令牌").not.toBe("");
  expect(session.user, "真实登录后必须持久化用户信息").not.toBe("");
  sessions.set(cacheKey, session);
}
