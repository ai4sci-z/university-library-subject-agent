import { expect, test } from "@playwright/test";

test("专家工作台接口失败时不把故障显示成零咨询或待认证", async ({ page }) => {
  await page.addInitScript(() => {
    window.sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "qa-expert", name: "测试专家", role: "expert" }));
    window.sessionStorage.setItem("library-subject-agent-token", "test-only-expert-session");
  });
  await page.route(/\/trpc\/(experts\.myProfile|consultations\.listAssigned)/, async (route) => {
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { message: "test-only unavailable" } }) });
  });

  await page.goto("/expert");
  await expect(page.getByRole("alert")).toContainText("工作台数据读取不完整");
  await expect(page.getByText("咨询会话").locator("..").locator("b")).toHaveText("—");
  await expect(page.getByText("专家认证").locator("..").locator("b")).toHaveText("—");
  await expect(page.getByText("待确认", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "重新读取" })).toBeVisible();
});
