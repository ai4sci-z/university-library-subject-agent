import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { buildAnalyticsExport } from "../../backend/src/lib/analytics-export";
import { EXPORT_BASE_URL, EXPORT_API_ORIGIN, procedureInput } from "./helpers/export-loop";

test.skip(process.env.E2E_BASE_URL !== EXPORT_BASE_URL, "Run UI mocks only on the isolated 5190 frontend");
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
  trace: "off", video: "off", screenshot: "off" });
test.beforeEach(async ({ context }) => {
  const allowed = new Set([EXPORT_BASE_URL, EXPORT_API_ORIGIN]);
  await context.route((url) => !allowed.has(url.origin), (route) => route.abort("blockedbyclient"));
  await context.routeWebSocket((url) => !allowed.has(url.origin.replace(/^ws/, "http")), (socket) => socket.close());
});

const analyticsData = {
  window: { from: "2026-08-17", to: "2026-09-15", days: 30, timezone: "Asia/Shanghai" },
  metric: "usage" as const, additions: { registeredUsers: 5, resources: 11 },
  days: [{ day: "09-14", visits: 12, questions: 3, favorites: 2, tasks: 0 },
    { day: "09-15", visits: 8, questions: 4, favorites: 1, tasks: 0 }],
  bySubject: [{ subject: "哲学", value: 20 }, { subject: "计算机科学", value: 11 }]
};

const graph = {
  overview: { version: 7, ready: true, nodesByType: { subject: 1, expert: 1, journal: 1 }, nodeCount: 3, edgeCount: 2, communityCount: 0 },
  communities: { version: 7, items: [] },
  neighborhood: {
    version: 7,
    nodes: [
      { key: "subject:哲学", nodeType: "subject", entityId: "哲学", label: "哲学", subject: "哲学", degree: 1, weight: 1, year: null, communityId: null, hop: 0 },
      { key: "expert:1", nodeType: "expert", entityId: "1", label: "测试专家", subject: "哲学", degree: 1, weight: 1, year: null, communityId: null, hop: 1 },
      { key: "journal:1", nodeType: "journal", entityId: "1", label: "测试期刊", subject: "哲学", degree: 0, weight: 1, year: 2026, communityId: null, hop: 1 }
    ],
    edges: [
      { source: "subject:哲学", target: "expert:1", edgeType: "subject_expert", edgeLabel: "学科专家", weight: 1, confidence: 1 },
      { source: "expert:1", target: "journal:1", edgeType: "publishes", edgeLabel: "投稿关系", weight: 1, confidence: 1 }
    ],
    clusters: [], stats: { returned: 3, truncated: false }
  }
};

async function setAdminSession(page: Page) {
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "3", name: "测试管理员", role: "admin" }));
    sessionStorage.setItem("library-subject-agent-token", "test-only-admin-session");
  });
}

async function mockTrpc(page: Page, onExport?: (input: Record<string, unknown>) => Promise<unknown>) {
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedures = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length)).split(",");
    const result = [];
    for (const procedure of procedures) {
      const input = procedureInput(route.request(), procedure) ?? {};
      if (procedure === "analytics.export" && onExport) {
        result.push(await onExport(input));
        continue;
      }
      const data = procedure === "auth.oauthMe" ? { user: null }
        : procedure === "localAuth.currentUser" ? { id: 3, name: "测试管理员", role: "admin" }
        : procedure === "notifications.listMine" ? []
        : procedure === "analytics.trends" ? { ...analyticsData, window: { ...analyticsData.window,
          from: String(input.from ?? analyticsData.window.from), to: String(input.to ?? analyticsData.window.to) } }
        : procedure === "analytics.export" ? buildAnalyticsExport({ ...analyticsData,
          metric: input.metric === "tasks" ? "tasks" : "usage" }, input.format === "csv" ? "csv" : "json")
        : procedure === "graph.overview" ? graph.overview
        : procedure === "graph.communities" ? graph.communities
        : procedure === "graph.neighborhood" ? graph.neighborhood
        : procedure === "graph.declareExport" ? { recorded: true, semantics: "client_export_intent", contentVerified: false, graphVersion: input.graphVersion }
        : null;
      result.push({ result: { data } });
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(url.searchParams.get("batch") === "1" ? result : result[0]) });
  });
}

