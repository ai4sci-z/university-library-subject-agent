import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { and, count, eq, gte, inArray, lt } from "drizzle-orm";
import { parseCsv } from "../../backend/src/lib/csv-parser";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  procedureNames, procedureInput, readExportResponse, type ExportAccount
} from "./helpers/export-loop";

type Trends = inferRouterOutputs<AppRouter>["analytics"]["trends"];
type Export = inferRouterOutputs<AppRouter>["analytics"]["export"];
const evidenceDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../qa/evidence/analytics-export-20260917/real-browser");
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({ trace: "off", video: "off", screenshot: "off" });
let cleanupAfterTest: (() => Promise<void>) | undefined;
test.afterEach(async ({}, testInfo) => {
  testInfo.setTimeout(45_000);
  try { await cleanupAfterTest?.(); }
  finally { cleanupAfterTest = undefined; }
});

async function selectWindow(page: Page, from: string, to: string) {
  const pending = page.waitForResponse((response) => {
    const input = procedureInput(response.request(), "analytics.trends");
    return input?.from === from && input?.to === to;
  });
  await page.getByLabel("开始日期", { exact: true }).fill(from);
  await page.getByLabel("结束日期", { exact: true }).fill(to);
  return readExportResponse<Trends>(await pending, "analytics.trends");
}

