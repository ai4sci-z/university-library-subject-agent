import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { buildAnalyticsExport } from "../../backend/src/lib/analytics-export";

test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

async function mockStatistics(page: Page, baseURL: string | undefined, analytics: (procedure: string) => Promise<unknown>) {
  const origin = new URL(baseURL ?? "http://127.0.0.1:5173").origin;
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(new URL(origin).hostname);
  await page.addInitScript(() => {
    window.sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "3", name: "测试管理员", role: "admin" }));
    window.sessionStorage.setItem("library-subject-agent-token", "test-only-admin-session");
  });
  // Every API response is synthetic. Only frontend assets reach the existing local service.
  await page.context().route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith("/trpc/")) {
      return url.origin === origin && route.request().method() === "GET" ? route.continue() : route.abort("blockedbyclient");
    }
    const procedures = decodeURIComponent(url.pathname.slice(6)).split(",");
    const results = [];
    for (const procedure of procedures) {
      if (procedure.startsWith("analytics.")) results.push(await analytics(procedure));
      else results.push({ result: { data: procedure === "auth.oauthMe" ? { user: null }
        : procedure === "localAuth.currentUser" ? { id: 3, name: "测试管理员", role: "admin" }
        : procedure === "notifications.listMine" ? [] : null } });
    }
    await route.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify(url.searchParams.get("batch") === "1" ? results : results[0]) });
  });
}

const failedReply = { error: { message: "test-only unavailable", code: -32603,
  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 503 } } };

function holdResponse() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function trendsFixture(multiplier: number) {
  return {
    window: { from: "2026-08-17", to: "2026-09-15", days: 30, timezone: "Asia/Shanghai" },
    metric: "usage" as const, additions: { registeredUsers: 5 * multiplier, resources: 11 * multiplier },
    days: Array.from({ length: 30 }, (_, index) => ({
      day: new Date(Date.UTC(2026, 7, 17 + index)).toISOString().slice(5, 10),
      visits: (index === 28 ? 12 : index === 29 ? 8 : 0) * multiplier,
      questions: (index === 28 ? 3 : index === 29 ? 4 : 0) * multiplier,
      favorites: (index === 28 ? 2 : index === 29 ? 1 : 0) * multiplier,
      tasks: 0
    })),
    bySubject: [{ subject: "哲学", value: 20 * multiplier }]
  };
}

test("管理端统计接口失败时明确报错，不把故障显示成零调用或暂无数据", async ({ page, baseURL }) => {
  await mockStatistics(page, baseURL, async () => failedReply);
  await page.goto("/admin/analytics");
  await expect(page.getByRole("alert")).toContainText("统计数据读取失败");
  await expect(page.getByText(/所选日期范围内暂无/)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "区间统计" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "导出分析 JSON" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "重新读取" })).toBeVisible();

  await page.goto("/admin/llm-ops");
  await expect(page.getByRole("alert")).toContainText("运行台账读取失败");
  await expect(page.getByText(/近 7 天还没有师生使用智能问答/)).toHaveCount(0);

  await page.goto("/admin");
  await expect(page.getByRole("alert")).toContainText("概览数据读取不完整");
  await expect(page.getByRole("button", { name: "重新读取" })).toBeVisible();
});

