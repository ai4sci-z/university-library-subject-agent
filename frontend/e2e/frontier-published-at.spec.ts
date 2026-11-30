import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { and, desc, eq, like } from "drizzle-orm";
import {
  EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, procedureInput, readExportResponse,
  type ExportAccount, type ExportDatabase
} from "./helpers/export-loop";

type RegisterCleanup = (name: string, action: () => Promise<unknown>) => void;
const test = base.extend<{ cleanup: RegisterCleanup }>({
  cleanup: [async ({ browser }, use, testInfo) => {
    const actions: Array<{ name: string; action: () => Promise<unknown> }> = [];
    try {
      await use((name, action) => actions.push({ name, action }));
    } finally {
      // Fixture teardown has its own budget and runs before the browser fixture closes.
      const results: Array<{ name: string; status: "passed" | "failed" }> = [];
      for (const { name, action } of actions.reverse()) {
        try {
          if (!name.endsWith("context") || browser.isConnected()) await action();
          results.push({ name, status: "passed" });
        } catch {
          results.push({ name, status: "failed" });
        }
      }
      const cleanupPath = testInfo.outputPath("sw23-cleanup.json");
      await writeFile(cleanupPath, `${JSON.stringify(results, null, 2)}\n`);
      await testInfo.attach("sw23-cleanup", { path: cleanupPath, contentType: "application/json" });
      const failed = results.filter((result) => result.status === "failed");
      if (failed.length) throw new Error(`SW23 teardown failed: ${failed.map((result) => result.name).join(", ")}`);
    }
  }, { timeout: 60_000 }]
});

// Coordinator only: run against the existing 5190/8790 service backed by 3307/subject_agent_test.
// The helper creates random strong-password accounts and never imports backend env/client at discovery.
// Set E2E_BASE_URL to http://127.0.0.1:5190 and DATABASE_URL to the isolated database connection.
// Run: npm --workspace frontend run test:e2e -- frontier-published-at --workers=1 --retries=0
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] },
  serviceWorkers: "block", trace: "off", video: "off", actionTimeout: 10_000, navigationTimeout: 20_000 });

type FrontierRow = { id: number; title: string; publishedAt: string | null; metadataVerifiedAt: string | null };
type FrontierList = { items: FrontierRow[]; total: number };
const timeLabel = "发布时间（北京时间）";
const historicalInput = "2020-02-29T00:15:37";
const historicalInstant = "2020-02-28T16:15:37.000Z";
const revisedInput = "2021-01-01T00:05:09";
const revisedInstant = "2020-12-31T16:05:09.000Z";

async function openEditor(page: Page, database: ExportDatabase, id: number) {
  const table = database.schema.frontierNews;
  const rows = await database.db.select({ id: table.id }).from(table).orderBy(desc(table.publishedAt));
  const index = rows.findIndex((row) => row.id === id);
  expect(index).toBeGreaterThanOrEqual(0);
  const targetPage = Math.floor(index / 30) + 1;
  const pending = page.waitForResponse((response) => procedureNames(response).includes("frontier.adminList"));
  await page.goto("/admin/frontier");
  await readExportResponse(await pending, "frontier.adminList");
  if (targetPage !== 1) {
    const pagination = page.locator(".admin-table .pagination");
    const target = pagination.getByRole("button", { name: String(targetPage), exact: true });
    let currentPage = 1;
    const move = async (nextPage: number, button: string) => {
      const changed = page.waitForResponse((response) => procedureInput(response.request(), "frontier.adminList")?.page === nextPage);
      await pagination.getByRole("button", { name: button, exact: true }).click();
      await readExportResponse(await changed, "frontier.adminList");
      currentPage = nextPage;
      await expect(pagination.getByRole("button", { name: String(nextPage), exact: true })).toHaveClass("active");
    };
    if (!await target.count()) {
      const lastPage = Math.ceil(rows.length / 30);
      await move(lastPage, String(lastPage));
      while (!await target.count()) await move(currentPage - 1, "上一页");
    }
    if (currentPage !== targetPage) await move(targetPage, String(targetPage));
  }
  const [record] = await database.db.select({ title: table.title }).from(table).where(eq(table.id, id));
  await page.locator(".admin-table tbody tr").filter({ has: page.getByRole("cell", { name: record!.title, exact: true }) })
    .getByRole("button", { name: "编辑", exact: true }).click();
  return page.getByRole("dialog", { name: "编辑前沿动态", exact: true });
}

