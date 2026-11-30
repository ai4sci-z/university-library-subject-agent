import { expect, test, type Page, type Response, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { inArray, like } from "drizzle-orm";
import { parseCsv } from "../../backend/src/lib/csv-parser.js";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  procedureNames, procedureInput, readExportResponse, downloadExport, captureExportPage,
  type ExportAccount
} from "./helpers/export-loop.js";

// Discovery cannot connect to a database, seed daily services, or reuse a daily login.
test.skip(process.env.SW03_SORT_E2E !== "1" || !exportEnvironmentEnabled, `设置 SW03_SORT_E2E=1；${exportEnvironmentReason}`);
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
  trace: "off", video: "off", screenshot: "off" });

type Sort = "recent" | "year_desc" | "year_asc";
type Item = { id: number; sourceKind: "resource" | "catalog"; title: string; publicationYear: number | null };
type Fixture = Item & { date: number; status: "published" | "draft" };
type Search = { items: Item[]; total: number; page: number; pageSize: number; truncated: boolean;
  sources: { resources: number; catalogs: number } };
const identity = (item: { sourceKind: unknown; id: unknown }) => `${item.sourceKind}:${item.id}`;

async function assertSortGeometry(page: Page, testInfo: TestInfo, name: string) {
  const select = page.getByRole("combobox", { name: "排序方式", exact: true });
  await select.scrollIntoViewIfNeeded();
  await expect(select).toBeVisible();
  await expect(select).toBeEnabled();
  await select.focus();
  await expect(select).toBeFocused();
  const geometry = await select.evaluate((element) => {
    const control = element as HTMLSelectElement;
    const rect = control.getBoundingClientRect();
    const style = getComputedStyle(control);
    const context = document.createElement("canvas").getContext("2d")!;
    context.font = style.font;
    const peerRects = Array.from(control.closest(".result-bar")!.querySelectorAll("button, select")).map((peer) => {
      const bounds = peer.getBoundingClientRect();
      return { tag: peer.tagName, left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom };
    });
    return { viewportWidth: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth,
      rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
      hitTarget: document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === control,
      optionTextWidths: Array.from(control.options).map((option) => context.measureText(option.textContent ?? "").width),
      padding: parseFloat(style.paddingLeft) + parseFloat(style.paddingRight), peerRects };
  });
  expect(geometry.rect.height).toBeGreaterThanOrEqual(44);
  expect(geometry.rect.left).toBeGreaterThanOrEqual(0);
  expect(geometry.rect.right).toBeLessThanOrEqual(geometry.viewportWidth);
  expect(geometry.hitTarget, "The select center must receive pointer/touch input").toBe(true);
  expect(geometry.overflow).toBeLessThanOrEqual(1);
  expect(Math.max(...geometry.optionTextWidths) + geometry.padding).toBeLessThanOrEqual(geometry.rect.width);
  for (const [index, rect] of geometry.peerRects.entries()) {
    for (const other of geometry.peerRects.slice(index + 1)) {
      expect(rect.right <= other.left + 1 || other.right <= rect.left + 1 || rect.bottom <= other.top + 1 || other.bottom <= rect.top + 1,
        "Sort, scope and export controls must not overlap").toBe(true);
    }
  }
  await testInfo.attach(`${name}-select-geometry`, { contentType: "application/json", body: JSON.stringify(geometry, null, 2) });
}

