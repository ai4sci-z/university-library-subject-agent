import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, eq, inArray } from "drizzle-orm";
import { parseCsv } from "../../backend/src/lib/csv-parser.js";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason, exportViewports,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, procedureInput, readExportResponse,
  downloadExport, captureExportPage, type ExportAccount
} from "./helpers/export-loop.js";

test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block", trace: "off", video: "off" });

type Item = { id: number; title: string; subject: string; resourceType: string; author: string | null;
  sourceName: string | null; url: string | null; publicationYear: number | null; sourceKind?: string; detailPath?: string };
type List = { items: Item[]; total: number; page: number; pageSize: number; truncated?: boolean;
  sources?: { resources: number; catalogs: number } };
type JsonExportItem = {
  sourceKind: "resource" | "catalog";
  source: "resources" | "subject_databases";
  id: number;
  title: string;
  subject: string | null;
  resourceType: string;
  author: string | null;
  sourceName: string | null;
  url: string | null;
  publicationYear: number | null;
  citations: number | null;
  detailPath: string;
  publishedAt: string;
  exportedAt: string;
};
type JsonExport = { schemaVersion: "resource-search-export-v1"; scope: "resources" | "all";
  exportedAt: string; rowCount: number; items: JsonExportItem[] };

const scenarios = [
  { name: "资源列表", scope: "resources", type: "paper", procedure: "resources.list" },
  { name: "统一检索资源与catalog", scope: "all", type: "全部类型", procedure: "resources.unifiedSearch" },
  { name: "catalog-only", scope: "all", type: "database", procedure: "resources.unifiedSearch" }
];

const catalogTypes = ["database", "journal", "repository", "platform"] as const;
const typeLabels: Record<string, string> = {
  paper: "学术成果", textbook: "教材教参", reference: "学术著作", video: "网课视频",
  news: "前沿动态", frontier: "前沿动态", database: "数据库", journal: "期刊",
  repository: "知识仓储", platform: "平台导航"
};

