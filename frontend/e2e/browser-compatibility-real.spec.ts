import { expect, test, type Page, type Response } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { compatibilityDatabaseAllowed, compatibilityFixture } from "../../backend/tests/fixtures/browser-compatibility.js";
import { parseCsv } from "../../backend/src/lib/csv-parser.js";

const base = "http://127.0.0.1:5192", api = "http://127.0.0.1:8792";
const enabled = compatibilityDatabaseAllowed() && process.env.E2E_BASE_URL === base;
// Ordinary suite discovery must remain inert. The dedicated runner rejects every skip.
test.skip(!enabled, "Run scripts/run-browser-compatibility.mjs with the exclusive 3307 handover");
const names = (response: Response) => decodeURIComponent(new URL(response.url()).pathname.slice(6)).split(",");
async function result<T>(response: Response, procedure: string): Promise<T> {
  expect(new URL(response.url()).origin).toBe(api);
  expect(response.status()).toBe(200);
  const body = await response.json(), item = Array.isArray(body) ? body[names(response).indexOf(procedure)] : body;
  expect(item.error).toBeUndefined();
  return item.result.data as T;
}
async function after<T>(page: Page, procedure: string, action: () => Promise<unknown>): Promise<T> {
  const [response] = await Promise.all([page.waitForResponse(response => names(response).includes(procedure)), action()]);
  return result<T>(response, procedure);
}
type Search = { items: Array<{ id: number; title: string }>; total: number; page: number };