for (const mode of [
  { name: "desktop", viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false },
  { name: "narrow-window", viewport: { width: 640, height: 900 }, isMobile: false, hasTouch: false },
  { name: "touch", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
]) test.describe(mode.name, () => {
  test.use({ viewport: mode.viewport, isMobile: mode.isMobile, hasTouch: mode.hasTouch });
  test("SW03 real API sort -> page -> CSV -> refresh -> ordinary resources", async ({ page, context }, testInfo) => {
    test.setTimeout(180_000);
    const deniedOrigins: string[] = [];
    // External requests are blocked; no test API response or SQL query is replaced.
    await context.route((url) => ["http:", "https:"].includes(url.protocol)
      && ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async (route) => {
      deniedOrigins.push(new URL(route.request().url()).origin);
      await route.abort("blockedbyclient");
    });
    const database = await openExportDatabase();
    const { db, schema } = database;
    const marker = `sort-${randomUUID()}`;
    const resourceIds: number[] = [];
    const catalogIds: number[] = [];
    let accounts: ExportAccount[] = [];
    const fixtures: Fixture[] = [];
    const observations: Array<{ input: unknown; result: Search }> = [];
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const expected = (sort: Sort, fromYear?: number, toYear?: number) => fixtures.filter((row) => row.status === "published"
      && (fromYear === undefined || row.publicationYear !== null && row.publicationYear >= fromYear)
      && (toYear === undefined || row.publicationYear !== null && row.publicationYear <= toYear)).sort((left, right) => {
      if (sort !== "recent") {
        if (left.publicationYear === null && right.publicationYear !== null) return 1;
        if (right.publicationYear === null && left.publicationYear !== null) return -1;
        const yearDifference = (left.publicationYear ?? 0) - (right.publicationYear ?? 0);
        if (yearDifference) return sort === "year_asc" ? yearDifference : -yearDifference;
      }
      if (left.date !== right.date) return right.date - left.date;
      if (left.sourceKind !== right.sourceKind) return left.sourceKind === "resource" ? -1 : 1;
      return right.id - left.id;
    });
    const searchAfter = async (action: () => Promise<unknown>) => {
      const pending = page.waitForResponse((response) => procedureNames(response).includes("resources.unifiedSearch"));
      await action();
      const response = await pending;
      const result = await readExportResponse<Search>(response, "resources.unifiedSearch");
      observations.push({ input: procedureInput(response.request(), "resources.unifiedSearch"), result });
      return { response, result };
    };
    const assertSearch = async ({ response, result }: { response: Response; result: Search }, rows: Fixture[], sort: Sort, pageNumber = 1) => {
      expect(result).toMatchObject({ total: rows.length, page: pageNumber, pageSize: 18, truncated: false,
        sources: { resources: rows.filter((row) => row.sourceKind === "resource").length, catalogs: rows.filter((row) => row.sourceKind === "catalog").length } });
      const pageRows = rows.slice((pageNumber - 1) * 18, pageNumber * 18);
      expect(result.items.map(identity)).toEqual(pageRows.map(identity));
      const input = procedureInput(response.request(), "resources.unifiedSearch")!;
      expect(input).toMatchObject({ keyword: marker, page: pageNumber, subject: "工学" });
      expect(input.sort ?? "recent").toBe(sort);
      await expect(page.locator(".resource-card h3")).toHaveText(pageRows.map((row) => row.title));
      await expect(page.locator(".result-bar")).toContainText(`共找到 ${rows.length} 条`);
      await expect(page.getByRole("combobox", { name: "排序方式", exact: true })).toHaveValue(sort);
    };
    try {
      accounts = await createExportAccounts(database, marker);
      const years = [null, 2020, 2024, 2024, 2024, 2022, null, 2022, 2025, 2025, 2021, 2021];
      const dates = [2030, 2028, 2025, 2027, 2027, 2026, 2026, 2026, 2023, 2024, 2022, 2022];
      for (const sourceKind of ["resource", "catalog"] as const) {
        for (let index = 0; index < years.length + 1; index++) {
          const status = index === years.length ? "draft" : "published";
          const title = `${marker}-${sourceKind}-${index}`;
          const publicationYear = sourceKind === "catalog" && index === 1 ? 2019 : years[index] ?? null;
          const date = Date.UTC(sourceKind === "catalog" && index < 2 ? dates[index]! + 1 : dates[index] ?? 2032, 0, 1);
          let id: number;
          if (sourceKind === "resource") {
            const [row] = await db.insert(schema.resources).values({ title, subject: "工学", resourceType: "paper", status,
              publicationYear, createdAt: new Date(date), author: "SW03 verification author", sourceName: "SW03 verification source" });
            id = Number(row.insertId); resourceIds.push(id);
          } else {
            const [row] = await db.insert(schema.subjectDatabases).values({ name: title, subject: "工学", databaseType: "journal", status,
              latestIssuePublishedAt: publicationYear === null ? null : new Date(Date.UTC(publicationYear, 5, 1)),
              updatedAt: new Date(date), publisher: "SW03 verification publisher", metadataSourceName: "SW03 verification catalog" });
            id = Number(row.insertId); catalogIds.push(id);
          }
          fixtures.push({ id, sourceKind, title, publicationYear, date, status });
        }
      }
      await loginExportAccount(page, accounts.find((account) => account.role === "user")!);
      const params = new URLSearchParams({ scope: "all", subject: "工学", keyword: marker, page: "2" });
      const initial = await searchAfter(() => page.goto(`/resources?${params}`));
      await assertSearch(initial, expected("recent"), "recent", 2);
      expect(procedureInput(initial.response.request(), "resources.unifiedSearch")).not.toHaveProperty("sort");
      const select = page.getByRole("combobox", { name: "排序方式", exact: true });
      await expect(select.locator("option")).toHaveCount(3);
      expect(await select.locator("option").evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value)))
        .toEqual(["recent", "year_desc", "year_asc"]);
      await assertSortGeometry(page, testInfo, `${mode.name}-initial`);

      for (const sort of ["year_desc", "year_asc"] as const) {
        const rows = expected(sort);
        await assertSearch(await searchAfter(() => select.selectOption(sort)), rows, sort);
        expect(new URL(page.url()).searchParams.get("sort")).toBe(sort);
        expect(new URL(page.url()).searchParams.has("page")).toBe(false);
        await assertSortGeometry(page, testInfo, `${mode.name}-${sort}`);
        const pageOneIds = rows.slice(0, 18).map(identity);
        const second = await searchAfter(() => page.getByRole("button", { name: "下一页", exact: true }).click());
        await assertSearch(second, rows, sort, 2);
        const all = [...pageOneIds, ...second.result.items.map(identity)];
        expect(new Set(all).size).toBe(rows.length);
        expect(all).toEqual(rows.map(identity));
        const output = await downloadExport(page, "resources.export", "subject-unified-resources.csv", testInfo, `${sort}.csv`);
        expect(output.input).toMatchObject({ scope: "all", keyword: marker, subject: "工学", sort });
        expect(output.input).not.toHaveProperty("page");
        expect(parseCsv(output.csv).map(identity)).toEqual(rows.map(identity));
        expect(parseCsv(output.csv).slice(-4).map((row) => row["年份"])).toEqual(["", "", "", ""]);
        await assertSearch(await searchAfter(() => page.reload()), rows, sort, 2);
        expect(new URL(page.url()).searchParams.get("page")).toBe("2");
        await captureExportPage(page, testInfo, `sort-${mode.name}-${sort}`);
      }

      // Applying a new year range resets the page but retains the chosen ordering.
      await page.getByLabel("开始年份", { exact: true }).fill("2021");
      await page.getByLabel("结束年份", { exact: true }).fill("2024");
      const bounded = expected("year_asc", 2021, 2024);
      await assertSearch(await searchAfter(() => page.locator(".resources-page").getByRole("button", { name: "搜索", exact: true }).click()), bounded, "year_asc");
      const boundedExport = await downloadExport(page, "resources.export", "subject-unified-resources.csv", testInfo, "bounded.csv");
      expect(boundedExport.input).toMatchObject({ fromYear: 2021, toYear: 2024, sort: "year_asc" });
      expect(parseCsv(boundedExport.csv).map(identity)).toEqual(bounded.map(identity));

      // Default returns to the legacy URL/API shape, including no explicit sort parameter.
      await assertSearch(await searchAfter(() => select.selectOption("recent")), expected("recent", 2021, 2024), "recent");
      expect(new URL(page.url()).searchParams.has("sort")).toBe(false);
      const recentExport = await downloadExport(page, "resources.export", "subject-unified-resources.csv", testInfo, "recent.csv");
      expect(recentExport.input).not.toHaveProperty("sort");
      expect(parseCsv(recentExport.csv).map(identity)).toEqual(expected("recent", 2021, 2024).map(identity));
      await assertSearch(await searchAfter(() => select.selectOption("year_desc")), expected("year_desc", 2021, 2024), "year_desc");
      const pendingNormal = page.waitForResponse((response) => procedureNames(response).includes("resources.list"));
      await page.getByRole("button", { name: "仅看学科资源", exact: true }).click();
      const normalResponse = await pendingNormal;
      const normal = await readExportResponse<{ items: Array<{ id: number; createdAt: string }>; total: number }>(normalResponse, "resources.list");
      expect(procedureInput(normalResponse.request(), "resources.list")).toEqual({ keyword: marker, subject: "工学", type: "全部类型", page: 1, pageSize: 18 });
      expect(normal.total).toBe(12);
      expect(normal.items.map((row) => row.id).sort((a, b) => a - b))
        .toEqual(fixtures.filter((row) => row.sourceKind === "resource" && row.status === "published").map((row) => row.id).sort((a, b) => a - b));
      for (let index = 1; index < normal.items.length; index++) expect(Date.parse(normal.items[index - 1]!.createdAt)).toBeGreaterThanOrEqual(Date.parse(normal.items[index]!.createdAt));
      await expect(select).toHaveCount(0);
      await expect(page.getByRole("group", { name: "发表年份", exact: true })).toHaveCount(0);
      for (const key of ["sort", "scope", "fromYear", "toYear", "page"]) expect(new URL(page.url()).searchParams.has(key)).toBe(false);
      const ordinaryExport = await downloadExport(page, "resources.export", "subject-resources.csv", testInfo, "ordinary.csv");
      expect(ordinaryExport.input).toEqual({ scope: "resources", keyword: marker, subject: "工学", type: "全部类型" });
      expect(parseCsv(ordinaryExport.csv).map((row) => Number(row.id))).toEqual(normal.items.map((row) => row.id));
      await captureExportPage(page, testInfo, `sort-${mode.name}-ordinary`);
      await testInfo.attach("sort-api-evidence", { contentType: "application/json", body: JSON.stringify({ fixtureOnly: true,
        marker, viewport: mode.viewport, isMobile: mode.isMobile, hasTouch: mode.hasTouch, observations }, null, 2) });
      expect(errors).toEqual([]);
      expect(deniedOrigins).toEqual([]);
    } finally {
      try {
        await page.close();
        if (resourceIds.length) await db.delete(schema.resources).where(inArray(schema.resources.id, resourceIds));
        if (catalogIds.length) await db.delete(schema.subjectDatabases).where(inArray(schema.subjectDatabases.id, catalogIds));
        // Search/export APIs redact keywords in audit payloads; actor identity scopes cleanup.
        await removeExportAccounts(database, accounts);
        // No anonymous fixture search is performed, but cleanup remains scoped if login failed.
        if (resourceIds.length) expect(await db.select({ id: schema.resources.id }).from(schema.resources).where(inArray(schema.resources.id, resourceIds))).toEqual([]);
        if (catalogIds.length) expect(await db.select({ id: schema.subjectDatabases.id }).from(schema.subjectDatabases).where(inArray(schema.subjectDatabases.id, catalogIds))).toEqual([]);
        expect(await db.select({ id: schema.localUsers.id }).from(schema.localUsers).where(like(schema.localUsers.username, `${marker}%`))).toEqual([]);
        await testInfo.attach("sort-cleanup", { contentType: "application/json", body: JSON.stringify({ fixtureOnly: true,
          resourcesRemaining: 0, catalogsRemaining: 0, accountsRemaining: 0, privateStateWritten: false }) });
      } finally { await database.pool.end(); }
    }
  });
});
