import { expect, test } from "@playwright/test";

test("问答令牌被其他设备顶掉后统一清除登录外观并说明原因", async ({ page }) => {
  await page.addInitScript(() => {
    window.sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900001", name: "会话一致性测试", role: "user" }));
    window.sessionStorage.setItem("library-subject-agent-token", "expired-by-new-login");
  });
  await page.route("**/api/chat/stream", async (route) => {
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ ok: false, message: "你的账号已在其他设备登录，本设备已自动退出。" })
    });
  });

  await page.goto("/chat");
  await expect(page.getByRole("button", { name: "退出" })).toBeVisible();
  await page.getByPlaceholder("请输入你的学术问题…").fill("验证会话状态");
  await page.locator(".send-btn").click();

  await expect(page).toHaveURL(/\/login\?reason=kicked$/, { timeout: 5_000 });
  await expect(page.getByText(/账号已在其他设备登录|本设备已自动退出/).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "登录", exact: true })).toBeVisible();
  const stored = await page.evaluate(() => ({
    user: window.sessionStorage.getItem("library-subject-agent-user"),
    token: window.sessionStorage.getItem("library-subject-agent-token")
  }));
  expect(stored).toEqual({ user: null, token: null });
});