async function downloadText(page: Page, name: string) {
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name, exact: true }).click();
  const download = await pending;
  const path = await download.path();
  expect(path).toBeTruthy();
  return { filename: download.suggestedFilename(), text: await readFile(path!, "utf8") };
}

test("SW16 图谱关系 CSV 包含可核验导出时间", async ({ page }) => {
  await mockTrpc(page);
  await page.goto("/graph?subject=哲学");
  const output = await downloadText(page, "导出关系 CSV");
  expect(output.filename).toBe("knowledge-graph-visible-relations.csv");
  const lines = output.text.trim().split(/\r?\n/);
  expect(lines[0]).toContain('"exported_at"');
  const exportedAt = lines[1]?.match(/,"([^\"]+)"\r?$/)?.[1] ?? "";
  expect(Number.isNaN(Date.parse(exportedAt))).toBe(false);
  expect(lines.slice(1).every((line) => line.endsWith(`"${exportedAt}"`))).toBe(true);
});

test("SW16 管理分析 JSON 包含导出时间与标准化基础分析结果", async ({ page }) => {
  await setAdminSession(page);
  await mockTrpc(page);
  await page.goto("/admin/analytics");
  const button = page.getByRole("button", { name: "导出分析 JSON", exact: true });
  await expect(button).toBeEnabled();
  const output = await downloadText(page, "导出分析 JSON");
  expect(output.filename).toBe("admin-analytics-basic-result.json");
  const payload = JSON.parse(output.text) as {
    schemaVersion: number; kind: string; exportedAt: string; source: string;
    dataScope: { periodDays: number; timezone: string };
    summary: { visits: number; questions: number; favorites: number; tasks: number; interactions: number };
    trends: Array<{ day: string; visits: number; questions: number; favorites: number }>;
    subjectRanking: Array<{ subject: string; value: number }>;
  };
  expect(payload).toMatchObject({ schemaVersion: 1, kind: "analytics-basic-result", source: "analytics.trends", dataScope: { periodDays: 30, timezone: "Asia/Shanghai" } });
  expect(Number.isNaN(Date.parse(payload.exportedAt))).toBe(false);
  expect(payload.summary).toEqual({ visits: 20, questions: 7, favorites: 3, tasks: 0, interactions: 30, registeredUsers: 5, addedResources: 11 });
  expect(payload.trends).toHaveLength(2);
  expect(payload.subjectRanking).toEqual([{ subject: "哲学", value: 20 }, { subject: "计算机科学", value: 11 }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

test("SW24 管理统计支持任意日期范围与任务运行量指标", async ({ page }) => {
  await setAdminSession(page);
  const inputs: Array<Record<string, unknown>> = [];
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedures = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length)).split(",");
    const rawInput = url.searchParams.get("input") ?? route.request().postData();
    let requestInput: Record<string, unknown> = {};
    const findTrendsInput = (value: unknown): Record<string, unknown> | undefined => {
      if (!value || typeof value !== "object") return undefined;
      const record = value as Record<string, unknown>;
      if ("from" in record || "to" in record || record.metric === "usage" || record.metric === "tasks") return record;
      for (const child of Object.values(record)) {
        const found = findTrendsInput(child);
        if (found) return found;
      }
      return undefined;
    };
    try {
      const parsed = JSON.parse(rawInput ?? "{}");
      requestInput = findTrendsInput(parsed) ?? {};
    } catch { /* malformed test input stays visible as an empty request */ }
    const isTaskMetric = requestInput.metric === "tasks";
    if (procedures.includes("analytics.trends")) inputs.push(requestInput);
    const result = procedures.map((procedure) => {
      const data = procedure === "auth.oauthMe" ? { user: null }
        : procedure === "localAuth.currentUser" ? { id: 3, name: "测试管理员", role: "admin" }
        : procedure === "notifications.listMine" ? []
        : procedure === "analytics.trends" ? {
          window: { from: String(requestInput.from ?? "2026-09-01"), to: String(requestInput.to ?? "2026-09-03"), days: 3, timezone: "Asia/Shanghai" },
          additions: { registeredUsers: 5, resources: 11 },
          metric: isTaskMetric ? "tasks" : "usage",
          days: [
            { day: "09-01", visits: 4, questions: 1, favorites: 1, tasks: isTaskMetric ? 7 : 0 },
            { day: "09-02", visits: 5, questions: 2, favorites: 1, tasks: isTaskMetric ? 3 : 0 },
            { day: "09-03", visits: 6, questions: 1, favorites: 2, tasks: isTaskMetric ? 2 : 0 }
          ],
          bySubject: [{ subject: "哲学", value: 15 }],
          bySource: [{ source: "task_ledgers", label: "任务量", value: isTaskMetric ? 12 : 0 }],
          taskVolume: { total: isTaskMetric ? 12 : 0, queued: 1, pending: 0, running: 1, completed: 8, failed: 1, cancelled: 1, other: 0 }
        }
        : null;
      return { result: { data } };
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(result) });
  });
  await page.goto("/admin/analytics");
  const filters = page.getByLabel("统计范围筛选");
  await filters.getByLabel("开始日期").fill("2026-09-01");
  await filters.getByLabel("结束日期").fill("2026-09-03");
  await filters.getByLabel("统计指标").selectOption("tasks");
  await expect.poll(() => inputs.at(-1)).toMatchObject({ from: "2026-09-01", to: "2026-09-03", metric: "tasks" });
  await expect(page.getByText("任务运行量（3 天）")).toBeVisible();
  await expect(page.getByText("任务量", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "导出分析 JSON", exact: true })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await filters.getByLabel("开始日期").fill("2026-09-04");
  await expect(filters.getByRole("alert")).toHaveText("结束日期不能早于开始日期。");
  await expect(page.getByRole("button", { name: "导出分析 JSON", exact: true })).toBeDisabled();
});

