import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { desc, eq, inArray } from "drizzle-orm";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { GRAPH_UPDATE_LIMITS } from "../../backend/src/lib/graph-update-contract";
import { parseCsv } from "../../backend/src/lib/csv-parser";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, procedureInput, readExportResponse,
  type ExportAccount
} from "./helpers/export-loop";

type Outputs = inferRouterOutputs<AppRouter>["graphUpdates"];
type Detail = Outputs["get"];
type Task = Detail["task"];
type Run = Detail["runs"][number];
const PATH = "/admin/graph-updates";
const beijing = (time: number) => new Date(time + 8 * 60 * 60_000).toISOString().slice(0, 19);
test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block", trace: "off", video: "off", timezoneId: "America/Los_Angeles" });
test.describe.configure({ retries: 0 });

async function localOnly(page: Page) {
  await page.context().route((url) => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), (route) => route.abort("blockedbyclient"));
}
async function createTask(page: Page, name: string, mode: "full" | "incremental", schedule: "manual" | "once" | "repeat", time?: number) {
  const toggle = page.locator(".graph-updates .mi-top button");
  await expect(toggle).toBeVisible();
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  await expect(page.getByRole("form", { name: "创建图谱更新任务" })).toBeVisible();
  await page.getByLabel("任务名称", { exact: true }).fill(name);
  await page.getByLabel(mode === "full" ? "全量更新" : "增量更新", { exact: true }).check();
  await page.getByLabel("执行计划", { exact: true }).selectOption(schedule);
  if (time) await page.getByLabel(schedule === "repeat" ? "首次执行时间（北京时间）" : "执行时间（北京时间）", { exact: true }).fill(beijing(time));
  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(page.getByRole("group", { name: "确认创建任务" })).toContainText(name);
  const pending = page.waitForResponse((response) => procedureNames(response).includes("graphUpdates.create"));
  await page.getByRole("button", { name: "确认创建", exact: true }).click();
  const task = await readExportResponse<Task>(await pending, "graphUpdates.create");
  await expect(page.getByRole("heading", { name: `任务详情 #${task.id}`, exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  return task;
}
async function confirmAction(page: Page, button: string, procedure: string, touch = false) {
  const action = page.getByRole("button", { name: button, exact: true });
  if (touch) await action.tap(); else await action.click();
  await expect(page.getByRole("group", { name: "确认任务操作" })).toBeVisible();
  const pending = page.waitForResponse((response) => procedureNames(response).includes(procedure));
  const confirm = page.getByRole("button", { name: "确认操作", exact: true });
  if (touch) await confirm.tap(); else await confirm.click();
  return readExportResponse<unknown>(await pending, procedure);
}
async function download(page: Page, format: "csv" | "json", testInfo: TestInfo) {
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: `导出 ${format.toUpperCase()}`, exact: true }).click();
  const file = await pending;
  const path = testInfo.outputPath(file.suggestedFilename());
  await file.saveAs(path);
  await testInfo.attach(file.suggestedFilename(), { path, contentType: format === "json" ? "application/json" : "text/csv" });
  return { filename: file.suggestedFilename(), content: await readFile(path, "utf8") };
}
async function pointerState(page: Page) {
  return page.evaluate(() => ({ coarse: matchMedia("(pointer: coarse)").matches, hover: matchMedia("(hover: hover)").matches,
    width: innerWidth, height: innerHeight, maxTouchPoints: navigator.maxTouchPoints }));
}
async function captureTouchViewport(page: Page, testInfo: TestInfo, name: string) {
  const before = await pointerState(page);
  expect(before).toMatchObject({ coarse: true, hover: false, ...page.viewportSize()! });
  expect(before.maxTouchPoints).toBeGreaterThan(0);
  const scrollY = await page.evaluate(() => window.scrollY);
  const path = testInfo.outputPath(`${name}.png`);
  // Full-page capture can temporarily resize a mobile viewport and change media queries.
  await page.screenshot({ path, fullPage: false, animations: "disabled" });
  const after = await pointerState(page);
  expect(after, "Viewport screenshots must preserve coarse pointer and viewport dimensions").toEqual(before);
  await testInfo.attach(name, { path, contentType: "image/png" });
  const evidence = { name, scrollY, before, after };
  await testInfo.attach(`${name}-viewport`, { body: JSON.stringify(evidence, null, 2), contentType: "application/json" });
  return evidence;
}
async function captureLayout(page: Page, testInfo: TestInfo, name: string, touch = false) {
  await page.evaluate(async () => { await document.fonts.ready; });
  const before = await pointerState(page);
  expect(before.coarse).toBe(touch);
  const geometry = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>(".admin-main")!;
    const elements = [...document.querySelectorAll<HTMLElement>(".graph-updates button, .graph-updates input, .graph-updates select, .graph-updates h1, .graph-updates h2, .graph-updates .mi-notice")]
      .filter((element) => !element.closest(".mi-table-scroll") && element.getClientRects().length > 0);
    return { documentOverflow: document.documentElement.scrollWidth - innerWidth, mainOverflow: main.scrollWidth - main.clientWidth,
      tableButtonHeights: [...document.querySelectorAll<HTMLElement>(".gu-task-table button, .gu-run-table button")].map((button) => button.getBoundingClientRect().height),
      controls: elements.map((element) => { const rect = element.getBoundingClientRect(); return { text: element.getAttribute("aria-label") ?? element.textContent,
        left: rect.left, right: rect.right, height: rect.height, tag: element.tagName, type: element.getAttribute("type") }; }) };
  });
  expect(geometry.documentOverflow).toBeLessThanOrEqual(1);
  expect(geometry.mainOverflow).toBeLessThanOrEqual(1);
  for (const height of geometry.tableButtonHeights) expect(height, "Table command labels must stay on one line").toBeLessThanOrEqual(45);
  for (const item of geometry.controls) {
    expect(item.left, item.text ?? "control").toBeGreaterThanOrEqual(-1);
    expect(item.right, item.text ?? "control").toBeLessThanOrEqual(page.viewportSize()!.width + 1);
    if (["BUTTON", "SELECT", "INPUT"].includes(item.tag) && item.type !== "radio") expect(item.height).toBeGreaterThanOrEqual(44);
  }
  await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
  const segments = [];
  if (touch) {
    const maxScroll = await page.evaluate(() => Math.max(0, document.documentElement.scrollHeight - innerHeight));
    const stride = page.viewportSize()!.height - 100;
    const offsets = [0];
    for (let top = stride; top < maxScroll; top += stride) offsets.push(top);
    if (maxScroll > 0) offsets.push(maxScroll);
    for (const [index, top] of offsets.entries()) {
      await page.evaluate(async (offset) => {
        window.scrollTo({ top: offset, left: 0, behavior: "instant" });
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }, top);
      segments.push(await captureTouchViewport(page, testInfo, `${name}-part-${index + 1}`));
    }
    await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
  } else {
    const path = testInfo.outputPath(`${name}.png`);
    await page.screenshot({ path, fullPage: true, animations: "disabled" });
    await testInfo.attach(name, { path, contentType: "image/png" });
  }
  const after = await pointerState(page);
  expect(after).toEqual(before);
  await testInfo.attach(`${name}-geometry`, { body: JSON.stringify({ ...geometry, before, after, segments }, null, 2), contentType: "application/json" });
}

