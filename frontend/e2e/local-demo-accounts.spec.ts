import { expect, test, type Browser, type Page } from "@playwright/test";

type Role = "user" | "expert" | "admin";

const DEMO_PASSWORD = "121212";
const API_ORIGIN = (process.env.E2E_API_ORIGIN ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const USER_KEY = "library-subject-agent-user";
const TOKEN_KEY = "library-subject-agent-token";

const accounts: readonly { username: string; role: Role }[] = [
  { username: "user", role: "user" },
  { username: "expert", role: "expert" },
  { username: "admin", role: "admin" }
];

const roleLabels: Record<Role, string> = {
  user: "用户登录",
  expert: "专家登录",
  admin: "管理员登录"
};

async function submitLogin(page: Page, username: string, entryRole: Role) {
  await page.goto(`/login?role=${entryRole}`);
  await expect(page.getByRole("button", { name: roleLabels[entryRole] })).toHaveAttribute("aria-pressed", "true");
  await page.getByPlaceholder(/账号/).fill(username);
  await page.getByPlaceholder("输入密码").fill(DEMO_PASSWORD);
  await page.getByLabel("保持登录").check();
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
}

async function withIsolatedPage(browser: Browser, run: (page: Page) => Promise<void>) {
  const context = await browser.newContext();
  try {
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}

test.describe.configure({ mode: "serial" });

test("本地演示账号通过真实 UI 登录后保持正确角色并通过 auth.me 校验", async ({ browser }) => {
  for (const account of accounts) {
    await withIsolatedPage(browser, async (page) => {
      await submitLogin(page, account.username, account.role);
      await expect(page).not.toHaveURL(/\/login(?:\?|$)/, { timeout: 20_000 });

      const storedRole = await page.evaluate((userKey) => {
        const raw = window.localStorage.getItem(userKey);
        if (!raw) return null;
        try {
          const value = JSON.parse(raw) as { role?: unknown };
          return typeof value.role === "string" ? value.role : null;
        } catch {
          return null;
        }
      }, USER_KEY);
      expect(storedRole, `${account.role} 登录后 localStorage 应保存对应角色`).toBe(account.role);

      // 令牌只在页面执行上下文内使用；返回给测试进程的只有状态与角色。
      const authProbe = await page.evaluate(async ({ apiOrigin, tokenKey }) => {
        const token = window.localStorage.getItem(tokenKey);
        if (!token) return { hasSession: false, status: 0, role: null as string | null };
        try {
          const response = await fetch(
            `${apiOrigin}/trpc/auth.me?input=${encodeURIComponent(JSON.stringify({ json: null }))}`,
            {
              headers: {
                authorization: `Bearer ${token}`,
                "x-local-auth-token": token
              }
            }
          );
          const body = response.ok ? await response.json() as {
            result?: { data?: { json?: { role?: unknown }; role?: unknown } };
          } : null;
          const data = body?.result?.data;
          const role = data?.json?.role ?? data?.role;
          return {
            hasSession: true,
            status: response.status,
            role: typeof role === "string" ? role : null
          };
        } catch {
          return { hasSession: true, status: 0, role: null as string | null };
        }
      }, { apiOrigin: API_ORIGIN, tokenKey: TOKEN_KEY });

      expect(authProbe.hasSession, `${account.role} 登录后应建立本地会话`).toBe(true);
      expect(authProbe.status, `${account.role} 会话应能访问受保护的 auth.me`).toBe(200);
      expect(authProbe.role, `auth.me 应返回 ${account.role} 角色`).toBe(account.role);
    });
  }
});

test("本地演示账号不能从错误角色入口登录", async ({ browser }) => {
  const mismatches = accounts.flatMap((account) =>
    accounts
      .filter((entry) => entry.role !== account.role)
      .map((entry) => ({ username: account.username, accountRole: account.role, entryRole: entry.role }))
  );

  for (const mismatch of mismatches) {
    await withIsolatedPage(browser, async (page) => {
      await submitLogin(page, mismatch.username, mismatch.entryRole);
      await expect(page.locator(".app-toast")).toContainText("登录入口与账号身份不匹配");
      await expect(page).toHaveURL(new RegExp(`/login\\?role=${mismatch.entryRole}(?:&|$)`));

      const sessionState = await page.evaluate(({ userKey, tokenKey }) => ({
        localUser: Boolean(window.localStorage.getItem(userKey)),
        localToken: Boolean(window.localStorage.getItem(tokenKey)),
        sessionUser: Boolean(window.sessionStorage.getItem(userKey)),
        sessionToken: Boolean(window.sessionStorage.getItem(tokenKey))
      }), { userKey: USER_KEY, tokenKey: TOKEN_KEY });
      expect(sessionState, `${mismatch.accountRole} 账号使用错误入口时不得签发会话`).toEqual({
        localUser: false,
        localToken: false,
        sessionUser: false,
        sessionToken: false
      });
    });
  }
});