test("Q50 UI mock: export uses the displayed default window and downloads server CSV bytes", async ({ page }) => {
  await setAdminSession(page);
  const inputs: Record<string, unknown>[] = [];
  const serverFile = buildAnalyticsExport({ ...analyticsData, additions: { registeredUsers: 17, resources: 23 } },
    "csv", new Date("2026-09-16T00:00:00Z"));
  await mockTrpc(page, async (input) => { inputs.push(input); return { result: { data: serverFile } }; });
  await page.goto("/admin/analytics");
  await expect(page.getByRole("region", { name: "区间统计" })).toContainText("5本地注册账号");
  await page.getByRole("combobox", { name: "分析导出格式", exact: true }).selectOption("csv");
  const output = await downloadText(page, "导出分析 CSV");
  expect(inputs).toEqual([{ from: "2026-08-17", to: "2026-09-15", metric: "usage", format: "csv" }]);
  expect(output.filename).toBe(serverFile.filename);
  expect(output.text).toBe(serverFile.body);
});

function holdExport() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

const failedExport = { error: { message: "Q50_PRIVATE_SQL_PASSWORD", code: -32603,
  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } } };

test("Q50 UI mock: held export disables repeats, fixed failure is private-safe and retry downloads", async ({ page }, testInfo) => {
  await setAdminSession(page);
  const held = holdExport();
  let requests = 0;
  let downloads = 0;
  page.on("download", () => { downloads++; });
  await mockTrpc(page, async () => {
    if (++requests === 1) { await held.promise; return failedExport; }
    return { result: { data: buildAnalyticsExport(analyticsData, "json") } };
  });
  try {
    await page.goto("/admin/analytics");
    await page.evaluate(async () => { await document.fonts.ready; });
    const exportButton = page.getByRole("button", { name: "导出分析 JSON", exact: true });
    const idleWidth = (await exportButton.boundingBox())!.width;
    await exportButton.click();
    const pending = page.getByRole("button", { name: "正在导出…", exact: true });
    await expect(pending).toHaveAttribute("aria-busy", "true");
    await expect(pending).toBeDisabled();
    expect((await pending.boundingBox())!.width).toBe(idleWidth);
    await pending.evaluate((button) => (button as HTMLButtonElement).click());
    expect(requests).toBe(1);
    expect(downloads).toBe(0);
    held.release();
    await expect(page.getByRole("alert")).toHaveText("分析导出失败，请稍后重试。");
    expect((await page.locator("body").innerText()).includes("Q50_PRIVATE_")).toBe(false);
    await expect(page.getByRole("button", { name: "导出分析 JSON", exact: true })).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath("mock-export-failure.png"), fullPage: true, animations: "disabled" });
    expect(downloads).toBe(0);
    const output = await downloadText(page, "导出分析 JSON");
    expect(JSON.parse(output.text).summary.registeredUsers).toBe(5);
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(requests).toBe(2);
    expect(downloads).toBe(1);
  } finally { held.release(); }
});