for (const viewport of exportViewports) test.describe(`资源双格式导出 ${viewport.width}px`, () => {
  test.use({ viewport, hasTouch: viewport.width === 390, isMobile: viewport.width === 390 });
  for (const scenario of scenarios) test(`${scenario.name}真实API全量CSV与JSON对账 ${viewport.width}px`, async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewport);
    const database = await openExportDatabase();
    const { db, schema: { resources, subjectDatabases } } = database;
    const marker = `e2e-export-${randomUUID()}`;
    let accounts: ExportAccount[] = [];
    const resourceIds: number[] = [];
    const catalogIds: number[] = [];
    const errors: string[] = [];
    const procedures: string[] = [];
    let externalRequests = 0;
    page.on("pageerror", (error) => errors.push(error.message));
    await page.context().route(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async route => {
      externalRequests += 1;
      await route.abort("blockedbyclient");
    });
    await page.context().routeWebSocket(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin.replace(/^ws/, "http")), socket => {
      externalRequests += 1;
      socket.close();
    });
    try {
      accounts = await createExportAccounts(database, marker);
      // Distinct timestamps keep page boundaries stable even when records are inserted together.
      for (let index = 0; index < 25; index++) {
        const [resource] = await db.insert(resources).values({
          title: `${marker} paper ${index}, "quoted"`, author: "Author, A\nAuthor B", sourceName: "Fixture source",
          subject: index === 23 ? "理学" : "工学",
          resourceType: index === 22 ? "news" : scenario.type === "全部类型" && index === 21 ? "reference" : "paper",
          status: index === 24 ? "draft" : "published",
          description: "Export fixture", url: `https://example.invalid/resource/${index}`,
          publicationYear: 2024, citations: index, createdAt: new Date(Date.UTC(2024, 0, 1, 0, 0, index))
        });
        resourceIds.push(Number(resource.insertId));
        const [catalog] = await db.insert(subjectDatabases).values({
          name: `${marker} catalog ${index}, "quoted"`, subject: index === 23 ? "理学" : "工学",
          databaseType: scenario.type === "全部类型" && index < catalogTypes.length ? catalogTypes[index]! : index === 22 ? "journal" : "database",
          status: index === 24 ? "draft" : "published", publisher: "Publisher, A",
          metadataSourceName: "Catalog source", url: `https://example.invalid/catalog/${index}`,
          latestIssuePublishedAt: new Date("2025-01-01T00:00:00Z"), updatedAt: new Date(Date.UTC(2025, 0, 1, 0, 0, index))
        });
        catalogIds.push(Number(catalog.insertId));
      }
      const expectedResources = scenario.type === "database" ? [] : await db.select().from(resources)
        .where(and(inArray(resources.id, resourceIds), eq(resources.subject, "工学"), eq(resources.status, "published"),
          scenario.type === "paper" ? eq(resources.resourceType, "paper") : undefined));
      const expectedCatalogs = scenario.scope === "resources" ? [] : await db.select().from(subjectDatabases)
        .where(and(inArray(subjectDatabases.id, catalogIds), eq(subjectDatabases.subject, "工学"), eq(subjectDatabases.status, "published"),
          scenario.type === "database" ? eq(subjectDatabases.databaseType, "database") : undefined));
      const expected = [
        ...expectedResources.map((row) => ({ sourceKind: "resource", source: "resources", id: String(row.id),
          "资源编号": String(row.id), "标题": row.title, "学科": row.subject, "资源类型": row.resourceType,
          "作者/来源": row.author, "来源机构": row.sourceName, "官方入口": row.url, "年份": String(row.publicationYear),
          "引用数": String(row.citations), "详情入口": `/resources/db-resource-${row.id}`, "入库时间": row.createdAt.toISOString() })),
        ...expectedCatalogs.map((row) => ({ sourceKind: "catalog", source: "subject_databases", id: String(row.id),
          "资源编号": String(row.id), "标题": row.name, "学科": row.subject, "资源类型": row.databaseType,
          "作者/来源": row.publisher, "来源机构": row.metadataSourceName, "官方入口": row.url, "年份": String(row.latestIssuePublishedAt!.getUTCFullYear()),
          "引用数": "", "详情入口": `/journals/db-journal-${row.id}`, "入库时间": row.updatedAt.toISOString() }))
      ];
      await loginExportAccount(page, accounts[0]!);
      page.on("request", (request) => procedures.push(...procedureNames(request)));
      const pending = page.waitForResponse((response) => procedureNames(response).includes(scenario.procedure));
      await page.goto(`/resources?${new URLSearchParams({ scope: scenario.scope, subject: "工学", type: scenario.type, keyword: marker, page: "2" })}`);
      const response = await pending;
      const current = await readExportResponse<List>(response, scenario.procedure);
      expect(current).toMatchObject({ page: 2, total: expected.length });
      expect(current.total).toBeGreaterThan(current.pageSize);
      expect(current.items.length).toBeGreaterThan(0);
      await expect(page.locator(".result-bar")).toContainText(`共找到 ${current.total} 条`);
      await expect(page.locator(".resource-card")).toHaveCount(current.items.length);
      await expect(page.getByRole("group", { name: "资源类型", exact: true }).getByRole("button"))
        .toHaveText(["全部类型", "学术成果", "教材教参", "网课视频", "前沿动态", "学术著作",
          ...(scenario.scope === "all" ? ["数据库", "期刊", "知识仓储", "平台导航"] : [])]);
      for (const item of current.items) {
        const card = page.locator(".resource-card", { hasText: item.title });
        await expect(card.getByRole("link", { name: "详情", exact: true }))
          .toHaveAttribute("href", item.detailPath ?? `/resources/db-resource-${item.id}`);
        const expectedLabel = typeLabels[item.resourceType];
        expect(expectedLabel, `Known display label for ${item.sourceKind ?? "resource"}:${item.resourceType}`).toBeTruthy();
        await expect(card.locator(".cover > i")).toHaveText(expectedLabel!);
        await expect(card.locator(".resource-body > div > .chip").nth(1)).toHaveText(expectedLabel!);
      }
      if (scenario.type === "全部类型") {
        expect(current.items.filter((item) => item.sourceKind === "catalog").map((item) => item.resourceType))
          .toEqual(expect.arrayContaining([...catalogTypes]));
        expect(current.items.some((item) => item.sourceKind === "resource" && item.resourceType === "reference")).toBe(true);
      }
      if (scenario.scope === "all") {
        expect(current.truncated).toBe(false);
        expect(current.sources).toEqual({ resources: expectedResources.length, catalogs: expectedCatalogs.length });
        expect(procedures).not.toContain("resources.list");
      }
      const filters = procedureInput(response.request(), scenario.procedure)!;
      const allItems: Item[] = [];
      for (let number = 1; number <= Math.ceil(current.total / current.pageSize); number++) {
        const result = exportSuccess(await browserExportQuery<List>(page, scenario.procedure, { ...filters, page: number }));
        expect(result).toMatchObject({ total: current.total, page: number, pageSize: current.pageSize });
        allItems.push(...result.items);
      }
      const identity = (row: { sourceKind?: string; id?: string | number }) => `${row.sourceKind ?? "resource"}:${row.id}`;
      expect(new Set(allItems.map(identity)).size).toBe(expected.length);
      expect(allItems.map(identity).sort()).toEqual(expected.map(identity).sort());
      await expect(page.getByRole("combobox", { name: "导出格式", exact: true })).toHaveValue("csv");
      const output = await downloadExport(page, "resources.export",
        scenario.scope === "all" ? "subject-unified-resources.csv" : "subject-resources.csv", testInfo);
      expect(output.input).toMatchObject({ scope: scenario.scope, keyword: marker, subject: "工学", type: scenario.type, format: "csv" });
      expect(output.input).not.toHaveProperty("page");
      expect(output.input).not.toHaveProperty("pageSize");
      const rows = parseCsv(output.csv);
      expect(rows).toHaveLength(expected.length);
      expect(new Set(rows.map(identity)).size).toBe(expected.length);
      for (const record of expected) expect(rows.find((row) => identity(row) === identity(record))).toEqual({
        ...record, "导出时间": expect.any(String)
      });
      expect(new Set(rows.map((row) => row["导出时间"])).size).toBe(1);
      expect(Number.isFinite(Date.parse(rows[0]!["导出时间"]!))).toBe(true);
      expect(Object.keys(rows[0]!)).toEqual(scenario.scope === "resources" ? [
        "资源编号", "标题", "学科", "资源类型", "作者/来源", "来源机构", "官方入口", "年份", "引用数", "入库时间",
        "sourceKind", "source", "id", "详情入口", "导出时间"
      ] : [
        "sourceKind", "source", "id", "资源编号", "标题", "学科", "资源类型", "作者/来源", "来源机构", "官方入口", "年份", "引用数", "详情入口", "入库时间", "导出时间"
      ]);
      await page.getByRole("combobox", { name: "导出格式", exact: true }).selectOption("json");
      const exportButton = page.getByRole("button", { name: /^导出 (?:JSON|CSV)$/ });
      await expect(exportButton).toHaveAccessibleName("导出 JSON");
      const pendingJsonResponse = page.waitForResponse(value => procedureNames(value).includes("resources.export"));
      const pendingJsonDownload = page.waitForEvent("download");
      if (viewport.width === 390) await exportButton.tap();
      else await exportButton.click();
      const jsonResponse = await pendingJsonResponse;
      const jsonString = await readExportResponse<string>(jsonResponse, "resources.export");
      expect(typeof jsonString).toBe("string");
      const jsonInput = procedureInput(jsonResponse.request(), "resources.export");
      expect(jsonInput).toEqual({ ...output.input, format: "json" });
      const jsonDownload = await pendingJsonDownload;
      const jsonFilename = scenario.scope === "all" ? "subject-unified-resources.json" : "subject-resources.json";
      expect(jsonDownload.suggestedFilename()).toBe(jsonFilename);
      const jsonPath = testInfo.outputPath(jsonFilename);
      await jsonDownload.saveAs(jsonPath);
      expect(await readFile(jsonPath, "utf8")).toBe(jsonString);
      await testInfo.attach(jsonFilename, { path: jsonPath, contentType: "application/json" });
      const json: JsonExport = JSON.parse(jsonString);
      expect(Object.keys(json).sort()).toEqual(["schemaVersion", "scope", "exportedAt", "rowCount", "items"].sort());
      expect(json).toMatchObject({ schemaVersion: "resource-search-export-v1", scope: scenario.scope, rowCount: expected.length });
      expect(Number.isFinite(Date.parse(json.exportedAt))).toBe(true);
      expect(json.items).toHaveLength(rows.length);
      expect(json.items.map(identity)).toEqual(rows.map(identity));
      for (const [index, item] of json.items.entries()) {
        const csv = rows[index]!;
        expect(Object.keys(item)).toEqual(["sourceKind", "source", "id", "title", "subject", "resourceType",
          "author", "sourceName", "url", "publicationYear", "citations", "detailPath", "publishedAt", "exportedAt"]);
        expect(Number.isInteger(item.id)).toBe(true);
        expect(item.exportedAt).toBe(json.exportedAt);
        expect({
          sourceKind: item.sourceKind, source: item.source, id: String(item.id), "资源编号": String(item.id),
          "标题": item.title, "学科": item.subject, "资源类型": item.resourceType,
          "作者/来源": item.author ?? "", "来源机构": item.sourceName ?? "", "官方入口": item.url ?? "",
          "年份": item.publicationYear === null ? "" : String(item.publicationYear),
          "引用数": item.citations === null ? "" : String(item.citations), "详情入口": item.detailPath,
          "入库时间": item.publishedAt, "导出时间": csv["导出时间"]
        }).toEqual(csv);
      }
      await page.getByRole("combobox", { name: "导出格式", exact: true }).selectOption("csv");
      await expect(exportButton).toHaveAccessibleName("导出 CSV");
      await expect(page.getByRole("alert")).toHaveCount(0);
      await captureExportPage(page, testInfo, `resource-export-${viewport.width}`);
      await testInfo.attach("reconciliation", { contentType: "application/json", body: JSON.stringify({
        viewport, hasTouch: viewport.width === 390, scenario, filters, current, allItems, expected,
        exportedRows: rows.length, jsonExportedRows: json.rowCount, jsonSchemaVersion: json.schemaVersion,
        jsonSameRowOrderAndValuesAsCsv: true, jsonInput, productHttpMockCount: 0, externalRequests
      }, null, 2) });
      expect(externalRequests).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      try {
        await page.close();
        if (resourceIds.length) await db.delete(resources).where(inArray(resources.id, resourceIds));
        if (catalogIds.length) await db.delete(subjectDatabases).where(inArray(subjectDatabases.id, catalogIds));
        await removeExportAccounts(database, accounts);
        if (resourceIds.length) expect(await db.select({ id: resources.id }).from(resources).where(inArray(resources.id, resourceIds))).toEqual([]);
        if (catalogIds.length) expect(await db.select({ id: subjectDatabases.id }).from(subjectDatabases).where(inArray(subjectDatabases.id, catalogIds))).toEqual([]);
      } finally { await database.pool.end(); }
    }
  });
});