async function expectTimeControlFits(page: Page, dialog: Locator) {
  const input = dialog.getByLabel(timeLabel, { exact: true });
  await input.scrollIntoViewIfNeeded();
  await expect(input).toHaveAttribute("type", "datetime-local");
  await expect(input).toHaveAttribute("step", "1");
  await expect(input).toHaveAccessibleDescription(/Asia\/Shanghai.*UTC\+08:00/);
  const geometry = await input.evaluate((element) => {
    const control = element.getBoundingClientRect();
    const label = element.closest("label")!.getBoundingClientRect();
    const body = element.closest(".responsive-form-dialog__body")!;
    const shell = element.closest("[role=dialog]")!.getBoundingClientRect();
    return { control: { left: control.left, right: control.right, height: control.height },
      label: { left: label.left, right: label.right }, shell: { left: shell.left, right: shell.right },
      overflow: body.scrollWidth - body.clientWidth, width: innerWidth, fontSize: parseFloat(getComputedStyle(element).fontSize) };
  });
  expect(geometry.control.left).toBeGreaterThanOrEqual(geometry.label.left - 1);
  expect(geometry.control.right).toBeLessThanOrEqual(geometry.label.right + 1);
  expect(geometry.shell.left).toBeGreaterThanOrEqual(0);
  expect(geometry.shell.right).toBeLessThanOrEqual(geometry.width + 1);
  expect(geometry.overflow).toBeLessThanOrEqual(1);
  expect(geometry.control.height).toBeGreaterThanOrEqual(44);
  if (geometry.width <= 560) expect(geometry.fontSize).toBeGreaterThanOrEqual(16);
  await expect(dialog.getByRole("button", { name: /保存/ })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
}

async function expectPublicRecord(page: Page, database: ExportDatabase, id: number, title: string, instant: string, date: string) {
  const table = database.schema.frontierNews;
  const rows = await database.db.select({ id: table.id }).from(table)
    .where(and(eq(table.status, "published"), eq(table.subject, "理学"), eq(table.newsType, "news")))
    .orderBy(desc(table.publishedAt));
  const index = rows.findIndex((row) => row.id === id);
  expect(index).toBeGreaterThanOrEqual(0);
  const pending = page.waitForResponse((response) => procedureNames(response).includes("frontier.list"));
  await page.goto(`/frontier?${new URLSearchParams({ subject: "理学", type: "行业新闻", page: String(Math.floor(index / 12) + 1) })}`);
  const result = await readExportResponse<FrontierList>(await pending, "frontier.list");
  expect(result.items.find((row) => row.id === id)?.publishedAt).toBe(instant);
  const card = page.locator(".frontier-grid article", { hasText: title });
  await expect(card.locator(".frontier-card-foot small")).toHaveText(`${date} · SW23 自制测试来源`);
  const detail = page.waitForResponse((response) => procedureNames(response).includes("frontier.byId"));
  await card.getByRole("link", { name: "查看详情 →" }).click();
  expect((await readExportResponse<FrontierRow>(await detail, "frontier.byId")).publishedAt).toBe(instant);
  await expect(page.locator(".frontier-banner h1")).toHaveText(title);
  await expect(page.locator(".frontier-banner p")).toHaveText(`${date} · SW23 自制测试来源`);
  await page.reload();
  await expect(page.locator(".frontier-banner p")).toHaveText(`${date} · SW23 自制测试来源`);
}

for (const scenario of [
  { width: 1440, height: 900, timezoneId: "Asia/Shanghai", hasTouch: false },
  { width: 1280, height: 800, timezoneId: "America/Los_Angeles", hasTouch: false },
  { width: 390, height: 844, timezoneId: "America/Los_Angeles", hasTouch: true },
  { width: 320, height: 740, timezoneId: "UTC", hasTouch: true }
]) {
  test(`SW23 历史发布时间创建、修订、刷新、公开排序与旧数据修复 ${scenario.width}px ${scenario.timezoneId}`, async ({ browser, cleanup }, testInfo) => {
    test.setTimeout(180_000);
    expect(exportEnvironmentEnabled, exportEnvironmentReason).toBe(true);
    const database = await openExportDatabase();
    const { db, schema: { frontierNews } } = database;
    const marker = `e2e-sw23-${randomUUID()}`;
    let accounts: ExportAccount[] = [];
    cleanup("database pool", () => database.pool.end());
    cleanup(`temporary accounts ${marker}`, () => removeExportAccounts(database, accounts));
    cleanup(`frontier rows ${marker}`, async () => {
      await db.delete(frontierNews).where(like(frontierNews.title, `${marker}%`));
      expect(await db.select({ id: frontierNews.id }).from(frontierNews).where(like(frontierNews.title, `${marker}%`))).toEqual([]);
    });
    const options = { baseURL: EXPORT_BASE_URL, viewport: { width: scenario.width, height: scenario.height },
      timezoneId: scenario.timezoneId, hasTouch: scenario.hasTouch, locale: "zh-CN",
      storageState: { cookies: [], origins: [] }, serviceWorkers: "block" as const };
    const adminContext = await browser.newContext(options);
    cleanup("admin context", () => adminContext.close());
    adminContext.setDefaultTimeout(10_000);
    adminContext.setDefaultNavigationTimeout(20_000);
    const publicContext = await browser.newContext(options);
    cleanup("public context", () => publicContext.close());
    publicContext.setDefaultTimeout(10_000);
    publicContext.setDefaultNavigationTimeout(20_000);
    const admin = await adminContext.newPage();
    const publicPage = await publicContext.newPage();
    const activate = (control: Locator) => scenario.hasTouch ? control.tap() : control.click();
    const pageErrors: string[] = [];
    admin.on("pageerror", (error) => pageErrors.push(error.message));
    publicPage.on("pageerror", (error) => pageErrors.push(error.message));
    {
      accounts = await createExportAccounts(database, marker);
      await loginExportAccount(admin, accounts[0]!);
      await admin.goto("/admin/frontier");
      await activate(admin.getByRole("button", { name: "+ 发布动态", exact: true }));
      const dialog = admin.getByRole("dialog", { name: "发布前沿动态", exact: true });
      const input = dialog.getByLabel(timeLabel, { exact: true });
      const defaultTime = Date.parse(`${await input.inputValue()}+08:00`);
      expect(Math.abs(defaultTime - Date.now())).toBeLessThan(60_000);
      await expectTimeControlFits(admin, dialog);
      const title = `${marker} 历史新闻`;
      await dialog.getByLabel("动态标题", { exact: true }).fill(title);
      await dialog.getByRole("combobox", { name: "类型", exact: true }).selectOption("news");
      await dialog.getByRole("combobox", { name: "学科", exact: true }).selectOption("理学");
      await dialog.getByLabel("来源机构", { exact: true }).fill("SW23 自制测试来源");
      await dialog.getByLabel("官方来源（HTTPS）", { exact: true }).fill("https://example.invalid/sw23-original");
      await dialog.getByLabel("作者/编辑", { exact: true }).fill("SW23 测试编辑");
      await dialog.getByLabel("内容摘要", { exact: true }).fill("自制发布时间维护测试摘要。");
      await dialog.getByLabel("正文/材料说明", { exact: true }).fill("自制测试内容，仅核验日期持久化与公开展示，不转载第三方正文。");
      await dialog.getByLabel("重点观察（每行一条）", { exact: true }).fill("原发时间可以是历史日期");

      let createRequests = 0;
      admin.on("request", (request) => { if (procedureNames(request).includes("frontier.create")) createRequests++; });
      await input.fill("");
      await activate(dialog.getByRole("button", { name: "保存并发布", exact: true }));
      await expect(dialog.getByRole("alert")).toHaveText("请填写发布时间（北京时间）。");
      await expect(input).toBeFocused();
      expect(createRequests).toBe(0);
      await input.fill("0999-12-31T12:00");
      await activate(dialog.getByRole("button", { name: "保存并发布", exact: true }));
      await expect(dialog.getByRole("alert")).toHaveText("请输入有效的发布时间（北京时间）。");
      expect(createRequests).toBe(0);
      await input.fill(historicalInput);
      await expect(input).toHaveAttribute("aria-invalid", "false");
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      await expectTimeControlFits(admin, dialog);
      const formScreenshot = testInfo.outputPath("historical-publication-form.png");
      await dialog.screenshot({ path: formScreenshot });
      await testInfo.attach("historical-publication-form", { path: formScreenshot, contentType: "image/png" });
      const createdResponse = admin.waitForResponse((response) => procedureNames(response).includes("frontier.create"));
      await activate(dialog.getByRole("button", { name: "保存并发布", exact: true }));
      const created = await createdResponse;
      expect(procedureInput(created.request(), "frontier.create")?.publishedAt).toBe(historicalInstant);
      const { id } = await readExportResponse<{ id: number }>(created, "frontier.create");
      await expect(dialog).toHaveCount(0);
      expect(createRequests).toBe(1);
      const stored = async () => (await db.select().from(frontierNews).where(eq(frontierNews.id, id)))[0]!;
      expect((await stored()).publishedAt?.toISOString()).toBe(historicalInstant);

      const [companion] = await db.insert(frontierNews).values({
        title: `${marker} 排序参照`, subject: "理学", newsType: "news", status: "published",
        summary: "自制排序参照，不覆盖现有数据。", sourceName: "SW23 自制测试来源",
        publishedAt: new Date("2020-06-01T00:00:00Z")
      });
      const companionId = Number(companion.insertId);
      await expectPublicRecord(publicPage, database, id, title, historicalInstant, "2020-02-29");
      const orderedIds = async () => exportSuccess(await browserExportQuery<FrontierList>(publicPage, "frontier.list", {
        keyword: marker, subject: "理学", type: "news", page: 1, pageSize: 100
      })).items.map((row) => row.id);
      expect(await orderedIds()).toEqual([companionId, id]);

      let editor = await openEditor(admin, database, id);
      await expect(editor.getByLabel(timeLabel, { exact: true })).toHaveValue(historicalInput);
      await editor.getByLabel(timeLabel, { exact: true }).fill(revisedInput);
      const updatedResponse = admin.waitForResponse((response) => procedureNames(response).includes("frontier.update"));
      await activate(editor.getByRole("button", { name: "保存修改", exact: true }));
      const updated = await updatedResponse;
      expect(procedureInput(updated.request(), "frontier.update")?.publishedAt).toBe(revisedInstant);
      await readExportResponse(updated, "frontier.update");
      await expect(editor).toHaveCount(0);
      expect((await stored()).publishedAt?.toISOString()).toBe(revisedInstant);
      editor = await openEditor(admin, database, id);
      await expect(editor.getByLabel(timeLabel, { exact: true })).toHaveValue(revisedInput);
      await editor.getByRole("button", { name: "取消", exact: true }).click();
      expect(await orderedIds()).toEqual([id, companionId]);
      await expectPublicRecord(publicPage, database, id, title, revisedInstant, "2021-01-01");
      const detailScreenshot = testInfo.outputPath("revised-publication-detail.png");
      await publicPage.screenshot({ path: detailScreenshot, fullPage: true });
      await testInfo.attach("revised-publication-detail", { path: detailScreenshot, contentType: "image/png" });

      // Only this test's row is made incomplete, exercising the existing legacy repair path.
      await db.update(frontierNews).set({ metadataVerifiedAt: null, body: null, author: null, publishedAt: null }).where(eq(frontierNews.id, id));
      editor = await openEditor(admin, database, id);
      await expect(editor.getByLabel(timeLabel, { exact: true })).toHaveValue("");
      await activate(editor.getByRole("button", { name: "保存修复进度", exact: true }));
      await expect(editor.getByRole("alert")).toHaveText("请填写发布时间（北京时间）。");
      expect((await stored()).publishedAt).toBeNull();
      await editor.getByLabel(timeLabel, { exact: true }).fill(historicalInput);
      const repairedResponse = admin.waitForResponse((response) => procedureNames(response).includes("frontier.update"));
      await activate(editor.getByRole("button", { name: "保存修复进度", exact: true }));
      const repaired = await repairedResponse;
      expect(procedureInput(repaired.request(), "frontier.update")?.publishedAt).toBe(historicalInstant);
      await readExportResponse(repaired, "frontier.update");
      await expect(editor).toHaveCount(0);
      const legacy = await stored();
      expect(legacy.publishedAt?.toISOString()).toBe(historicalInstant);
      expect(legacy.metadataVerifiedAt).toBeNull();
      expect(legacy.body).toBeNull();
      editor = await openEditor(admin, database, id);
      await expect(editor.getByLabel(timeLabel, { exact: true })).toHaveValue(historicalInput);
      await editor.getByRole("button", { name: "取消", exact: true }).click();
      await admin.getByRole("button", { name: "+ 发布动态", exact: true }).click();
      const fresh = admin.getByRole("dialog", { name: "发布前沿动态", exact: true });
      expect(Math.abs(Date.parse(`${await fresh.getByLabel(timeLabel, { exact: true }).inputValue()}+08:00`) - Date.now())).toBeLessThan(60_000);
      await expect(fresh.getByRole("alert")).toHaveCount(0);
      await fresh.getByRole("button", { name: "取消", exact: true }).click();
      expect(pageErrors).toEqual([]);
    }
  });
}
