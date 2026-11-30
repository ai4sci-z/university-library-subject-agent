import { expect, test, type Page } from "@playwright/test";

const BASE_URL = "http://127.0.0.1:5190";
const API_ORIGIN = "http://127.0.0.1:8790";
test.skip(process.env.E2E_BASE_URL !== BASE_URL, "UI contract 仅运行在显式指定的本机 5190 前端；所有 API 都由夹具替代");
test.describe.configure({ retries: 0 });
test.use({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

type FixtureState = { reply: "error" | "empty" | "items"; gate?: Promise<void>; calls: string[] };

function holdResponse() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function installUiContract(page: Page, state: FixtureState) {
  // UI branches only. Every API is fulfilled here; other origins are denied, with no DB/account access.
  await page.context().route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (![BASE_URL, API_ORIGIN].includes(url.origin)) return route.abort("blockedbyclient");
    if (!url.pathname.startsWith("/trpc/")) {
      return url.origin === BASE_URL ? route.continue() : route.abort("blockedbyclient");
    }
    const procedures = decodeURIComponent(url.pathname.slice(6)).split(",");
    state.calls.push(...procedures);
    if (procedures.some((name) => ["resources.list", "resources.unifiedSearch"].includes(name))) await state.gate;
    const results = procedures.map((procedure) => {
      if (["resources.list", "resources.unifiedSearch"].includes(procedure)) {
        if (state.reply === "error") return { error: {
          message: "test-only private database failure", code: -32603,
          data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 }
        } };
        return { result: { data: {
          total: state.reply === "empty" ? 0 : 19, page: 1, pageSize: 18,
          items: state.reply === "empty" ? [] : Array.from({ length: 18 }, (_, index) => ({
            id: index + 1, title: `UI contract resource ${index + 1}`, subject: "工学", resourceType: "paper",
            author: "UI contract author", sourceName: "UI contract source", publicationYear: 2024,
            sourceKind: "resource", detailPath: `/resources/db-resource-${index + 1}`,
            publishedAt: "2024-01-01T00:00:00Z", createdAt: "2024-01-01T00:00:00Z", citations: 0, tags: []
          }))
        } } };
      }
      return { result: { data: procedure === "auth.oauthMe" ? { user: null } : procedure === "friendLinks.list" ? { items: [] } : null } };
    });
    await route.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify(url.searchParams.get("batch") === "1" ? results : results[0]) });
  });
}

async function expectUnavailable(page: Page) {
  await expect(page.locator(".result-bar")).not.toContainText(/共找到\s*\d+\s*条/);
  await expect(page.getByText("暂无匹配资源，可以换一个资源类型、学科或关键词。", { exact: true })).toHaveCount(0);
  await expect(page.locator(".resource-card")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "分页导航" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "导出 CSV", exact: true })).toBeDisabled();
}

