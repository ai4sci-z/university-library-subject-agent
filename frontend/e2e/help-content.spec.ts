import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

test("帮助文章从管理端维护到公开四类页面形成零 mock 闭环且治理元数据仅在后台可见", async ({ browser, baseURL }) => {
  test.setTimeout(90_000);
  const marker = `e2e-帮助内容-${Date.now()}`;
  const source = `https://help.example.edu/${Date.now()}`;
  const context = await browser.newContext({ baseURL });
  const admin = await context.newPage();
  await loginWithCachedSession(admin, { username: process.env.PUBLIC_ADMIN_USERNAME ?? "admin", password: process.env.PUBLIC_ADMIN_PASSWORD ?? "121212", role: "admin" });
  await admin.goto("/admin/help");
  await admin.getByRole("button", { name: "+ 新增帮助文章" }).click();
  const dialog = admin.getByRole("dialog", { name: "新增帮助文章" });
  await dialog.getByLabel("文章标题 / 常见问题").fill(`${marker} 如何核验来源？`);
  await dialog.getByLabel("栏目").selectOption("数据溯源");
  await dialog.getByLabel("摘要").fill("使用来源入口与最后复核时间核验帮助内容。");
  await dialog.getByLabel("完整正文").fill("本条帮助正文由自动化测试自制，用来验证后台维护与前台真实读取，不包含任何第三方受保护正文。");
  await dialog.getByLabel("内容来源").fill("自动化测试数据治理说明");
  await dialog.getByLabel("官方来源（HTTPS，可选）").fill(source);
  await dialog.getByLabel("操作步骤（每行一项）").fill("查看内容来源\n打开官方入口\n核对最后复核时间");
  await dialog.getByLabel("相关问题（每行一项）").fill("资源数据来自哪里？");
  await dialog.getByLabel("权利与使用说明").fill("自制测试说明，仅用于自动化验收。");
  const created = admin.waitForResponse((response) => response.url().includes("faqs.create"));
  await dialog.getByRole("button", { name: "保存文章" }).click();
  expect((await created).status()).toBe(200);
  const row = admin.locator(".admin-table tr", { hasText: marker });
  await expect(row).toContainText("自动化测试数据治理说明");
  await expect(row).toContainText("已发布");
  await expect(admin.getByRole("dialog", { name: "新增帮助文章" })).toHaveCount(0);

  const publicPage = await context.newPage();
  await publicPage.goto("/help");
  await publicPage.getByRole("button", { name: /数据溯源/ }).click();
  const article = publicPage.locator("details", { hasText: marker });
  await expect(article).toBeVisible();
  if (!(await article.evaluate((element) => (element as HTMLDetailsElement).open))) {
    await article.locator("summary").click();
  }
  await expect(article).toHaveAttribute("open", "");
  await expect(article).toContainText("查看内容来源");
  await expect(article.locator(".help-provenance")).toHaveCount(0);
  await expect(article.locator("dt", { hasText: /内容来源|最后复核|使用说明/ })).toHaveCount(0);
  await expect(article.getByRole("link", { name: "自动化测试数据治理说明" })).toHaveCount(0);
  await expect(article.getByText("自制测试说明，仅用于自动化验收。", { exact: true })).toHaveCount(0);
  await expect(publicPage.getByText("正式系统建议接入学校馆藏", { exact: false })).toHaveCount(0);

  await admin.bringToFront();
  await row.getByRole("button", { name: "编辑" }).click();
  const editDialog = admin.getByRole("dialog", { name: "编辑帮助文章" });
  await editDialog.getByLabel("摘要").fill("修订后摘要：来源、复核时间与操作步骤均可追溯。");
  const updated = admin.waitForResponse((response) => response.url().includes("faqs.update"));
  await editDialog.getByRole("button", { name: "保存修订" }).click();
  expect((await updated).status()).toBe(200);
  await publicPage.bringToFront();
  await publicPage.reload();
  await publicPage.getByRole("button", { name: /数据溯源/ }).click();
  const revisedArticle = publicPage.locator("details", { hasText: marker });
  if (!(await revisedArticle.evaluate((element) => (element as HTMLDetailsElement).open))) {
    await revisedArticle.locator("summary").click();
  }
  await expect(revisedArticle.getByText(/修订后摘要/)).toBeVisible();

  await admin.bringToFront();
  await admin.locator(".admin-table tr", { hasText: marker }).getByRole("button", { name: "撤回" }).click();
  await admin.getByRole("alertdialog", { name: "撤回帮助文章" }).getByRole("button", { name: "撤回", exact: true }).click();
  await expect(admin.locator(".admin-table tr", { hasText: marker })).toContainText("草稿 / 已撤回");
  await publicPage.bringToFront();
  await publicPage.reload();
  await publicPage.getByRole("button", { name: /数据溯源/ }).click();
  await expect(publicPage.getByText(marker)).toHaveCount(0);
  await context.close();
});

test("帮助中心窄屏四分类和任务内容没有横向溢出", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto("/help");
  await expect(page.getByRole("heading", { name: "帮助中心" })).toBeVisible();
  for (const category of ["使用指南", "功能介绍", "数据溯源", "账户问题"]) {
    await expect(page.getByRole("button", { name: new RegExp(category) })).toBeVisible();
  }
  const overflow = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }));
  expect(overflow.document, "390px 帮助中心不得产生页面级横向滚动").toBeLessThanOrEqual(overflow.viewport + 1);
  await context.close();
});