for (const width of [1280, 640]) test(`real business loop desktop-window-${width}`, async ({ page, browser, context }, testInfo) => {
  expect(enabled).toBe(true);
  await page.setViewportSize({ width, height: 900 });
  const fixture = await compatibilityFixture();
  const user = fixture.accounts[0]!, admin = fixture.accounts[1]!;
  const adminContext = await browser.newContext({ baseURL: base, viewport: { width, height: 900 },
    locale: "zh-CN", serviceWorkers: "block", acceptDownloads: true });
  const adminPage = await adminContext.newPage();
  const errors: string[] = [], external: string[] = [], completed: string[] = [], shots: string[] = [];
  const record = (phase: string) => { completed.push(phase); testInfo.annotations.push({ type: "compatibility-phase", description: phase }); };
  for (const current of [context, adminContext]) {
    await current.route(url => ["http:", "https:"].includes(url.protocol) && ![base, api].includes(url.origin), async route => {
      external.push(new URL(route.request().url()).origin); await route.abort("blockedbyclient");
    });
    await current.routeWebSocket(url => ![base, api].includes(url.origin.replace(/^ws/, "http")), socket => {
      external.push("websocket"); socket.close();
    });
  }
  for (const current of [page, adminPage]) current.on("pageerror", error => errors.push(error.name));
  const capture = async (current: Page, name: string) => {
    await current.evaluate(async () => { await document.fonts.ready; });
    for (const card of await current.locator(".resource-card").all()) {
      await card.scrollIntoViewIfNeeded(); await expect(card).toHaveCSS("opacity", "1");
    }
    await current.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
    expect(await current.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    const path = testInfo.outputPath(`${testInfo.project.name}-${width}-${name}.png`);
    await current.screenshot({ path, fullPage: true, animations: "disabled" });
    shots.push(name);
    await testInfo.attach(name, { path, contentType: "image/png" });
  };
  const login = async (current: Page, account: typeof user) => {
    const destination = account.role === "admin" ? "/admin/audit" : "/resources";
    await current.goto(`/login?role=${account.role}&returnTo=${encodeURIComponent(destination)}`);
    await current.getByLabel("用户名", { exact: true }).fill(account.username);
    await current.getByPlaceholder("输入密码", { exact: true }).fill(account.password);
    await current.locator(".auth-agreement input").check();
    const [response] = await Promise.all([current.waitForResponse(response => names(response).includes("localAuth.login")),
      current.getByRole("button", { name: "登录", exact: true }).click()]);
    expect(response.status()).toBe(200);
    await expect(current).toHaveURL(`${base}${destination}`);
  };
  try {
    await login(page, user); record("user-login");
    await login(adminPage, admin); record("admin-login");
    const initial = await after<Search>(page, "resources.unifiedSearch", () => page.goto(`/resources?${new URLSearchParams({
      keyword: fixture.marker, scope: "all", subject: "工学"
    })}`));
    expect(initial.total).toBe(25); // 23 public engineering resources and two catalogs.
    const filtered = await after<Search>(page, "resources.unifiedSearch", () => page.getByRole("group", { name: "资源类型", exact: true })
      .getByRole("button", { name: "学术成果", exact: true }).click());
    expect(filtered.total).toBe(22); record("filter");
    const selected = fixture.resources.filter(row => row.selected).sort((a, b) => a.year - b.year);
    for (const direction of ["year_desc", "year_asc"]) {
      const rows = direction === "year_asc" ? selected : [...selected].reverse();
      const sorted = await after<Search>(page, "resources.unifiedSearch", () => page.getByRole("combobox", { name: "排序方式", exact: true }).selectOption(direction));
      expect(sorted.items.map(row => row.id)).toEqual(rows.slice(0, 18).map(row => row.id));
      await expect(page.locator(".resource-card h3")).toHaveText(rows.slice(0, 18).map(row => row.title));
    }
    const second = await after<Search>(page, "resources.unifiedSearch", () => page.getByRole("button", { name: "下一页", exact: true }).click());
    expect(second.items.map(row => row.id)).toEqual(selected.slice(18).map(row => row.id));
    const refreshed = await after<Search>(page, "resources.unifiedSearch", () => page.reload());
    expect(refreshed).toMatchObject({ page: 2, total: 22 });
    expect(refreshed.items.map(row => row.id)).toEqual(second.items.map(row => row.id)); record("sort-pagination-refresh");
    for (const format of ["csv", "json"]) {
      await page.getByRole("combobox", { name: "导出格式", exact: true }).selectOption(format);
      const downloadPending = page.waitForEvent("download");
      const payload = await after<string>(page, "resources.export", () => page.getByRole("button", { name: `导出 ${format.toUpperCase()}`, exact: true }).click());
      const download = await downloadPending;
      expect(download.suggestedFilename()).toBe(`subject-unified-resources.${format}`);
      const path = testInfo.outputPath(`${testInfo.project.name}-${width}-resources.${format}`);
      await download.saveAs(path);
      const text = await readFile(path, "utf8"); expect(text).toBe(payload);
      if (format === "csv") {
        expect(text.charCodeAt(0)).toBe(0xFEFF);
        const rows = parseCsv(text);
        expect(rows.map(row => Number(row.id))).toEqual(selected.map(row => row.id));
        expect(rows.map(row => row["标题"])).toEqual(selected.map(row => row.title));
        expect(rows.every(row => row["作者/来源"] === "Author, A\nAuthor B")).toBe(true);
      } else {
        const data = JSON.parse(text);
        expect(data).toMatchObject({ schemaVersion: "resource-search-export-v1", rowCount: 22, scope: "all" });
        expect(data.items.map((row: { id: number }) => row.id)).toEqual(selected.map(row => row.id));
        expect(data.items.map((row: { title: string }) => row.title)).toEqual(selected.map(row => row.title));
      }
      await testInfo.attach(`resources-${format}`, { path, contentType: format === "csv" ? "text/csv" : "application/json" });
      record(`download-${format}`);
    }
    await capture(page, "resources");
    await page.goto(`/resources/db-resource-${selected[0]!.id}`);
    const note = "兼容性阅读笔记：标注保存后刷新仍保留。";
    const panel = page.locator(".resource-annotation-section");
    await panel.getByPlaceholder("记录你的阅读要点").fill(note);
    const saved = await after<{ id: number }>(page, "annotations.create", () => panel.getByRole("button", { name: "保存标注", exact: true }).click());
    expect(await fixture.notes(user.id)).toMatchObject([{ id: saved.id, content: note, resourceId: selected[0]!.id, userId: user.id }]);
    await page.reload();
    await expect(panel.getByRole("listitem").filter({ hasText: note })).toBeVisible();
    await capture(page, "annotation"); record("annotation-persisted");
    await adminPage.getByLabel("操作者用户 ID", { exact: true }).fill(String(user.id));
    await adminPage.getByLabel("操作名称", { exact: true }).fill("resource.export");
    await expect(adminPage.getByRole("button", { name: "刷新结果", exact: true })).toBeEnabled();
    const audits = await after<{ items: Array<{ id: number; actorId: number; action: string; requestId: string }>; total: number }>(adminPage,
      "audit.list", () => adminPage.getByRole("button", { name: "刷新结果", exact: true }).click());
    const stored = (await fixture.audits(user.id)).filter(row => row.action === "resource.export");
    expect(audits.total).toBe(2); expect(stored).toHaveLength(2);
    expect(audits.items.map(row => row.id).sort()).toEqual(stored.map(row => row.id).sort());
    expect(audits.items.every(row => row.actorId === user.id && Boolean(row.requestId))).toBe(true);
    await expect(adminPage.locator("tbody tr")).toHaveCount(2);
    await capture(adminPage, "audit"); record("audit-reconciled");
    // Replay the old token in memory only. No auth storage, HAR, headers or trace is persisted.
    const token = await page.evaluate(() => sessionStorage.getItem("library-subject-agent-token"));
    expect(token).toBeTruthy();
    const before = await page.request.get(`${api}/trpc/annotations.listAllMine?input=${encodeURIComponent(JSON.stringify({ page: 1, pageSize: 20 }))}`,
      { headers: { authorization: `Bearer ${token}` } });
    expect(before.status()).toBe(200);
    if (await page.locator(".header-signout").isVisible()) await page.locator(".header-signout").click();
    else {
      await page.getByRole("button", { name: "打开导航菜单", exact: true }).click();
      await page.locator(".mobile-signout").click();
    }
    await after(page, "auth.logout", () => page.getByRole("alertdialog").getByRole("button", { name: "退出登录", exact: true }).click());
    await expect(page).toHaveURL(`${base}/`);
    expect(await page.evaluate(() => sessionStorage.getItem("library-subject-agent-token"))).toBeNull();
    const replay = await page.request.get(`${api}/trpc/annotations.listAllMine?input=${encodeURIComponent(JSON.stringify({ page: 1, pageSize: 20 }))}`,
      { headers: { authorization: `Bearer ${token}` } });
    expect(replay.status()).toBe(401); record("logout-old-token-rejected");
    expect(errors).toEqual([]); expect(external).toEqual([]);
  } catch (error) {
    // Capture failures without exposing synthetic passwords or auth state.
    for (const [current, label] of [[page, "user"], [adminPage, "admin"]] as const) {
      if (!current.isClosed()) await current.screenshot({ path: testInfo.outputPath(`${testInfo.project.name}-${width}-failure-${label}.png`),
        fullPage: true, animations: "disabled", mask: [current.locator("input")] }).catch(() => undefined);
    }
    throw error;
  } finally {
    await page.close(); await adminContext.close();
    await fixture.cleanup();
    testInfo.annotations.push({ type: "compatibility-summary", description: JSON.stringify({ width, version: browser.version(),
      completed, screenshots: shots, pageErrors: errors.length, externalRequests: external.length, fixtureCleaned: true }) });
  }
});