for (const scope of ["resources", "all"] as const) {
  test(`${scope}: 加载和失败不伪装成空结果，重试成功后才展示真实空`, async ({ page }) => {
    const held = holdResponse();
    const state: FixtureState = { reply: "error", gate: held.promise, calls: [] };
    await installUiContract(page, state);
    try {
      await page.goto(`/resources?scope=${scope}`);
      await expect(page.getByRole("status")).toHaveText("正在检索资源…");
      await expectUnavailable(page);
      held.release();
      await expect(page.getByRole("alert")).toContainText("资源检索失败，请稍后重试。");
      await expect(page.locator(".resources-page")).not.toContainText("private database failure");
      await expectUnavailable(page);
      state.reply = "empty";
      await page.getByRole("button", { name: "重新检索", exact: true }).click();
      await expect(page.locator(".result-bar")).toContainText("共找到 0 条");
      await expect(page.getByText("暂无匹配资源，可以换一个资源类型、学科或关键词。", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "导出 CSV", exact: true })).toBeEnabled();
      await expect(page.getByRole("alert")).toHaveCount(0);
      const active = scope === "all" ? "resources.unifiedSearch" : "resources.list";
      const inactive = scope === "all" ? "resources.list" : "resources.unifiedSearch";
      expect(state.calls.filter((name) => name === active).length).toBeGreaterThanOrEqual(2);
      expect(state.calls).not.toContain(inactive);
    } finally { held.release(); }
  });

  test(`${scope}: 缓存重新读取失败隐藏旧卡片、旧总数和分页，仅重试活动查询`, async ({ page }) => {
    const now = new Date("2026-09-17T00:00:00Z");
    await page.clock.setFixedTime(now);
    const state: FixtureState = { reply: "items", calls: [] };
    await installUiContract(page, state);
    await page.goto(`/resources?scope=${scope}`);
    await expect(page.locator(".result-bar")).toContainText("共找到 19 条");
    await expect(page.locator(".resource-card")).toHaveCount(18);
    await expect(page.getByRole("navigation", { name: "分页导航" })).toBeVisible();
    await expect(page.getByRole("button", { name: "导出 CSV", exact: true })).toBeEnabled();
    const held = holdResponse();
    state.reply = "error";
    state.gate = held.promise;
    try {
      await page.clock.setFixedTime(new Date(now.getTime() + 31_000));
      await page.getByRole("button", { name: scope === "all" ? "仅看学科资源" : "统一检索资源与导航", exact: true }).click();
      await expect(page.getByRole("status")).toHaveText("正在检索资源…");
      await page.getByRole("button", { name: scope === "all" ? "统一检索资源与导航" : "仅看学科资源", exact: true }).click();
      await expect(page.getByRole("status")).toHaveText("正在检索资源…");
      await expectUnavailable(page);
      held.release();
      await expect(page.getByRole("alert")).toContainText("资源检索失败");
      await expectUnavailable(page);
      const active = scope === "all" ? "resources.unifiedSearch" : "resources.list";
      const beforeRetry = state.calls.filter((name) => name === active).length;
      state.reply = "items";
      await page.getByRole("button", { name: "重新检索", exact: true }).click();
      await expect(page.locator(".result-bar")).toContainText("共找到 19 条");
      await expect(page.getByRole("button", { name: "导出 CSV", exact: true })).toBeEnabled();
      expect(state.calls.filter((name) => name === active).length).toBeGreaterThan(beforeRetry);
    } finally { held.release(); }
  });
}

test("非法URL年份和非法年份草稿禁导出、不显示无匹配，修正后恢复", async ({ page }) => {
  const state: FixtureState = { reply: "items", calls: [] };
  await installUiContract(page, state);
  await page.goto("/resources?scope=all&fromYear=2025&toYear=2020");
  await expect(page.getByRole("status")).toHaveText("请修正年份范围后重新检索。");
  await expect(page.getByRole("alert")).toHaveText("结束年份不能早于开始年份。");
  await expectUnavailable(page);
  expect(state.calls).not.toContain("resources.unifiedSearch");
  await page.getByRole("button", { name: "清除年份", exact: true }).click();
  await expect(page.locator(".result-bar")).toContainText("共找到 19 条");
  const beforeInvalid = state.calls.filter((name) => name === "resources.unifiedSearch").length;
  await page.getByLabel("开始年份", { exact: true }).fill("2025");
  await page.getByLabel("结束年份", { exact: true }).fill("2020");
  await page.locator(".resources-page").getByRole("button", { name: "搜索", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("结束年份不能早于开始年份。");
  await expectUnavailable(page);
  expect(state.calls.filter((name) => name === "resources.unifiedSearch")).toHaveLength(beforeInvalid);
  await page.getByRole("button", { name: "清除年份", exact: true }).click();
  await expect(page.locator(".result-bar")).toContainText("共找到 19 条");
  await expect(page.getByRole("button", { name: "导出 CSV", exact: true })).toBeEnabled();
});
