import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

test("期刊官方入口、最新期次、许可状态、撤回恢复形成零 route-mock 闭环", async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  const marker = `期刊纵向切片-${Date.now()}`;
  const official = `https://journal.example.edu/${Date.now()}`;
  const context = await browser.newContext({ baseURL });
  const admin = await context.newPage();
  await loginWithCachedSession(admin, { username: process.env.PUBLIC_ADMIN_USERNAME ?? "admin", password: process.env.PUBLIC_ADMIN_PASSWORD ?? "121212", role: "admin" });
  await admin.goto("/admin/journals");
  await admin.getByRole("button", { name: /新增期刊/ }).click();
  const dialog = admin.getByRole("dialog", { name: "新增期刊" });
  await dialog.getByLabel("期刊名称").fill(marker);
  await dialog.getByLabel("英文名称").fill("Journal Navigation Vertical Slice");
  await dialog.getByLabel("ISSN", { exact: true }).fill("1234-5678");
  await dialog.getByLabel("eISSN").fill("8765-4321");
  await dialog.getByLabel("学科").selectOption({ label: "哲学" });
  await dialog.getByLabel("出版机构").fill("高校学术出版测试中心");
  await dialog.getByLabel("出版周期").fill("季刊");
  await dialog.getByLabel("语种").fill("中文");
  await dialog.getByLabel("期刊官网").fill(official);
  await dialog.getByLabel("官方投稿入口").fill(`${official}/submit`);
  await dialog.getByLabel("作者指南").fill(`${official}/authors`);
  await dialog.getByLabel("收录与索引").fill("平台测试索引、开放目录");
  await dialog.getByLabel("访问许可").selectOption("hybrid");
  await dialog.getByLabel("开放获取政策").fill("混合开放，逐篇核验");
  await dialog.getByLabel("许可证名称").fill("逐篇核验");
  await dialog.getByLabel("最新期次", { exact: true }).fill("Vol. 12, No. 3");
  await dialog.getByLabel("期次发布日期").fill("2026-08-01");
  await dialog.getByLabel("官方期次目录").fill(`${official}/issues/v12n3`);
  await dialog.getByLabel("元数据来源", { exact: true }).fill("期刊官方页面");
  await dialog.getByLabel("元数据来源链接").fill(`${official}/about`);
  await dialog.getByLabel("期刊简介").fill("平台自制验收简介，不包含第三方正文。");
  await dialog.getByLabel("收稿范围").fill("哲学理论、方法与跨学科研究。");
  await dialog.getByLabel("访问说明").fill("开放文章可从官方落地页访问，其余内容需要机构订阅。");
  await dialog.getByLabel("权利说明").fill("仅提供元数据和官方落地页，不缓存未经授权 PDF。");
  await dialog.getByLabel("最新期次文章目录").fill(`自制测试文章目录项 | 测试作者 | ${official}/articles/test | restricted`);
  await dialog.getByRole("button", { name: "保存并发布" }).click();
  const row = admin.locator(".admin-table tr", { hasText: marker }).first();
  await expect(row).toBeVisible();

  const page = await context.newPage();
  await page.goto("/journals?subject=哲学");
  await page.getByPlaceholder("搜索期刊名称、英文名或 ISSN").fill(marker);
  const card = page.locator(".journal-list article", { hasText: marker });
  await expect(card).toContainText("混合开放");
  await expect(card).toContainText("Vol. 12, No. 3");
  await card.getByRole("link", { name: "查看详情" }).click();
  await expect(page.getByText("混合开放", { exact: true })).toBeVisible();
  await expect(page.getByText("Vol. 12, No. 3", { exact: false })).toBeVisible();
  await expect(page.getByText("自制测试文章目录项")).toBeVisible();
  await expect(page.getByText("许可访问", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "官方落地页" })).toHaveAttribute("href", `${official}/articles/test`);
  await expect(page.getByText("仅提供元数据和官方落地页，不缓存未经授权 PDF。")).toBeVisible();
  await expect(page.getByRole("link", { name: /PDF|下载最新/ })).toHaveCount(0);

  await admin.bringToFront();
  await row.getByRole("button", { name: "撤回" }).click();
  await admin.getByRole("button", { name: "确认撤回" }).click();
  await expect(row).toContainText("已撤回");
  await page.bringToFront(); await page.goto("/journals?subject=哲学"); await page.getByPlaceholder("搜索期刊名称、英文名或 ISSN").fill(marker);
  await expect(page.locator(".journal-list article", { hasText: marker })).toHaveCount(0);

  await admin.bringToFront();
  await row.getByRole("button", { name: "恢复发布" }).click();
  await expect(row).toContainText("已发布");
  await page.bringToFront(); await page.reload();
  await expect(page.locator(".journal-list article", { hasText: marker })).toBeVisible();
  await context.close();
});

test("期刊详情在 390px 窄屏无横向溢出", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/journals?subject=哲学");
  await expect(page.locator(".journal-list")).toBeVisible();
  const width = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  expect(width.scroll).toBeLessThanOrEqual(width.client + 1);
});