for (const mode of [
  { name: "desktop", viewport: { width: 1280, height: 800 }, hasTouch: false },
  { name: "touch", viewport: { width: 390, height: 844 }, hasTouch: true }
]) test.describe(mode.name, () => {
  test.use({ viewport: mode.viewport, hasTouch: mode.hasTouch });
  test("统计后台刷新 held -> failure -> recovery 与导出快照一致", async ({ page, baseURL }, testInfo) => {
    const heldRefresh = holdResponse();
    const heldRecovery = holdResponse();
    let phase: "initial" | "failure" | "recovery" = "initial";
    let requests = 0;
    let downloads = 0;
    const errors: string[] = [];
    page.on("download", () => { downloads += 1; });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.clock.install({ time: new Date("2026-09-15T03:00:00Z") });
    await mockStatistics(page, baseURL, async (procedure) => {
      if (procedure === "analytics.export") return { result: { data: buildAnalyticsExport(trendsFixture(2), "json") } };
      if (procedure !== "analytics.trends") return failedReply;
      requests += 1;
      const requestPhase = phase;
      if (requestPhase === "failure") {
        await heldRefresh.promise;
        return failedReply;
      }
      if (requestPhase === "recovery") await heldRecovery.promise;
      return { result: { data: trendsFixture(requestPhase === "initial" ? 1 : 2) } };
    });
    try {
      await page.goto("/admin/analytics");
      const summary = page.getByRole("region", { name: "区间统计" });
      const exportButton = page.getByRole("button", { name: "导出分析 JSON", exact: true });
      await expect(summary).toContainText("5本地注册账号");
      await expect(exportButton).toBeEnabled();
      const initialRequests = requests;
      phase = "failure";
      await page.clock.fastForward(30_001);
      await expect.poll(() => requests).toBeGreaterThan(initialRequests);
      await expect(exportButton).toBeDisabled();
      await exportButton.evaluate((element) => (element as HTMLButtonElement).click());
      expect(downloads).toBe(0);

      heldRefresh.release();
      await expect(page.getByRole("alert")).toContainText("统计数据读取失败");
      await expect(summary).toHaveCount(0);
      await expect(page.getByText(/所选日期范围内暂无/)).toHaveCount(0);
      await expect(exportButton).toBeDisabled();
      await exportButton.evaluate((element) => (element as HTMLButtonElement).click());
      expect(downloads).toBe(0);

      const failedRequests = requests;
      phase = "recovery";
      await page.getByRole("button", { name: "重新读取", exact: true }).click();
      await expect.poll(() => requests).toBeGreaterThan(failedRequests);
      await expect(exportButton).toBeDisabled();
      heldRecovery.release();
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(summary).toContainText("10本地注册账号");
      await expect(summary).toContainText("22全部审核状态");
      await expect(summary).toContainText("40按最近浏览时间");
      await expect(page.locator(".recharts-legend-wrapper").getByText("浏览记录", { exact: true })).toBeVisible();
      await expect(page.getByText("资源浏览", { exact: true })).toHaveCount(0);
      await expect(page.getByText("区间内浏览次数", { exact: true })).toHaveCount(0);
      await expect(exportButton).toBeEnabled();

      const downloadPending = page.waitForEvent("download");
      await exportButton.click();
      const download = await downloadPending;
      expect(download.suggestedFilename()).toBe("admin-analytics-basic-result.json");
      const output = await readFile((await download.path())!, "utf8");
      const payload = JSON.parse(output);
      const recovered = trendsFixture(2);
      expect(payload.dataScope).toEqual({ from: recovered.window.from, to: recovered.window.to,
        periodDays: recovered.window.days, timezone: recovered.window.timezone });
      expect(payload.metric).toBe("usage");
      expect(payload.summary).toEqual({ visits: 40, questions: 14, favorites: 6, tasks: 0,
        interactions: 60, registeredUsers: 10, addedResources: 22 });
      expect(payload.trends).toEqual(recovered.days);
      expect(payload.subjectRanking).toEqual(recovered.bySubject);
      expect(Number.isFinite(Date.parse(payload.exportedAt))).toBe(true);
      await testInfo.attach("recovered-analytics", { body: output, contentType: "application/json" });

      await page.getByLabel("开始日期", { exact: true }).fill("2026-09-20");
      await page.getByLabel("结束日期", { exact: true }).fill("2026-09-01");
      await expect(page.getByRole("alert")).toHaveText("结束日期不能早于开始日期。");
      await expect(exportButton).toBeDisabled();
      await exportButton.evaluate((element) => (element as HTMLButtonElement).click());
      expect(downloads).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      heldRefresh.release();
      heldRecovery.release();
    }
  });
});