async function revealTouchTableAction(page: Page, testInfo: TestInfo, regionName: string, buttonName: string, name: string) {
  expect(new URL(page.url()).pathname).toBe(PATH);
  expect(page.viewportSize()!.width).toBe(320);
  const region = page.getByRole("region", { name: regionName, exact: true });
  const button = region.getByRole("button", { name: buttonName, exact: true });
  await region.scrollIntoViewIfNeeded();
  await region.evaluate((element) => element.scrollTo({ left: 0, behavior: "instant" }));
  const initialRegion = await region.boundingBox();
  const initialButton = await button.boundingBox();
  expect(initialButton!.x, "The action column must initially be outside the narrow table viewport").toBeGreaterThanOrEqual(initialRegion!.x + initialRegion!.width);
  await region.evaluate((element) => element.scrollTo({ left: element.scrollWidth, behavior: "instant" }));
  const scroll = await region.evaluate((element) => ({ left: element.scrollLeft, width: element.clientWidth, contentWidth: element.scrollWidth }));
  expect(scroll.contentWidth).toBeGreaterThan(scroll.width);
  expect(scroll.left).toBeGreaterThan(0);
  const bounds = await region.boundingBox();
  const action = await button.boundingBox();
  expect(action!.x).toBeGreaterThanOrEqual(bounds!.x - 1);
  expect(action!.x + action!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width + 1);
  expect(action!.width).toBeGreaterThanOrEqual(44);
  expect(action!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await captureTouchViewport(page, testInfo, name);
  await testInfo.attach(`${name}-table`, { body: JSON.stringify({ regionName, buttonName, initialRegion, initialButton, bounds, action, scroll }), contentType: "application/json" });
}

function taskFixture(id: number): Task {
  return { id, name: `图谱任务 ${id}`, mode: "incremental", trigger: "scheduled", runAt: "2026-09-16T01:00:00.000Z", repeatMinutes: 15,
    nextRunAt: "2026-09-16T01:15:00.000Z", enabled: true, createdAt: "2026-09-15T01:00:00.000Z" };
}
function runFixture(id: number, status: Run["status"], taskId = 12): Run {
  return { id, taskId, status, trigger: "scheduled", scheduledFor: "2026-09-16T01:00:00.000Z", retryOfId: null, retryNumber: 0,
    attempts: status === "queued" ? 0 : 1, startedAt: status === "queued" ? null : "2026-09-16T01:00:00.000Z",
    finishedAt: ["queued", "running"].includes(status) ? null : "2026-09-16T01:01:00.000Z", graphVersion: null, result: null,
    errorCode: status === "failed" ? "private-internal-failure" : null, failureReport: null, createdAt: "2026-09-16T01:00:00.000Z" };
}
// These responses verify UI branches only. The live group below never fulfills API requests.
async function mockApi(page: Page, initialTasks: Task[] = []) {
  const tasks = new Map(initialTasks.map((item) => [item.id, structuredClone(item)]));
  const runs = new Map<number, Run>();
  const calls: Array<{ procedure: string; input: Record<string, unknown> | undefined }> = [];
  const failures = new Map<string, string>();
  const holds = new Map<string, Promise<void>>();
  await localOnly(page);
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "9001", name: "Graph UI fixture", role: "admin" }));
    sessionStorage.setItem("library-subject-agent-token", "mock-session-not-a-credential");
  });
  await page.route("**/trpc/**", async (route) => {
    const request = route.request();
    const responses = [];
    for (const procedure of procedureNames(request)) {
      const input = procedureInput(request, procedure);
      calls.push({ procedure, input });
      await holds.get(procedure);
      const failure = failures.get(procedure);
      if (failure) { responses.push({ error: { message: "private-internal-failure", code: -32600, data: { code: failure, httpStatus: 400, path: procedure } } }); continue; }
      let data: unknown;
      if (procedure === "auth.oauthMe") data = { user: null };
      else if (procedure === "localAuth.currentUser") data = { id: 9001, name: "Graph UI fixture", role: "admin" };
      else if (procedure === "graphUpdates.contract") data = GRAPH_UPDATE_LIMITS;
      else if (procedure === "graphUpdates.list") {
        const pageNumber = Number(input!.page), pageSize = Number(input!.pageSize);
        data = { items: [...tasks.values()].sort((a, b) => b.id - a.id).slice((pageNumber - 1) * pageSize, pageNumber * pageSize), total: tasks.size, page: pageNumber, pageSize };
      } else if (procedure === "graphUpdates.get") {
        const pageNumber = Number(input!.page), pageSize = Number(input!.pageSize);
        const history = [...runs.values()].filter((run) => run.taskId === Number(input!.id)).sort((a, b) => b.id - a.id);
        data = { task: tasks.get(Number(input!.id)), runs: history.slice((pageNumber - 1) * pageSize, pageNumber * pageSize), total: history.length, page: pageNumber, pageSize };
      } else if (procedure === "graphUpdates.create") {
        const id = Math.max(0, ...tasks.keys()) + 1;
        const task: Task = { ...taskFixture(id), name: String(input!.name), mode: input!.mode as Task["mode"], trigger: input!.trigger as Task["trigger"],
          repeatMinutes: input!.repeatMinutes === undefined ? null : Number(input!.repeatMinutes), runAt: String(input!.runAt ?? new Date().toISOString()),
          nextRunAt: input!.trigger === "manual" ? null : String(input!.runAt), enabled: input!.trigger !== "manual" };
        tasks.set(id, task); data = task;
      } else if (procedure === "graphUpdates.setEnabled") {
        const task = tasks.get(Number(input!.id))!; task.enabled = Boolean(input!.enabled); data = task;
      } else if (procedure === "graphUpdates.cancel") {
        const run = runs.get(Number(input!.runId))!; run.status = "cancelled"; run.finishedAt = new Date().toISOString(); data = run;
      } else if (procedure === "graphUpdates.retry") {
        const original = runs.get(Number(input!.runId))!;
        const run = { ...runFixture(Math.max(...runs.keys()) + 1, "queued", original.taskId), trigger: "retry" as const, retryOfId: original.id, retryNumber: original.retryNumber + 1 };
        runs.set(run.id, run); data = run;
      } else throw new Error(`Unexpected mock procedure: ${procedure}`);
      responses.push({ result: { data } });
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(new URL(request.url()).searchParams.get("batch") === "1" ? responses : responses[0]) });
  });
  return { tasks, runs, calls, failures, hold(procedure: string) { let release!: () => void; holds.set(procedure, new Promise<void>((resolve) => { release = resolve; })); return () => { holds.delete(procedure); release(); }; } };
}

