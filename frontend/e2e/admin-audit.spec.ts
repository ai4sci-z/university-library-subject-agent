import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

async function login(page: Page, role: "user" | "admin") {
  const username = role;
  await page.goto(`/login?role=${role}`);
  expect(["127.0.0.1", "localhost"]).toContain(new URL(page.url()).hostname);
  await page.getByPlaceholder(/账号/).fill(username);
  await page.getByPlaceholder("输入密码").fill("121212");
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login(?:\?|$)/);
}

test("操作审计页面仅管理员可见并可筛选刷新", async ({ browser }) => {
  // 两种角色使用独立浏览器上下文，避免普通用户退出后的异步会话清理与管理员
  // 登录页重渲染竞争，造成输入框不断 detached 的假失败。
  const userContext = await browser.newContext();
  const userPage = await userContext.newPage();
  await login(userPage, "user");
  await userPage.goto("/admin/audit");
  await expect(userPage.getByRole("heading", { name: "操作审计" })).toHaveCount(0);
  await userContext.close();

  const adminContext = await browser.newContext();
  const page = await adminContext.newPage();
  await login(page, "admin");
  const response = page.waitForResponse((item) => item.url().includes("audit.list"));
  await page.goto("/admin/audit");
  await expect(page.getByRole("heading", { name: "操作审计" })).toBeVisible();
  expect((await response).status()).toBe(200);
  const actorRequest = page.waitForRequest((item) => item.url().includes("audit.list") && item.url().includes("actorId"));
  await page.getByLabel("操作者用户 ID").fill("3");
  expect(decodeURIComponent((await actorRequest).url())).toContain("actorId");
  await expect(page.getByLabel("审计留存策略")).toContainText("180");
  await page.getByLabel("操作名称").fill("resource");
  await page.getByLabel("执行结果").selectOption("success");
  const refresh = page.getByRole("button", { name: /刷新结果|刷新中/ });
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect(page.getByText(/共 \d+ 条/)).toBeVisible();
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出 CSV", exact: true }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe("audit-log.csv");
  const path = await download.path();
  expect(path).not.toBeNull();
  const csv = await readFile(path!, "utf8");
  expect(csv.charCodeAt(0)).toBe(0xFEFF);
  expect(csv).toContain('"时间","操作者","角色","操作"');
  expect(csv).not.toContain('"beforeValue"');
  expect(csv).not.toContain('"ipHash"');
  await expect(page.getByRole("alert")).toHaveCount(0);
  await adminContext.close();
});
