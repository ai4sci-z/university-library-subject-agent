import { expect, test, type Page, type Route } from "@playwright/test";

const article = {
  id: 88001,
  type: "使用指南",
  question: "如何完成一次资源收藏？",
  summary: "登录后从资源列表进入详情，再使用收藏按钮。",
  answer: "收藏成功后，可在个人中心的收藏资源栏目继续查看。",
  steps: ["打开学科资源", "进入资源详情", "点击收藏资源"],
  relatedQuestions: ["如何查找已收藏资源？"],
  sourceName: "仅供后台治理的来源名称",
  sourceUrl: "https://governance.example.edu/help/88001",
  rightsNote: "仅供后台治理的使用说明",
  reviewedAt: "2026-08-22T02:00:00.000Z",
  updatedAt: "2026-08-22T02:00:00.000Z"
};
const secondArticle = {
  ...article,
  id: 88002,
  question: "平台包含哪些核心模块？",
  summary: "平台按学术服务场景组织公开模块。",
  answer: "核心模块包括资源、问答、期刊、活动、前沿、图谱、专家和帮助。",
  steps: [],
  relatedQuestions: []
};
const helpArticles = [
  article,
  secondArticle,
  ...Array.from({ length: 14 }, (_, index) => ({
    ...article,
    id: 88100 + index,
    question: `帮助条目 ${String(index + 1).padStart(2, "0")}：如何完成常用操作？`,
    summary: `不应在公开页重复展示的摘要 ${index + 1}`,
    answer: `这是第 ${index + 1} 条帮助内容的正式答案。`
  }))
];

function procedures(route: Route): string[] {
  return decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
}

async function installHelpFixtures(page: Page) {
  await page.route("**/trpc/**", async (route) => {
    const results = procedures(route).map((procedure) => {
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return null;
      if (procedure === "faqs.list") return { items: helpArticles, page: 1, pageSize: 100, total: helpArticles.length };
      return null;
    });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(results.map((data) => ({ result: { data } })))
    });
  });
}

test("公开帮助文章只展示任务内容，不泄露后台来源、复核和使用说明元数据", async ({ page }) => {
  await installHelpFixtures(page);
  await page.goto("/help");

  const visibleArticle = page.locator(".help-article", { hasText: article.question });
  const firstToggle = visibleArticle.getByRole("button", { name: article.question, exact: true });
  const firstContent = visibleArticle.locator(".help-article-content");
  await expect(visibleArticle).toBeVisible();
  await expect(firstToggle).toHaveAttribute("aria-expanded", "false");
  await expect(firstToggle.locator("svg")).toHaveClass(/lucide-chevron-right/);
  await expect(firstContent).toBeHidden();
  await expect(firstToggle).toHaveAttribute("aria-controls", await firstContent.getAttribute("id") ?? "");
  await expect(visibleArticle.getByText(article.summary, { exact: true })).toHaveCount(0);
  await expect(visibleArticle.getByText(article.answer, { exact: true })).toBeHidden();
  await expect(page.getByRole("button", { name: "在线反馈" })).toBeVisible();

  await expect(visibleArticle.locator(".help-provenance")).toHaveCount(0);
  await expect(visibleArticle.getByText(article.sourceName, { exact: true })).toHaveCount(0);
  await expect(visibleArticle.getByText(article.rightsNote, { exact: true })).toHaveCount(0);
  await expect(visibleArticle.getByRole("link", { name: article.sourceName })).toHaveCount(0);
  await expect(visibleArticle.locator("dt", { hasText: /内容来源|最后复核|使用说明/ })).toHaveCount(0);
  await expect(page.getByText("本栏目目录", { exact: true })).toHaveCount(0);

  const secondToggle = page.getByRole("button", { name: secondArticle.question, exact: true });
  await expect(secondToggle).toHaveAttribute("aria-expanded", "false");
  await expect(secondToggle.locator("svg")).toHaveClass(/lucide-chevron-right/);
  await expect(page.getByText(secondArticle.answer, { exact: true })).toBeHidden();
  await firstToggle.click();
  await expect(firstToggle).toHaveAttribute("aria-expanded", "true");
  await expect(firstToggle.locator("svg")).toHaveClass(/lucide-minus/);
  await expect(visibleArticle.getByText(article.summary, { exact: true })).toHaveCount(0);
  await expect(visibleArticle.getByText(article.answer, { exact: true })).toBeVisible();
  await expect(visibleArticle.getByRole("listitem")).toHaveText(article.steps);
  await expect(visibleArticle.getByRole("button", { name: article.relatedQuestions[0] })).toBeVisible();
  await firstToggle.click();
  await expect(firstToggle).toHaveAttribute("aria-expanded", "false");
  await expect(firstContent).toBeHidden();
  await expect(page.getByText(article.answer, { exact: true })).toBeHidden();
});

test("公开帮助文章在 390px 窄屏保留完整任务路径且无横向溢出", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installHelpFixtures(page);
  await page.goto("/help");

  await expect(page.getByRole("heading", { name: "帮助中心" })).toBeVisible();
  for (const category of ["使用指南", "功能介绍", "数据溯源", "账户问题"]) {
    await expect(page.getByRole("button", { name: new RegExp(category) })).toBeVisible();
  }
  await expect(page.locator(".help-steps").first()).toBeHidden();
  await expect(page.locator(".help-related").first()).toBeHidden();
  await expect(page.getByText("本栏目目录", { exact: true })).toHaveCount(0);
  await expect(page.locator(".guide-card")).toHaveCount(0);
  await expect(page.getByText(article.summary, { exact: true })).toHaveCount(0);
  const toggles = page.locator(".help-article-toggle");
  for (let index = 0; index < await toggles.count(); index += 1) {
    const controlledId = await toggles.nth(index).getAttribute("aria-controls");
    expect(controlledId).toBeTruthy();
    await expect(page.locator(`#${controlledId}`)).toHaveCount(1);
    const box = await toggles.nth(index).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeLessThanOrEqual(342);
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});

test("公开帮助文章在 1440px 桌面布局保持分类、问答和反馈主层级", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installHelpFixtures(page);
  await page.goto("/help");

  const layout = page.locator(".help-layout");
  const categories = layout.getByRole("complementary", { name: "帮助分类" });
  const panel = page.locator(".faq-panel");
  await expect(categories).toBeVisible();
  await expect(page.locator(".help-article", { hasText: article.question })).toBeVisible();
  await expect(page.getByRole("button", { name: "在线反馈" })).toBeVisible();
  await expect(page.locator(".help-provenance")).toHaveCount(0);
  await expect(page.locator(".guide-card")).toHaveCount(0);
  const [layoutBox, categoriesBox, panelBox] = await Promise.all([layout.boundingBox(), categories.boundingBox(), panel.boundingBox()]);
  expect(layoutBox).not.toBeNull();
  expect(categoriesBox).not.toBeNull();
  expect(panelBox).not.toBeNull();
  expect(panelBox!.width / layoutBox!.width).toBeGreaterThan(0.8);
  const categoryTop = categoriesBox!.y;
  await panel.evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
  await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(Math.abs((await categories.boundingBox())!.y - categoryTop)).toBeLessThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});
