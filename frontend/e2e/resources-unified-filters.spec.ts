import { expect, test, type Page, type Response } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { parseCsv } from "../../backend/src/lib/csv-parser.js";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  procedureNames, procedureInput, readExportResponse, downloadExport, captureExportPage,
  type ExportAccount
} from "./helpers/export-loop.js";

// Opt-in only: discovery cannot import a database client or fall back to daily services/accounts.
test.skip(process.env.SW03_E2E !== "1" || !exportEnvironmentEnabled, `设置 SW03_E2E=1；${exportEnvironmentReason}`);
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block", trace: "off", video: "off" });

type Item = {
  id: number; title: string; subject: string; resourceType: string; author: string | null;
  sourceName: string | null; publicationYear: number | null; sourceKind: "resource" | "catalog";
  detailPath: string; publishedAt: string;
};
type Fixture = Item & { status: "published" | "draft" };
type Search = { items: Item[]; total: number; page: number; pageSize: number;
  sources: { resources: number; catalogs: number }; truncated: boolean };
const identity = (item: { sourceKind: string; id: string | number }) => `${item.sourceKind}:${item.id}`;
const catalogOptions = [
  ["database", "数据库"], ["journal", "期刊"], ["repository", "知识仓储"], ["platform", "平台导航"]
] as const;
const resourceLabels = ["全部类型", "学术成果", "教材教参", "网课视频", "前沿动态", "学术著作"];

async function assertFilterLayout(page: Page) {
  const controls = page.getByRole("group", { name: "发表年份", exact: true }).locator("input, button");
  const bounds = await controls.evaluateAll((elements) => elements.map((element) => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height };
  }));
  expect(bounds).toHaveLength(3);
  const width = page.viewportSize()!.width;
  for (const [index, rect] of bounds.entries()) {
    expect(rect.height).toBeGreaterThanOrEqual(44);
    expect(rect.left).toBeGreaterThanOrEqual(0);
    expect(rect.right).toBeLessThanOrEqual(width);
    for (const other of bounds.slice(index + 1)) {
      expect(rect.right <= other.left || other.right <= rect.left || rect.bottom <= other.top || other.bottom <= rect.top).toBe(true);
    }
  }
  const sources = await page.locator(".resource-source").evaluateAll((elements) => elements.map((element) => {
    const bounds = element.getBoundingClientRect();
    const card = element.closest(".resource-card")!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    return { left: card.left, right: card.right, top: bounds.top, bottom: bounds.bottom,
      text: Array.from(range.getClientRects()).map((rect) => ({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom })) };
  }));
  expect(sources.length).toBeGreaterThan(0);
  for (const source of sources) for (const text of source.text) {
    expect(text.left).toBeGreaterThanOrEqual(source.left - 1);
    expect(text.right).toBeLessThanOrEqual(source.right + 1);
    expect(text.top).toBeGreaterThanOrEqual(source.top - 1);
    expect(text.bottom).toBeLessThanOrEqual(source.bottom + 1);
  }
}

