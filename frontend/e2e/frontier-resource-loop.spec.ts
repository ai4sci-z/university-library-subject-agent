import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

test("学科资源前沿导读审核公开且不混入独立前沿动态栏目", async ({ browser, baseURL }) => {
  test.setTimeout(90_000);
  const marker = `e2e-资源前沿-${Date.now()}`;
  const sourceUrl = `https://science.example.edu/topics/${Date.now()}`;
  const context = await browser.newContext({ baseURL });
  const admin = await context.newPage();
  await loginWithCachedSession(admin, { username: process.env.PUBLIC_ADMIN_USERNAME ?? "admin", password: process.env.PUBLIC_ADMIN_PASSWORD ?? "121212", role: "admin" });
  await admin.goto("/admin/resources");
  await admin.getByRole("button", { name: /新增资源/ }).click();
  const dialog = admin.getByRole("dialog", { name: "新增资源" });
  await dialog.getByLabel("资源标题").fill(marker);
  await dialog.getByLabel("学科分类").selectOption({ label: "理学" });
  await dialog.getByLabel("资源类型").selectOption("frontier");
  await dialog.getByLabel("权威来源机构").fill("高校理学前沿测试中心");
  await dialog.getByLabel("出版 / 发布年份").fill("2026");
  await dialog.getByLabel("专题导读").fill("自制的学科前沿专题导读，说明研究背景、关键问题和权威追踪入口。");
  await dialog.getByLabel("官方来源入口").fill(sourceUrl);
  await dialog.getByLabel("访问与权利状态").selectOption("official_link_only");
  await dialog.getByRole("button", { name: "保存并提交审核" }).click();
  const row = admin.locator(".admin-table tr", { hasText: marker }).first();
  await row.getByRole("button", { name: "通过" }).click();
  await expect(row).toContainText("已发布");
  await context.close();

  const publicContext = await browser.newContext({ baseURL });
  const page = await publicContext.newPage();
  await page.goto(`/resources?keyword=${encodeURIComponent(marker)}&subject=全部学科&type=frontier`);
  await page.locator(".resource-card", { hasText: marker }).getByRole("link", { name: "详情" }).click();
  await expect(page.getByText("高校理学前沿测试中心", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "访问官方资源页" })).toHaveAttribute("href", sourceUrl);
  await page.goto(`/frontier?keyword=${encodeURIComponent(marker)}`);
  await expect(page.getByText(marker, { exact: true })).toHaveCount(0);
  await publicContext.close();
});