for (const scenario of [
  { width: 1280, height: 800, hasTouch: false },
  { width: 390, height: 844, hasTouch: false },
  { width: 320, height: 740, hasTouch: true }
]) test(`Q50/SW24 real analytics JSON/CSV, boundaries, empty window and refresh ${scenario.width}px`, async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const database = await openExportDatabase();
  const { db, schema } = database;
  const marker = `q50-browser-${randomUUID().slice(0, 12)}`;
  const privateSentinel = "Q50_PRIVATE_BROWSER_SOURCE";
  let accounts: ExportAccount[] = [];
  const resourceIds: number[] = [];
  let context: BrowserContext | undefined;
  let blocked = 0;
  let pageErrors = 0;
  const results: Record<string, string | number | boolean> = { realBackend: true, mockedApiResponses: 0, viewport: scenario.width };
  cleanupAfterTest = cleanup;
  await mkdir(evidenceDir, { recursive: true });
  context = await browser.newContext({ baseURL: EXPORT_BASE_URL,
    viewport: { width: scenario.width, height: scenario.height }, hasTouch: scenario.hasTouch,
    timezoneId: "America/Los_Angeles", locale: "zh-CN", serviceWorkers: "block", storageState: { cookies: [], origins: [] } });
  const allowed = new Set([EXPORT_BASE_URL, EXPORT_API_ORIGIN]);
  await context.route((url) => !allowed.has(url.origin), async (route) => { blocked++; await route.abort("blockedbyclient"); });
  await context.routeWebSocket((url) => !allowed.has(url.origin.replace(/^ws/, "http")), (socket) => { blocked++; socket.close(); });
  const page = await context.newPage();
  context.setDefaultTimeout(15_000);
  context.setDefaultNavigationTimeout(20_000);
  page.on("pageerror", () => { pageErrors++; });
  accounts = await createExportAccounts(database, marker);
  const admin = accounts.find((account) => account.role === "admin")!;
  const user = accounts.find((account) => account.role === "user")!;
  await db.update(schema.localUsers).set({ createdAt: new Date("2032-02-28T16:00:00Z") }).where(eq(schema.localUsers.userId, user.id));
  const timestamps = ["2032-02-28T15:59:59Z", "2032-02-28T16:00:00Z", "2032-03-01T15:59:59Z", "2032-03-01T16:00:00Z"];
  for (const [index, timestamp] of timestamps.entries()) {
    const createdAt = new Date(timestamp);
    const [row] = await db.insert(schema.resources).values({ title: `${privateSentinel}-${index}`, subject: "理学", resourceType: "paper",
      status: index === 1 ? "pending" : "published", createdAt });
    const resourceId = Number(row.insertId);
    resourceIds.push(resourceId);
    await db.insert(schema.browseRecords).values({ userId: user.id, module: "resource", itemId: String(resourceId),
      title: privateSentinel, subject: "=1+1", createdAt });
    await db.insert(schema.resourceFavorites).values({ userId: user.id, resourceId, createdAt });
    await db.insert(schema.chatMessages).values([
      { userId: user.id, sessionId: `${marker}-${index}`, role: "user", content: privateSentinel, createdAt },
      { userId: user.id, sessionId: `${marker}-${index}`, role: "assistant", content: privateSentinel, createdAt },
      { userId: user.id, sessionId: `expert-${marker}-${index}`, role: "user", content: privateSentinel, createdAt }
    ]);
    await db.insert(schema.agentRuns).values({ publicId: randomUUID(), userId: user.id, sessionId: marker, requestKey: randomUUID(),
      goal: privateSentinel, state: {}, status: "completed", createdAt });
  }
  const lower = new Date("2032-02-28T16:00:00Z");
  const upper = new Date("2032-03-01T16:00:00Z");
  const countBetween = async (table: typeof schema.localUsers | typeof schema.resources) =>
    (await db.select({ value: count() }).from(table).where(and(gte(table.createdAt, lower), lt(table.createdAt, upper))))[0]!.value;
  const expected = { registeredUsers: await countBetween(schema.localUsers), resources: await countBetween(schema.resources) };
  expect(expected).toEqual({ registeredUsers: 1, resources: 2 });
  const expectedSummary = { visits: 2, questions: 2, favorites: 2, tasks: 2, interactions: 6, registeredUsers: 1, addedResources: 2 };
  const readAudits = () => db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.actorId, admin.id),
    eq(schema.auditLogs.action, "analytics.export"))).orderBy(schema.auditLogs.id);
  expect((await readAudits()).length).toBe(0);

  await loginExportAccount(page, admin);
  await page.goto("/admin/analytics");
  await expect(page.getByRole("heading", { name: "数据分析", exact: true })).toBeVisible();
  const data = await selectWindow(page, "2032-02-29", "2032-03-01");
  expect(data.window).toEqual({ from: "2032-02-29", to: "2032-03-01", days: 2, timezone: "Asia/Shanghai" });
  expect(data.additions).toEqual(expected);
  expect(data.days).toEqual(["02-29", "03-01"].map((day) => ({ day, visits: 1, questions: 1, favorites: 1, tasks: 1 })));
  expect(data.bySubject).toEqual([{ subject: "=1+1", value: 2 }]);
  const metrics = page.getByRole("region", { name: "区间统计" });
  await expect(metrics).toContainText("2032-02-29 至 2032-03-01（北京时间）");
  await expect(metrics.locator("dl > div").filter({ hasText: "新增注册用户" }).locator("dd")).toHaveText("1本地注册账号");
  await expect(metrics.locator("dl > div").filter({ hasText: "新增入库资源" }).locator("dd")).toHaveText("2全部审核状态");

  await page.evaluate(async () => { await document.fonts.ready; });
  let exportButtonWidth: number | undefined;
  for (const metric of ["usage", "tasks"] as const) {
    if (metric === "tasks") {
      const pending = page.waitForResponse((response) => procedureInput(response.request(), "analytics.trends")?.metric === "tasks");
      await page.getByRole("combobox", { name: "统计指标", exact: true }).selectOption(metric);
      const tasks = await readExportResponse<Trends>(await pending, "analytics.trends");
      expect(tasks.additions).toEqual(expected);
      expect(tasks.days).toEqual(data.days);
    }
    for (const format of ["json", "csv"] as const) {
      await page.getByRole("combobox", { name: "分析导出格式", exact: true }).selectOption(format);
      const exportButton = page.getByRole("button", { name: `导出分析 ${format.toUpperCase()}`, exact: true });
      const width = (await exportButton.boundingBox())!.width;
      expect(width).toBeGreaterThanOrEqual(144);
      if (exportButtonWidth !== undefined) expect(width).toBe(exportButtonWidth);
      exportButtonWidth = width;
      const pendingResponse = page.waitForResponse((response) => procedureNames(response).includes("analytics.export"));
      const pendingDownload = page.waitForEvent("download");
      await exportButton.click();
      const response = await pendingResponse;
      expect(procedureInput(response.request(), "analytics.export")).toEqual({ from: data.window.from, to: data.window.to, metric, format });
      const envelope = await readExportResponse<Export>(response, "analytics.export");
      expect(envelope.rowCount).toBe(16);
      expect(envelope.contentType).toBe(format === "json" ? "application/json;charset=utf-8" : "text/csv;charset=utf-8");
      expect(envelope.body.includes(privateSentinel)).toBe(false);
      expect(accounts.some((account) => envelope.body.includes(account.password) || envelope.body.includes(account.username))).toBe(false);
      if (format === "json") {
        expect(JSON.parse(envelope.body)).toEqual({ schemaVersion: 1, kind: "analytics-basic-result", source: "analytics.trends",
          exportedAt: envelope.exportedAt, metric,
          dataScope: { from: data.window.from, to: data.window.to, timezone: data.window.timezone, periodDays: data.window.days },
          summary: expectedSummary, trends: data.days, subjectRanking: data.bySubject });
      } else {
        expect(envelope.body.charCodeAt(0)).toBe(0xFEFF);
        const rows = parseCsv(envelope.body, { strictColumns: true });
        expect(rows.length).toBe(16);
        expect(Object.keys(rows[0]!)).toEqual(["section", "metric", "day", "subject", "value", "source", "exported_at", "from", "to", "period_days", "timezone", "selected_metric"]);
        expect(Object.fromEntries(rows.filter((row) => row.section === "summary").map((row) => [row.metric, Number(row.value)]))).toEqual(expectedSummary);
        expect(rows.filter((row) => row.section === "trend").map((row) => ({ day: row.day, metric: row.metric, value: Number(row.value) })))
          .toEqual(data.days.flatMap((day) => (["visits", "questions", "favorites", "tasks"] as const).map((key) => ({ day: day.day, metric: key, value: day[key] }))));
        expect(rows.filter((row) => row.section === "subject_ranking").map((row) => ({ subject: row.subject, value: Number(row.value) })))
          .toEqual([{ subject: "'=1+1", value: 2 }]);
        expect(rows.every((row) => row.exported_at === envelope.exportedAt && row.from === data.window.from && row.to === data.window.to
          && row.period_days === "2" && row.timezone === "Asia/Shanghai" && row.selected_metric === metric && row.source === "analytics.trends")).toBe(true);
      }
      const download = await pendingDownload;
      expect(download.suggestedFilename()).toBe(`admin-analytics-basic-result.${format}`);
      expect(await download.failure()).toBeNull();
      const bytes = await readFile((await download.path())!);
      expect(bytes.equals(Buffer.from(envelope.body))).toBe(true);
      await download.saveAs(resolve(evidenceDir, `analytics-${scenario.width}-${metric}.${format}`));
      await download.delete();
      results[`${metric}-${format}-sha256`] = sha256(bytes);
      const audit = (await readAudits()).at(-1)!;
      expect(audit).toMatchObject({ actorRole: "admin", targetType: "analytics_export", outcome: "success", reason: null });
      expect(audit.afterValue).toEqual({ format, metric, from: data.window.from, to: data.window.to, days: 2, rowCount: 16 });
      expect(JSON.stringify(audit).includes(privateSentinel)).toBe(false);
    }
  }
  expect((await readAudits()).length).toBe(4);
  results.downloads = 4;
  results.auditRows = 4;
  results.rowsPerExport = 16;
  results.exportLabelWidthsStable = true;
  await expect(page.getByRole("button", { name: "导出分析 CSV", exact: true })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.evaluate(async () => { await document.fonts.ready; });
  const toolbar = await page.locator(".admin-analytics-export").evaluate((element) => {
    const select = element.querySelector("select")!.getBoundingClientRect();
    const buttonElement = element.querySelector("button")!;
    const button = buttonElement.getBoundingClientRect();
    const icon = buttonElement.querySelector("svg")!.getBoundingClientRect();
    const textNode = Array.from(buttonElement.childNodes).find((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
    if (!textNode) throw new Error("Export button has no text node");
    const range = document.createRange();
    range.selectNodeContents(textNode);
    const text = range.getBoundingClientRect();
    const title = element.closest(".admin-top")!.querySelector("h1")!.getBoundingClientRect();
    return { selectRight: select.right, buttonLeft: button.left, buttonTop: button.top, titleBottom: title.bottom,
      controlCenterDelta: Math.abs((select.top + select.bottom - button.top - button.bottom) / 2),
      iconTextCenterDelta: Math.abs((icon.top + icon.bottom - text.top - text.bottom) / 2),
      iconRight: icon.right, textLeft: text.left, textRight: text.right, buttonRight: button.right,
      textLineCount: range.getClientRects().length, buttonHeight: button.height };
  });
  expect(toolbar.controlCenterDelta).toBeLessThanOrEqual(1);
  expect(toolbar.selectRight).toBeLessThanOrEqual(toolbar.buttonLeft);
  expect(toolbar.iconTextCenterDelta).toBeLessThanOrEqual(3);
  expect(toolbar.iconRight).toBeLessThanOrEqual(toolbar.textLeft);
  expect(toolbar.textRight).toBeLessThanOrEqual(toolbar.buttonRight);
  expect(toolbar.textLineCount).toBe(1);
  expect(toolbar.buttonHeight).toBeGreaterThanOrEqual(44);
  if (scenario.width <= 640) expect(toolbar.titleBottom).toBeLessThan(toolbar.buttonTop);
  results.exportControlsShareRow = true;
  results.buttonIconAndTextShareRow = true;
  // Recharts animates SVG attributes via requestAnimationFrame, outside CSS animation controls.
  let previousSvg = "";
  let stableSince = Date.now();
  await expect.poll(async () => {
    const svg = await page.locator(".recharts-surface").evaluateAll((elements) => elements.map((element) => element.innerHTML).join(""));
    if (svg !== previousSvg) { previousSvg = svg; stableSince = Date.now(); }
    return svg.length > 0 && Date.now() - stableSince >= 300;
  }, { timeout: 10_000, intervals: [100] }).toBe(true);
  results.chartAnimationSettled = true;
  const screenshot = resolve(evidenceDir, `analytics-${scenario.width}.png`);
  await page.screenshot({ path: screenshot, fullPage: true, animations: "disabled" });
  results.screenshotSha256 = sha256(await readFile(screenshot));

  const empty = await selectWindow(page, "2033-02-01", "2033-02-01");
  expect(empty.additions).toEqual({ registeredUsers: 0, resources: 0 });
  await expect(page.getByText("所选日期范围内暂无任务运行记录。", { exact: true })).toBeVisible();
  await expect(metrics).toBeVisible();
  await page.getByLabel("结束日期", { exact: true }).fill("2033-01-31");
  await expect(page.getByRole("alert")).toHaveText("结束日期不能早于开始日期。");
  await expect(metrics).toHaveCount(0);
  await expect(page.getByRole("button", { name: "导出分析 CSV", exact: true })).toBeDisabled();
  await page.getByRole("combobox", { name: "分析导出格式", exact: true }).selectOption("json");
  await expect(page.getByRole("button", { name: "导出分析 JSON", exact: true })).toBeDisabled();
  const refreshed = page.waitForResponse((response) => procedureNames(response).includes("analytics.trends"));
  await page.reload();
  const defaultData = await readExportResponse<Trends>(await refreshed, "analytics.trends");
  await expect(page.getByLabel("开始日期", { exact: true })).toHaveValue("");
  await expect(metrics).toContainText(`${defaultData.window.from} 至 ${defaultData.window.to}`);
  expect(blocked).toBe(0);
  expect(pageErrors).toBe(0);
  results.businessAssertionsPassed = true;

  async function cleanup() {
    const errors: unknown[] = [];
    const attempt = async (action: () => Promise<unknown>) => { try { await action(); } catch (error) { errors.push(error); } };
    if (context) await attempt(() => context!.close());
    const ids = accounts.map((account) => account.id);
    if (ids.length) await attempt(async () => {
      await db.transaction(async (tx) => {
        await tx.delete(schema.agentRuns).where(inArray(schema.agentRuns.userId, ids));
        await tx.delete(schema.resourceFavorites).where(inArray(schema.resourceFavorites.userId, ids));
        await tx.delete(schema.chatMessages).where(inArray(schema.chatMessages.userId, ids));
        await tx.delete(schema.browseRecords).where(inArray(schema.browseRecords.userId, ids));
        if (resourceIds.length) await tx.delete(schema.resources).where(inArray(schema.resources.id, resourceIds));
      });
    });
    await attempt(() => removeExportAccounts(database, accounts));
    if (ids.length) await attempt(async () => {
      let remaining = 0;
      for (const table of [schema.agentRuns, schema.resourceFavorites, schema.chatMessages, schema.browseRecords, schema.localUsers]) {
        const [row] = await db.select({ value: count() }).from(table).where(inArray(table.userId, ids));
        remaining += row!.value;
      }
      const [audits] = await db.select({ value: count() }).from(schema.auditLogs).where(inArray(schema.auditLogs.actorId, ids));
      const [users] = await db.select({ value: count() }).from(schema.users).where(inArray(schema.users.id, ids));
      const [resources] = await db.select({ value: count() }).from(schema.resources).where(inArray(schema.resources.id, resourceIds));
      results.remainingFixtureRows = remaining + audits!.value + users!.value + resources!.value;
      expect(results.remainingFixtureRows).toBe(0);
    });
    await attempt(() => database.pool.end());
    results.blockedExternalRequests = blocked;
    results.pageErrors = pageErrors;
    results.cleanupErrors = errors.length;
    results.status = testInfo.status === "passed" && errors.length === 0 ? "passed" : "failed";
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(resolve(evidenceDir, `result-${scenario.width}-${results.status}.json`), `${JSON.stringify(results, null, 2)}\n`);
    if (errors.length) throw new AggregateError(errors, "Q50 analytics fixture cleanup failed");
  }
});