for (const change of ["dates", "metric", "format", "unmount"] as const) {
  for (const outcome of ["success", "failure"] as const) test(`Q50 UI mock: ${change} discards stale ${outcome} export`, async ({ page }) => {
    await setAdminSession(page);
    const held = holdExport();
    const inputs: Record<string, unknown>[] = [];
    let downloads = 0;
    page.on("download", () => { downloads++; });
    await mockTrpc(page, async (input) => {
      inputs.push(input);
      if (inputs.length === 1) {
        await held.promise;
        if (outcome === "failure") return failedExport;
      }
      return { result: { data: buildAnalyticsExport({ ...analyticsData,
        metric: input.metric === "tasks" ? "tasks" : "usage" }, input.format === "csv" ? "csv" : "json") } };
    });
    try {
      await page.goto("/admin/analytics");
      await page.getByRole("button", { name: "导出分析 JSON", exact: true }).click();
      await expect.poll(() => inputs.length).toBe(1);
      await expect(page.getByRole("button", { name: "正在导出…", exact: true })).toBeDisabled();
      if (change === "dates") await page.getByLabel("开始日期", { exact: true }).fill("2026-09-01");
      else if (change === "metric") await page.getByRole("combobox", { name: "统计指标", exact: true }).selectOption("tasks");
      else if (change === "format") await page.getByRole("combobox", { name: "分析导出格式", exact: true }).selectOption("csv");
      else {
        // Same-origin client navigation unmounts the component while the fetch remains alive.
        await page.evaluate(() => { history.pushState({}, "", "/graph"); dispatchEvent(new PopStateEvent("popstate")); });
        await expect(page.getByRole("heading", { name: "数据分析", exact: true })).toHaveCount(0);
      }
      if (change !== "unmount") await expect(page.getByRole("button", { name: change === "format" ? "导出分析 CSV" : "导出分析 JSON", exact: true })).toBeEnabled();
      const arrived = page.waitForResponse((response) => Boolean(procedureInput(response.request(), "analytics.export")));
      held.release();
      await (await arrived).finished();
      // Let the real fetch promise and React commit finish before checking forbidden side effects.
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(page.getByRole("alert")).toHaveCount(0);
      expect(downloads).toBe(0);
      if (change !== "unmount") {
        const output = await downloadText(page, change === "format" ? "导出分析 CSV" : "导出分析 JSON");
        expect(output.filename).toBe(`admin-analytics-basic-result.${change === "format" ? "csv" : "json"}`);
        expect(inputs[1]).toMatchObject({
          from: change === "dates" ? "2026-09-01" : "2026-08-17", to: "2026-09-15",
          metric: change === "metric" ? "tasks" : "usage", format: change === "format" ? "csv" : "json"
        });
        expect(downloads).toBe(1);
      }
    } finally { held.release(); }
  });
}