for (const mode of [
  { name: "wide", viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false },
  { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  { name: "touch", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
]) test.describe(mode.name, () => {
  test.use({ viewport: mode.viewport, isMobile: mode.isMobile, hasTouch: mode.hasTouch });
  test("SW03真实两源年份筛选、来源、分页刷新与CSV对账", async ({ page, context }, testInfo) => {
    test.setTimeout(180_000);
    const blockedOrigins: string[] = [];
    // Network deny-list only; no local API request/response is mocked or fulfilled.
    await context.route((url) => ["http:", "https:"].includes(url.protocol)
      && ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async (route) => {
      blockedOrigins.push(new URL(route.request().url()).origin);
      await route.abort("blockedbyclient");
    });
    const database = await openExportDatabase();
    const { db, schema: { resources, subjectDatabases, browseRecords } } = database;
    const marker = `sw03-${randomUUID()}`;
    const resourceIds: number[] = [];
    const catalogIds: number[] = [];
    let accounts: ExportAccount[] = [];
    const fixtures: Fixture[] = [];
    const observations: Array<{ input: unknown; result: Search }> = [];
    const errors: string[] = [];
    const requests: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => requests.push(...procedureNames(request)));
    const expected = (fromYear?: number, toYear?: number, type = "全部类型", subject = "工学") => fixtures
      .filter((item) => item.status === "published" && item.subject === subject
        && (type === "全部类型" || item.resourceType === type)
        && (fromYear === undefined || item.publicationYear !== null && item.publicationYear >= fromYear)
        && (toYear === undefined || item.publicationYear !== null && item.publicationYear <= toYear))
      .sort((left, right) => right.publishedAt.localeCompare(left.publishedAt));
    const searchAfter = async (action: () => Promise<unknown>) => {
      const pending = page.waitForResponse((response) => procedureNames(response).includes("resources.unifiedSearch"));
      await action();
      const response = await pending;
      const result = await readExportResponse<Search>(response, "resources.unifiedSearch");
      observations.push({ input: procedureInput(response.request(), "resources.unifiedSearch"), result });
      return { response, result };
    };
    const assertSearch = async ({ response, result }: { response: Response; result: Search }, rows: Fixture[], pageNumber = 1) => {
      expect(result).toMatchObject({ total: rows.length, page: pageNumber, pageSize: 18, truncated: false,
        sources: { resources: rows.filter((row) => row.sourceKind === "resource").length,
          catalogs: rows.filter((row) => row.sourceKind === "catalog").length } });
      expect(result.items.map(identity)).toEqual(rows.slice((pageNumber - 1) * 18, pageNumber * 18).map(identity));
      expect(procedureInput(response.request(), "resources.unifiedSearch")).toMatchObject({ page: pageNumber, keyword: marker });
      await expect(page.locator(".resource-card")).toHaveCount(result.items.length);
      await expect(page.locator(".result-bar")).toContainText(`共找到 ${rows.length} 条`);
      for (const item of result.items) {
        const card = page.locator(".resource-card").filter({ has: page.getByRole("heading", { name: item.title, exact: true }) });
        await expect(card.locator(".resource-body > p").first()).toHaveText(item.author!);
        await expect(card.locator(".resource-source")).toHaveText(`来源：${item.sourceName || "未提供"}`);
        await expect(card.locator(".card-meta > span").first()).toHaveText(item.publicationYear === null ? "年份未提供" : String(item.publicationYear));
        await expect(card.getByRole("link", { name: "详情", exact: true })).toHaveAttribute("href", item.detailPath);
      }
    };
    try {
      accounts = await createExportAccounts(database, marker);
      const resourceYears = [...Array.from({ length: 20 }, (_, index) => 2020 + index % 3), 2019, 2023, null, 2021, 2021];
      for (const [index, publicationYear] of resourceYears.entries()) {
        const title = `${marker} paper ${index}`;
        const author = "SW03 独立作者";
        const sourceName = index === 0 ? null : index === 1 ? `SW03 ${"长来源机构".repeat(12)}` : "SW03 资源来源甲";
        const subject = index === 24 ? "理学" : "工学";
        const status = index === 23 ? "draft" : "published";
        const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index));
        const [row] = await db.insert(resources).values({ title, author, sourceName, subject, status,
          resourceType: "paper", publicationYear, createdAt, url: "https://example.invalid/sw03/resource" });
        const id = Number(row.insertId);
        resourceIds.push(id);
        fixtures.push({ id, title, author, sourceName, subject, status, resourceType: "paper", publicationYear,
          sourceKind: "resource", detailPath: `/resources/db-resource-${id}`, publishedAt: createdAt.toISOString() });
      }
      const catalogYears = [2021, 2021, 2021, 2021, 2019, 2023, null, 2021, 2021];
      for (const [index, publicationYear] of catalogYears.entries()) {
        const title = `${marker} catalog ${index}`;
        const author = "SW03 独立出版机构";
        const sourceName = "SW03 导航来源乙";
        const resourceType = catalogOptions[index % 4]![0];
        const subject = index === 8 ? "理学" : "工学";
        const status = index === 7 ? "draft" : "published";
        const updatedAt = new Date(Date.UTC(2026, 1, 1, 0, 0, index));
        const [row] = await db.insert(subjectDatabases).values({ name: title, publisher: author,
          metadataSourceName: sourceName, subject, status, databaseType: resourceType,
          latestIssuePublishedAt: publicationYear === null ? null : new Date(Date.UTC(publicationYear, 0, 1)),
          updatedAt, url: "https://example.invalid/sw03/catalog" });
        const id = Number(row.insertId);
        catalogIds.push(id);
        fixtures.push({ id, title, author, sourceName, subject, status, resourceType, publicationYear,
          sourceKind: "catalog", detailPath: `/journals/db-journal-${id}`, publishedAt: updatedAt.toISOString() });
      }
      await loginExportAccount(page, accounts.find((account) => account.role === "user")!);
      const baseParams = new URLSearchParams({ scope: "all", subject: "工学", keyword: marker, page: "2" });
      await assertSearch(await searchAfter(() => page.goto(`/resources?${baseParams}`)), expected(), 2);
      const typeGroup = page.getByRole("group", { name: "资源类型", exact: true });
      await expect(typeGroup.getByRole("button")).toHaveText([...resourceLabels, ...catalogOptions.map((option) => option[1])]);

      await page.getByLabel("开始年份", { exact: true }).fill("2025");
      await page.getByLabel("结束年份", { exact: true }).fill("2020");
      const beforeInvalid = requests.filter((name) => name === "resources.unifiedSearch").length;
      await page.locator(".resources-page").getByRole("button", { name: "搜索", exact: true }).click();
      await expect(page.getByRole("alert")).toHaveText("结束年份不能早于开始年份。");
      expect(new URL(page.url()).searchParams.get("page")).toBe("2");
      expect(requests.filter((name) => name === "resources.unifiedSearch")).toHaveLength(beforeInvalid);
      await page.getByLabel("开始年份", { exact: true }).fill("2020");
      await page.getByLabel("结束年份", { exact: true }).fill("2022");
      const bounded = expected(2020, 2022);
      await assertSearch(await searchAfter(() => page.locator(".resources-page").getByRole("button", { name: "搜索", exact: true }).click()), bounded);
      expect(new URL(page.url()).searchParams.has("page")).toBe(false);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await captureExportPage(page, testInfo, `sw03-bounded-${mode.name}`);
      await assertFilterLayout(page);
      await assertSearch(await searchAfter(() => page.getByRole("button", { name: "下一页", exact: true }).click()), bounded, 2);
      const reloaded = await searchAfter(() => page.reload());
      await assertSearch(reloaded, bounded, 2);
      await expect(page.getByLabel("开始年份", { exact: true })).toHaveValue("2020");
      await expect(page.getByLabel("结束年份", { exact: true })).toHaveValue("2022");
      const output = await downloadExport(page, "resources.export", "subject-unified-resources.csv", testInfo);
      const { page: requestPage, pageSize, ...queryFilters } = procedureInput(reloaded.response.request(), "resources.unifiedSearch")!;
      expect(requestPage).toBe(2);
      expect(pageSize).toBe(18);
      expect(output.input).toEqual({ scope: "all", ...queryFilters });
      expect(output.input).toMatchObject({ fromYear: 2020, toYear: 2022, subject: "工学", keyword: marker });
      const exported = parseCsv(output.csv);
      expect(exported.map((row) => `${row.sourceKind}:${row.id}`).sort()).toEqual(bounded.map(identity).sort());
      for (const item of bounded) expect(exported.find((row) => `${row.sourceKind}:${row.id}` === identity(item)))
        .toMatchObject({ "作者/来源": item.author, "来源机构": item.sourceName ?? "", "年份": String(item.publicationYear), "详情入口": item.detailPath });
      await captureExportPage(page, testInfo, `sw03-page-two-${mode.name}`);
      await assertFilterLayout(page);

      // History navigation must restore the submitted text, even after an unsent draft.
      await page.getByLabel("开始年份", { exact: true }).fill("1999");
      await page.goBack();
      await expect(page.getByLabel("开始年份", { exact: true })).toHaveValue("2020");
      await expect(page.locator(".resource-card")).toHaveCount(18);
      await expect(page.getByRole("navigation", { name: "分页导航" })).toContainText("第 1 / 2 页");

      for (const item of [bounded.find((row) => row.sourceKind === "resource")!, bounded.find((row) => row.sourceKind === "catalog")!]) {
        const boundedUrl = `/resources?${new URLSearchParams({ scope: "all", subject: "工学", keyword: marker, fromYear: "2020", toYear: "2022" })}`;
        await searchAfter(() => page.goto(boundedUrl));
        const procedure = item.sourceKind === "resource" ? "resources.byId" : "databases.byId";
        const pending = page.waitForResponse((response) => procedureNames(response).includes(procedure));
        const browse = page.waitForResponse((response) => procedureNames(response).includes("browse.record"));
        await page.locator(".resource-card").filter({ has: page.getByRole("heading", { name: item.title, exact: true }) })
          .getByRole("link", { name: "详情", exact: true }).click();
        const detail = await readExportResponse<Record<string, unknown>>(await pending, procedure);
        expect(detail).toMatchObject({ id: item.id, [item.sourceKind === "resource" ? "sourceName" : "metadataSourceName"]: item.sourceName });
        await readExportResponse(await browse, "browse.record");
        await expect(page).toHaveURL(item.detailPath);
        await expect(page.getByRole("heading", { name: item.title, exact: true })).toBeVisible();
        await expect(page.getByText(item.sourceName!, { exact: true })).toBeVisible();
      }

      baseParams.set("fromYear", "2020"); baseParams.set("toYear", "2022");
      await searchAfter(() => page.goto(`/resources?${baseParams}`));
      for (const [value, label] of catalogOptions) {
        await assertSearch(await searchAfter(() => typeGroup.getByRole("button", { name: label, exact: true }).click()), expected(2020, 2022, value));
        expect(new URL(page.url()).searchParams.has("page")).toBe(false);
        await expect(typeGroup.getByRole("button", { name: label, exact: true })).toHaveAttribute("aria-pressed", "true");
      }
      const normalResponse = page.waitForResponse((response) => procedureNames(response).includes("resources.list"));
      await page.getByRole("button", { name: "仅看学科资源", exact: true }).click();
      const normal = await normalResponse;
      await readExportResponse(normal, "resources.list");
      expect(procedureInput(normal.request(), "resources.list")).toEqual({ keyword: marker, subject: "工学", type: "全部类型", page: 1, pageSize: 18 });
      await expect(typeGroup.getByRole("button")).toHaveText(resourceLabels);
      await expect(page.getByRole("group", { name: "发表年份" })).toHaveCount(0);
      for (const key of ["scope", "fromYear", "toYear", "page"]) expect(new URL(page.url()).searchParams.has(key)).toBe(false);

      // A malformed shared URL must not silently broaden the query or allow export.
      baseParams.set("fromYear", "2e3");
      const beforeBadUrl = requests.filter((name) => name === "resources.unifiedSearch").length;
      await page.goto(`/resources?${baseParams}`);
      await expect(page.getByRole("alert")).toContainText("四位整数");
      await expect(page.getByRole("button", { name: "导出 CSV", exact: true })).toBeDisabled();
      expect(requests.filter((name) => name === "resources.unifiedSearch")).toHaveLength(beforeBadUrl);
      await assertSearch(await searchAfter(() => page.getByRole("button", { name: "清除年份", exact: true }).click()), expected());
      for (const [fromYear, toYear] of [["2021", ""], ["", "2021"], ["2021", "2021"]]) {
        await page.getByLabel("开始年份", { exact: true }).fill(fromYear!);
        await page.getByLabel("结束年份", { exact: true }).fill(toYear!);
        await assertSearch(await searchAfter(() => page.locator(".resources-page").getByRole("button", { name: "搜索", exact: true }).click()),
          expected(fromYear ? Number(fromYear) : undefined, toYear ? Number(toYear) : undefined));
      }
      await assertSearch(await searchAfter(() => page.getByRole("group", { name: "学科领域", exact: true })
        .getByRole("button", { name: "理学", exact: true }).click()), expected(2021, 2021, "全部类型", "理学"));
      await captureExportPage(page, testInfo, `sw03-final-${mode.name}`);
      await testInfo.attach("sw03-api-evidence", { contentType: "application/json", body: JSON.stringify({
        fixtureOnly: true, marker, viewport: mode.viewport, observations, exportedRows: exported.length
      }, null, 2) });
      expect(blockedOrigins).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      try {
        await page.close();
        if (resourceIds.length) await db.delete(resources).where(inArray(resources.id, resourceIds));
        if (catalogIds.length) await db.delete(subjectDatabases).where(inArray(subjectDatabases.id, catalogIds));
        if (accounts.length) await db.delete(browseRecords).where(inArray(browseRecords.userId, accounts.map((account) => account.id)));
        await removeExportAccounts(database, accounts);
        if (resourceIds.length) expect(await db.select({ id: resources.id }).from(resources).where(inArray(resources.id, resourceIds))).toEqual([]);
        if (catalogIds.length) expect(await db.select({ id: subjectDatabases.id }).from(subjectDatabases).where(inArray(subjectDatabases.id, catalogIds))).toEqual([]);
        await testInfo.attach("sw03-cleanup", { contentType: "application/json", body: JSON.stringify({ marker, remainingFixtureRows: 0 }) });
      } finally { await database.pool.end(); }
    }
  });
});