test.describe("SW05/12 mock UI branches", () => {
  test.skip(process.env.E2E_BASE_URL !== EXPORT_BASE_URL, "仅显式指定本地 5190 时运行 UI mock 用例");

  test("固定北京时间、周期边界、创建确认与不确定响应复用请求标识", async ({ page }, testInfo) => {
    const mock = await mockApi(page);
    await page.goto(PATH);
    await expect(page.getByText("暂无图谱更新任务。", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "创建任务", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("任务名称须为");
    await page.getByLabel("任务名称", { exact: true }).fill("北京时间周期任务");
    await page.getByLabel("执行计划", { exact: true }).selectOption("repeat");
    const scheduled = Math.floor((Date.now() + 3_600_000) / 1000) * 1000;
    await page.getByLabel("首次执行时间（北京时间）", { exact: true }).fill(beijing(scheduled));
    await page.getByLabel("执行周期（分钟）", { exact: true }).fill("14");
    await page.getByRole("button", { name: "创建任务", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("15 到 10080");
    await page.getByLabel("常用周期", { exact: true }).selectOption("60");
    await expect(page.getByLabel("执行周期（分钟）", { exact: true })).toHaveValue("60");
    await page.getByLabel("常用周期", { exact: true }).selectOption("1440");
    await expect(page.getByLabel("执行周期（分钟）", { exact: true })).toHaveValue("1440");
    await page.getByRole("button", { name: "创建任务", exact: true }).click();
    expect(mock.calls.some((call) => call.procedure === "graphUpdates.create")).toBe(false);
    for (const width of [1280, 390, 320]) { await page.setViewportSize({ width, height: 844 }); await captureLayout(page, testInfo, `mock-create-confirm-${width}`); }
    mock.failures.set("graphUpdates.create", "INTERNAL_SERVER_ERROR");
    await page.getByRole("button", { name: "确认创建", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("创建请求未完成");
    mock.failures.delete("graphUpdates.create");
    await page.getByRole("button", { name: "确认创建", exact: true }).click();
    await expect(page.getByRole("heading", { name: "任务详情 #1", exact: true })).toBeVisible();
    const requests = mock.calls.filter((call) => call.procedure === "graphUpdates.create");
    expect(requests).toHaveLength(2);
    expect(requests[1]!.input).toEqual(requests[0]!.input);
    expect(requests[1]!.input).toMatchObject({ runAt: new Date(scheduled).toISOString(), repeatMinutes: 1440, trigger: "scheduled" });
    expect(requests[1]!.input!.requestKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(await page.locator("body").innerText()).not.toContain("private-internal-failure");
  });

  test("任务与历史分页、运行状态、失败诊断、取消及重试关联、暂停恢复确认", async ({ page }, testInfo) => {
    const mock = await mockApi(page, Array.from({ length: 12 }, (_, index) => taskFixture(index + 1)));
    for (let id = 1; id <= 12; id++) mock.runs.set(id, runFixture(id, id === 12 ? "running" : id === 11 ? "queued" : "failed"));
    mock.runs.get(2)!.failureReport = { schemaVersion: "graph-validation-failure-v1", sourceCounts: { resources: 4, experts: 1, events: 0, subject_databases: 1, frontier_news: 0 },
      processedCount: 5, violationCount: 1, validation: { valid: false, checks: [{ key: "relationship_endpoints", passed: false, count: 2 }, { key: "node_labels", passed: true, count: 0 }] } };
    await page.goto(PATH);
    await page.getByRole("navigation", { name: "任务列表分页" }).getByRole("button", { name: "下一页" }).click();
    await expect(page.getByRole("region", { name: "图谱任务列表" }).locator("tbody tr")).toHaveCount(2);
    await page.getByRole("navigation", { name: "任务列表分页" }).getByRole("button", { name: "上一页" }).click();
    await page.getByRole("button", { name: "查看任务 12", exact: true }).click();
    await expect(page.getByRole("region", { name: "执行报告 #12", exact: true })).toContainText("正在更新图谱");
    await page.getByRole("button", { name: "暂停调度", exact: true }).click();
    expect(mock.calls.some((call) => call.procedure === "graphUpdates.setEnabled")).toBe(false);
    await page.getByRole("button", { name: "返回", exact: true }).click();
    await confirmAction(page, "暂停调度", "graphUpdates.setEnabled");
    expect(mock.runs.get(11)?.status).toBe("queued");
    await confirmAction(page, "恢复调度", "graphUpdates.setEnabled");
    await confirmAction(page, "取消执行 11", "graphUpdates.cancel");
    expect(mock.runs.get(11)?.status).toBe("cancelled");
    await confirmAction(page, "取消执行 12", "graphUpdates.cancel");
    expect(mock.runs.get(12)?.status).toBe("cancelled");
    await page.getByRole("navigation", { name: "执行历史分页" }).getByRole("button", { name: "下一页" }).click();
    await expect(page.getByRole("region", { name: "执行历史列表" }).locator("tbody tr")).toHaveCount(2);
    expect(mock.calls.filter((call) => call.procedure === "graphUpdates.get").at(-1)?.input).toEqual({ id: 12, page: 2, pageSize: 10 });
    await expect(page.getByRole("region", { name: "执行报告 #2", exact: true })).toContainText("本次图谱更新失败");
    const diagnostic = page.getByRole("region", { name: "失败校验报告", exact: true });
    await expect(diagnostic.getByLabel("失败校验计数").locator("dd")).toHaveText(["5", "1 项"]);
    await expect(diagnostic).toContainText("关系端点：未通过，异常 2 项");
    await expect(diagnostic).toContainText("不代表失败源记录数");
    await expect(diagnostic).toContainText("学科资源");
    await expect(diagnostic).toContainText("期刊与数据库");
    for (const width of [1280, 390, 320]) { await page.setViewportSize({ width, height: 844 }); await captureLayout(page, testInfo, `mock-failure-report-${width}`); }
    mock.runs.get(2)!.failureReport!.processedCount = null;
    await page.getByRole("button", { name: "刷新历史", exact: true }).click();
    await expect(diagnostic.getByLabel("失败校验计数").locator("dd")).toHaveText(["未确定", "1 项"]);
    await captureLayout(page, testInfo, "mock-failure-unknown-count-320");
    await page.getByRole("button", { name: "查看执行 1", exact: true }).click();
    await expect(page.getByRole("region", { name: "执行报告 #1", exact: true })).toContainText("本次图谱更新失败");
    await expect(diagnostic).toHaveCount(0);
    await expect(page.getByRole("region", { name: "执行报告 #1", exact: true }).locator(".mi-counts")).toHaveCount(0);
    await confirmAction(page, "重试执行 2", "graphUpdates.retry");
    await expect(page.getByRole("region", { name: "执行报告 #13", exact: true })).toContainText("重试自 #2 · 第 1 次重试");
    expect(mock.runs.get(2)?.status).toBe("failed");
    expect(mock.runs.get(13)).toMatchObject({ status: "queued", retryOfId: 2, retryNumber: 1 });
    expect(await page.locator("body").innerText()).not.toContain("private-internal-failure");
  });

  test("加载、错误恢复、5秒轮询与权限过期清除已展示数据", async ({ page }) => {
    const mock = await mockApi(page, [taskFixture(12)]);
    mock.runs.set(1, runFixture(1, "queued"));
    const release = mock.hold("graphUpdates.contract");
    mock.failures.set("graphUpdates.list", "INTERNAL_SERVER_ERROR");
    await page.goto(`${PATH}?task=12`);
    await page.getByRole("button", { name: "新建任务", exact: true }).click();
    await expect(page.getByText("正在加载任务配置…", { exact: true })).toBeVisible();
    release();
    await expect(page.getByRole("alert")).toContainText("任务列表加载失败");
    mock.failures.delete("graphUpdates.list");
    await page.getByRole("alert").getByRole("button", { name: "重试加载" }).click();
    await expect(page.getByRole("region", { name: "执行报告 #1", exact: true })).toContainText("等待执行");
    mock.runs.get(1)!.status = "running";
    await expect(page.getByRole("region", { name: "执行报告 #1", exact: true })).toContainText("正在更新图谱", { timeout: 8000 });
    mock.failures.set("graphUpdates.get", "NOT_FOUND");
    await page.getByRole("button", { name: "刷新历史", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("任务或执行记录不存在");
    await expect(page.getByRole("region", { name: "执行报告 #1", exact: true })).toHaveCount(0);
    mock.failures.set("graphUpdates.get", "UNAUTHORIZED");
    await page.getByRole("alert").getByRole("button", { name: "重试加载" }).click();
    await expect(page.getByRole("alert")).toContainText("登录已失效");
    await expect(page.getByRole("link", { name: "重新登录" })).toBeVisible();
    await expect(page.getByRole("region", { name: "图谱任务列表" })).toHaveCount(0);
    await expect(page.getByRole("form", { name: "创建图谱更新任务" })).toHaveCount(0);
    const count = mock.calls.length;
    await page.waitForTimeout(5500);
    expect(mock.calls).toHaveLength(count);
  });
});

test.describe("SW05/12 live isolated database", () => {
  test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
  let workerPool: { end: () => Promise<void> } | undefined;
  test.afterAll(async () => { await workerPool?.end(); });

  for (const touch of [false, true]) test(`真实UI登录、全量到定时增量、差异导出与无变化 ${touch ? "390触屏" : "1280普通窗口"}`, async ({ browser }, testInfo) => {
    test.setTimeout(120_000);
    // Imports that can load backend/.env occur only after the dedicated 3307 guard passes.
    const database = await openExportDatabase();
    const { runOneGraphUpdate } = await import("../../backend/src/lib/graph-update-worker.js");
    const { enqueueDueGraphUpdates } = await import("../../backend/src/lib/graph-update-store.js");
    workerPool = (await import("../../backend/src/db/client.js")).pool;
    const { db, schema } = database;
    const context = await browser.newContext({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
      viewport: { width: touch ? 390 : 1280, height: 844 }, locale: "zh-CN", timezoneId: "America/Los_Angeles", isMobile: touch, hasTouch: touch, reducedMotion: "reduce" });
    context.setDefaultTimeout(10_000);
    const page = await context.newPage();
    await localOnly(page);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const marker = `e2e-graph-${randomUUID()}`;
    let accounts: ExportAccount[] = [];
    const sourceIds: number[] = [];
    const snapshots: Detail[] = [];
    const graphBefore = await db.select({ version: schema.graphBuilds.version, status: schema.graphBuilds.status }).from(schema.graphBuilds);
    let ownsGraph = false;
    try {
      expect(await db.select({ id: schema.graphUpdateRuns.id }).from(schema.graphUpdateRuns).where(inArray(schema.graphUpdateRuns.status, ["queued", "running"])), "Exclusive fixture requires no other pending graph executions").toEqual([]);
      expect(await db.select({ id: schema.graphUpdateTasks.id }).from(schema.graphUpdateTasks).where(eq(schema.graphUpdateTasks.enabled, true)), "Exclusive fixture requires no enabled schedules").toEqual([]);
      ownsGraph = true;
      accounts = await createExportAccounts(database, marker);
      for (const suffix of ["update", "delete"]) {
        const [row] = await db.insert(schema.resources).values({ title: `${marker}-${suffix}`, resourceType: "paper", subject: "工学", status: "published", tags: [`${marker}-${suffix}`] });
        sourceIds.push(Number(row.insertId));
      }
      await testInfo.attach("fixture-identity", { body: JSON.stringify({ marker, accountIds: accounts.map((account) => account.id), sourceIds }), contentType: "application/json" });
      await loginExportAccount(page, accounts[0]!);
      if (touch) await page.getByRole("button", { name: "打开菜单", exact: true }).click();
      await page.getByRole("link", { name: "图谱更新任务", exact: true }).click();
      await expect(page).toHaveURL(PATH);
      const full = await createTask(page, `${marker}-full`, "full", "manual");
      const fullBefore = exportSuccess(await browserExportQuery<Detail>(page, "graphUpdates.get", { id: full.id, page: 1, pageSize: 10 }));
      expect(fullBefore.runs[0]).toMatchObject({ status: "queued", trigger: "manual" });
      expect(await runOneGraphUpdate({ runId: fullBefore.runs[0]!.id })).toMatchObject({ status: "succeeded", runId: fullBefore.runs[0]!.id });
      await expect(page.getByRole("region", { name: `执行报告 #${fullBefore.runs[0]!.id}`, exact: true })).toContainText("更新完成", { timeout: 10_000 });
      const fullDone = exportSuccess(await browserExportQuery<Detail>(page, "graphUpdates.get", { id: full.id, page: 1, pageSize: 10 }));
      expect(fullDone.runs[0]!.result!.updateReport.validation.valid).toBe(true);
      expect(fullDone.runs[0]!.result!.updateReport.processedCount).toBeGreaterThanOrEqual(2);
      snapshots.push(fullDone);

      await db.update(schema.resources).set({ title: `${marker}-updated`, tags: [`${marker}-new-tag`] }).where(eq(schema.resources.id, sourceIds[0]!));
      await db.delete(schema.resources).where(eq(schema.resources.id, sourceIds[1]!));
      const [added] = await db.insert(schema.resources).values({ title: `${marker}-added`, resourceType: "paper", subject: "理学", status: "published" });
      sourceIds.push(Number(added.insertId));
      const at = Math.floor((Date.now() + 8000) / 1000) * 1000;
      const scheduled = await createTask(page, `${marker}-incremental`, "incremental", "once", at);
      expect(scheduled.runAt).toBe(new Date(at).toISOString());
      expect(exportSuccess(await browserExportQuery<Detail>(page, "graphUpdates.get", { id: scheduled.id, page: 1, pageSize: 10 })).runs).toEqual([]);
      await expect.poll(() => Date.now(), { timeout: 12_000, intervals: [250, 500] }).toBeGreaterThanOrEqual(at);
      await enqueueDueGraphUpdates();
      const due = exportSuccess(await browserExportQuery<Detail>(page, "graphUpdates.get", { id: scheduled.id, page: 1, pageSize: 10 }));
      expect(due.runs[0]).toMatchObject({ status: "queued", taskId: scheduled.id });
      expect(await runOneGraphUpdate({ runId: due.runs[0]!.id })).toMatchObject({ status: "succeeded", runId: due.runs[0]!.id });
      await page.getByRole("button", { name: "刷新历史", exact: true }).click();
      const changed = exportSuccess(await browserExportQuery<Detail>(page, "graphUpdates.get", { id: scheduled.id, page: 1, pageSize: 10 }));
      snapshots.push(changed);
      const run = changed.runs[0]!;
      expect(run.status).toBe("succeeded");
      const report = run.result!.updateReport;
      expect(report.changes.changed).toBe(true);
      for (const kind of ["added", "updated", "deleted"] as const) expect(report.changes.nodes[kind]).toBeGreaterThan(0);
      expect(report.changes.edges.added).toBeGreaterThan(0);
      expect(report.changes.edges.deleted).toBeGreaterThan(0);
      expect(report.failedCount).toBe(0);
      expect(report.validation.checks.every((check) => check.passed && check.count === 0)).toBe(true);
      expect(Object.keys(report.sourceCounts).sort()).toEqual(["events", "experts", "frontier_news", "resources", "subject_databases"]);
      const reportSection = page.getByRole("region", { name: `执行报告 #${run.id}`, exact: true });
      await expect(reportSection).toContainText("更新完成，已发布图谱变化。");
      await expect(page.getByRole("button", { name: "恢复调度", exact: true })).toHaveCount(0);
      for (const [label, counts] of [["节点", report.changes.nodes], ["关系", report.changes.edges]] as const) {
        const row = page.getByRole("region", { name: "图谱差异", exact: true }).getByRole("row", { name: new RegExp(`^${label}`) });
        await expect(row.getByRole("cell")).toHaveText([String(counts.added), String(counts.updated), String(counts.deleted)]);
      }
      const exportedJson = await download(page, "json", testInfo);
      const exported = JSON.parse(exportedJson.content);
      expect(exported).toMatchObject({ task: changed.task, run, schemaVersion: "graph-update-export-v1" });
      expect(exportedJson.filename).toBe(`graph-update-${run.id}.json`);
      expect(Number.isFinite(Date.parse(exported.exportedAt))).toBe(true);
      const exportedCsv = await download(page, "csv", testInfo);
      const rows = parseCsv(exportedCsv.content);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ task_id: String(scheduled.id), run_id: String(run.id), mode: "incremental", status: "succeeded", graph_version: String(run.graphVersion) });
      expect(JSON.parse(rows[0]!.update_report!)).toEqual(report);
      expect(exportedCsv.content.charCodeAt(0)).toBe(0xFEFF);
      await page.reload();
      await expect(page.getByRole("region", { name: `执行报告 #${run.id}`, exact: true })).toContainText("更新完成，已发布图谱变化。");
      await captureLayout(page, testInfo, `real-diff-${touch ? "390-touch" : "1280-window"}`, touch);
      if (!touch) for (const width of [390, 320]) { await page.setViewportSize({ width, height: 844 }); await captureLayout(page, testInfo, `real-diff-${width}-window`); }
      if (touch) {
        await page.setViewportSize({ width: 320, height: 844 });
        await captureLayout(page, testInfo, "real-diff-320-touch", true);
        for (const [taskId, runId] of [[full.id, fullBefore.runs[0]!.id], [scheduled.id, run.id]]) {
          await revealTouchTableAction(page, testInfo, "图谱任务列表", `查看任务 ${taskId}`, `touch-320-task-action-${taskId}`);
          await page.getByRole("button", { name: `查看任务 ${taskId}`, exact: true }).tap();
          await expect(page).toHaveURL(`${PATH}?task=${taskId}`);
          await expect(page.getByRole("heading", { name: `任务详情 #${taskId}`, exact: true })).toBeVisible();
          await expect(page.getByRole("region", { name: `执行报告 #${runId}`, exact: true })).toContainText("更新完成");
        }
        await revealTouchTableAction(page, testInfo, "执行历史列表", `查看执行 ${run.id}`, "touch-320-run-action");
        await page.getByRole("button", { name: `查看执行 ${run.id}`, exact: true }).tap();
        await expect(page.getByRole("region", { name: `执行报告 #${run.id}`, exact: true })).toContainText("更新完成，已发布图谱变化。");
      }

      const noop = await createTask(page, `${marker}-noop`, "incremental", "manual");
      const noopBefore = exportSuccess(await browserExportQuery<Detail>(page, "graphUpdates.get", { id: noop.id, page: 1, pageSize: 10 }));
      expect(await runOneGraphUpdate({ runId: noopBefore.runs[0]!.id })).toMatchObject({ status: "succeeded", runId: noopBefore.runs[0]!.id });
      const unchanged = exportSuccess(await browserExportQuery<Detail>(page, "graphUpdates.get", { id: noop.id, page: 1, pageSize: 10 }));
      snapshots.push(unchanged);
      expect(unchanged.runs[0]!.graphVersion).toBe(run.graphVersion);
      expect(unchanged.runs[0]!.result).toMatchObject({ status: "noop", updateReport: { changes: { changed: false, nodes: { added: 0, updated: 0, deleted: 0 }, edges: { added: 0, updated: 0, deleted: 0 } } } });
      await expect(page.getByRole("region", { name: `执行报告 #${unchanged.runs[0]!.id}`, exact: true })).toContainText("图谱版本保持不变", { timeout: 10_000 });
      const recurring = await createTask(page, `${marker}-periodic`, "incremental", "repeat", Date.now() + 120_000);
      expect(recurring.repeatMinutes).toBe(15);
      await confirmAction(page, "暂停调度", "graphUpdates.setEnabled", touch);
      await expect(page.getByRole("button", { name: "恢复调度", exact: true })).toBeVisible();
      await confirmAction(page, "恢复调度", "graphUpdates.setEnabled", touch);
      await confirmAction(page, "暂停调度", "graphUpdates.setEnabled", touch);
      const cancelled = await createTask(page, `${marker}-cancel`, "incremental", "manual");
      const cancelDetail = exportSuccess(await browserExportQuery<Detail>(page, "graphUpdates.get", { id: cancelled.id, page: 1, pageSize: 10 }));
      if (touch) await revealTouchTableAction(page, testInfo, "执行历史列表", `取消执行 ${cancelDetail.runs[0]!.id}`, "touch-320-cancel-action");
      await confirmAction(page, `取消执行 ${cancelDetail.runs[0]!.id}`, "graphUpdates.cancel", touch);
      await expect(page.getByRole("region", { name: `执行报告 #${cancelDetail.runs[0]!.id}`, exact: true })).toContainText("本次执行已取消");
      if (touch) expect(await pointerState(page)).toMatchObject({ coarse: true, hover: false, width: 320, height: 844 });

      const userContext = await browser.newContext({ baseURL: EXPORT_BASE_URL, serviceWorkers: "block" });
      try {
        const userPage = await userContext.newPage(); await localOnly(userPage); await loginExportAccount(userPage, accounts[1]!);
        expect((await browserExportQuery(userPage, "graphUpdates.get", { id: full.id, page: 1, pageSize: 10 })).error?.code).toBe("FORBIDDEN");
        expect((await browserExportQuery(userPage, "graphUpdates.exportRun", { runId: run.id, format: "json" })).error?.code).toBe("FORBIDDEN");
        await userPage.goto(PATH);
        await expect(userPage).toHaveURL(/\/login\?/);
        await expect(userPage.getByRole("heading", { name: "图谱更新任务", exact: true })).toHaveCount(0);
      } finally { await userContext.close(); }
      for (const snapshot of snapshots) {
        for (const key of ["createdBy", "requestKey", "requestHash"]) expect(snapshot.task).not.toHaveProperty(key);
        for (const item of snapshot.runs) {
          expect(item.failureReport).toBeNull();
          for (const key of ["leaseOwner", "leaseExpiresAt", "retryRequestKey", "requestedBy"]) expect(item).not.toHaveProperty(key);
        }
      }
      expect(errors).toEqual([]);
      await testInfo.attach("real-reconciliation", { body: JSON.stringify({ marker, touch, timezone: "America/Los_Angeles", snapshots, csvRows: rows }, null, 2), contentType: "application/json" });
    } finally {
      await context.close().catch(() => undefined);
      try {
        const ids = accounts.map((account) => account.id);
        if (ids.length) {
          const runs = await db.select({ id: schema.graphUpdateRuns.id }).from(schema.graphUpdateRuns).where(inArray(schema.graphUpdateRuns.requestedBy, ids)).orderBy(desc(schema.graphUpdateRuns.id));
          for (const run of runs) await db.delete(schema.graphUpdateRuns).where(eq(schema.graphUpdateRuns.id, run.id));
          await db.delete(schema.graphUpdateTasks).where(inArray(schema.graphUpdateTasks.createdBy, ids));
          expect(await db.select({ id: schema.graphUpdateRuns.id }).from(schema.graphUpdateRuns).where(inArray(schema.graphUpdateRuns.requestedBy, ids))).toEqual([]);
          expect(await db.select({ id: schema.graphUpdateTasks.id }).from(schema.graphUpdateTasks).where(inArray(schema.graphUpdateTasks.createdBy, ids))).toEqual([]);
        }
        if (sourceIds.length) await db.delete(schema.resources).where(inArray(schema.resources.id, sourceIds));
        // A full rebuild retires/cleans previous payloads. Only the dedicated isolated
        // graph tables may be cleared; task/source/audit cleanup remains fixture-owned.
        if (ownsGraph) {
          await db.delete(schema.graphCommunities);
          await db.delete(schema.graphEdges);
          await db.delete(schema.graphNodes);
          await db.delete(schema.graphBuilds);
        }
        await removeExportAccounts(database, accounts);
        await testInfo.attach("fixture-cleanup", { body: JSON.stringify({ marker, taskRunSourceAuditCleanup: "fixture-owned", isolatedGraphCleared: ownsGraph, previousGraphVersions: graphBefore }), contentType: "application/json" });
      } finally { await database.pool.end(); }
    }
  });
});
