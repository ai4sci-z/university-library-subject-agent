import { expect, test, type Page, type Request } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { parseCsv } from "../../backend/src/lib/csv-parser.js";
import {
  EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason, exportViewports,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, procedureInput, readExportResponse,
  downloadExport, captureExportPage, type ExportAccount
} from "./helpers/export-loop.js";

test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
// The UI must use Beijing natural days even when the browser uses a different timezone.
test.use({ baseURL: EXPORT_BASE_URL, timezoneId: "America/Los_Angeles",
  storageState: { cookies: [], origins: [] }, serviceWorkers: "block", trace: "off", video: "off" });

type AuditItem = { id: number; actorId: number; actorRole: string; action: string; targetType: string;
  targetId: string | null; outcome: string; requestId: string | null; reason: string | null; createdAt: string };
type AuditList = { items: AuditItem[]; total: number; page: number; pageSize: number };
const roleLabels: Record<string, string> = { user: "用户", admin: "管理员", expert: "专家", system: "系统", anonymous: "匿名" };

function auditCsv(row: AuditItem) {
  return { "时间": row.createdAt, "操作者": String(row.actorId), "角色": row.actorRole,
    "操作": row.action, "目标类型": row.targetType, "目标标识": row.targetId ?? "",
    "结果": row.outcome, "请求标识": row.requestId ?? "", "原因": row.reason ?? "" };
}

function expectAuditCsv(csv: string, expected: AuditItem[]) {
  const rows = parseCsv(csv);
  expect(rows).toHaveLength(expected.length);
  expect(rows.length).toBeGreaterThan(0);
  expect(Object.keys(rows[0]!)).toEqual([
    "时间", "操作者", "角色", "操作", "目标类型", "目标标识", "结果", "请求标识", "原因", "导出时间"
  ]);
  const exportedAt = rows[0]!["导出时间"]!;
  expect(Number.isFinite(Date.parse(exportedAt))).toBe(true);
  expect(exportedAt).toBe(new Date(exportedAt).toISOString());
  expect(new Set(rows.map((row) => row["导出时间"])).size).toBe(1);
  expect(rows).toEqual(expected.map((row) => ({ ...auditCsv(row), "导出时间": exportedAt })));
  return rows;
}

async function expectAuditRows(page: Page, rows: AuditItem[]) {
  const visible = page.locator(".admin-audit-results tbody tr");
  await expect(visible).toHaveCount(rows.length);
  for (const [index, row] of rows.entries()) {
    const cells = visible.nth(index).getByRole("cell");
    await expect(cells.nth(0)).toHaveText(new Date(row.createdAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }));
    await expect(cells.nth(1)).toHaveText(`#${row.actorId} · ${roleLabels[row.actorRole] ?? row.actorRole}`);
    await expect(cells.nth(2)).toHaveText(row.action);
    await expect(cells.nth(3)).toHaveText(`${row.targetType}${row.targetId ? ` · ${row.targetId}` : ""}`);
    await expect(cells.nth(4)).toHaveText(row.outcome === "success" ? "成功" : "失败");
    if (row.requestId) await expect(cells.nth(5).locator("code")).toHaveAttribute("title", row.requestId);
  }
}

async function updateAuditFilters(page: Page, filters: Record<string, unknown>, update: () => Promise<unknown>) {
  const pending = page.waitForResponse((response) => {
    const input = procedureInput(response.request(), "audit.list");
    return input?.page === 1 && Object.entries(filters).every(([key, value]) => input[key] === value);
  });
  await update();
  const result = await readExportResponse<AuditList>(await pending, "audit.list");
  expect(result.page).toBe(1);
  await expectAuditRows(page, result.items);
  return result;
}

for (const viewport of exportViewports) {
  test(`真实admin导出落库、审计筛选分页与CSV全量闭环 ${viewport.width}px`, async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewport);
    const database = await openExportDatabase();
    const { db, schema: { resources, subjectDatabases, auditLogs } } = database;
    const marker = `e2e-audit-${randomUUID()}`;
    let accounts: ExportAccount[] = [];
    let resourceId: number | undefined;
    let catalogId: number | undefined;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      accounts = await createExportAccounts(database, marker);
      const admin = accounts[0]!;
      const [resource] = await db.insert(resources).values({ title: `${marker} paper`, subject: "工学", resourceType: "paper", status: "published" });
      resourceId = Number(resource.insertId);
      const [catalog] = await db.insert(subjectDatabases).values({ name: `${marker} database`, subject: "工学", databaseType: "database", status: "published" });
      catalogId = Number(catalog.insertId);
      await loginExportAccount(page, admin);
      for (const scope of ["resources", "all"] as const) {
        const procedure = scope === "all" ? "resources.unifiedSearch" : "resources.list";
        const pending = page.waitForResponse((response) => procedureNames(response).includes(procedure));
        await page.goto(`/resources?${new URLSearchParams({ scope, subject: "工学", keyword: marker })}`);
        await readExportResponse(await pending, procedure);
        const output = await downloadExport(page, "resources.export",
          scope === "all" ? "subject-unified-resources.csv" : "subject-resources.csv", testInfo);
        expect(output.input).toMatchObject({ scope, subject: "工学", keyword: marker });
        expect(parseCsv(output.csv)).toHaveLength(scope === "all" ? 2 : 1);
      }
      const readEmitted = () => db.select().from(auditLogs)
        .where(and(eq(auditLogs.actorId, admin.id), eq(auditLogs.action, "resource.export"))).orderBy(auditLogs.id);
      await expect.poll(async () => (await readEmitted()).length).toBe(2);
      const emitted = await readEmitted();
      for (const [index, row] of emitted.entries()) {
        expect(row).toMatchObject({ actorId: admin.id, actorRole: "admin", action: "resource.export", targetType: "resource_export", outcome: "success" });
        expect(row.requestId).toBeTruthy();
        expect(row.afterValue).toMatchObject({ scope: index === 0 ? "resources" : "all", rowCount: index + 1,
          resourceCount: 1, catalogCount: index, keywordPresent: true, subjectPresent: true });
      }
      const privateSubject = `${marker}-private-subject`;
      const privateSearch = exportSuccess(await browserExportQuery<{ total: number }>(page, "resources.unifiedSearch", {
        subject: privateSubject, keyword: marker
      }));
      expect(privateSearch.total).toBe(0);
      const searches = await db.select().from(auditLogs)
        .where(and(eq(auditLogs.actorId, admin.id), eq(auditLogs.action, "resource.search.unified"))).orderBy(auditLogs.id);
      expect(searches.length).toBeGreaterThanOrEqual(2);
      expect(searches.at(-1)!.afterValue).toMatchObject({ subjectPresent: true, keywordPresent: true, total: 0 });
      for (const row of [...emitted, ...searches]) {
        expect(row.afterValue).toMatchObject({ subjectPresent: true });
        expect(row.afterValue).not.toHaveProperty("subject");
        expect(row.afterValue).not.toHaveProperty("keyword");
        expect(JSON.stringify(row.afterValue)).not.toContain("工学");
        expect(JSON.stringify(row.afterValue)).not.toContain(marker);
      }
      const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(emitted[0]!.createdAt);
      const from = `${day}T00:00:00.000+08:00`;
      const to = `${day}T23:59:59.999+08:00`;
      const start = Date.parse(from);
      const end = Date.parse(to);
      expect(emitted.every((row) => row.createdAt.getTime() >= start && row.createdAt.getTime() <= end)).toBe(true);
      const matchingIds = emitted.map((row) => row.id);
      // Explicit boundary fixtures supplement the two API-produced audit events above.
      for (let index = 0; index < 32; index++) {
        const [inserted] = await db.insert(auditLogs).values({
          actorId: admin.id, actorRole: "admin", action: "resource.export", targetType: "resource_export",
          targetId: `${marker}-${index}`, outcome: "success", requestId: `${marker}-${index}`,
          reason: "Fixture, \"quoted\"\nsecond line", beforeValue: { private: `${marker}-private` },
          createdAt: new Date(index === 0 ? start : index === 31 ? end - 999 : start + index * 1000)
        });
        matchingIds.push(Number(inserted.insertId));
      }
      const common = { actorId: admin.id, actorRole: "admin", action: "resource.export", targetType: "resource_export", createdAt: new Date(start + 60_000) };
      await db.insert(auditLogs).values([
        { ...common, actorId: accounts[1]!.id, actorRole: "user", targetId: `${marker}-other-actor` },
        { ...common, action: "runtime.export", targetId: `${marker}-other-action` },
        { ...common, outcome: "failure", targetId: `${marker}-failure` },
        { ...common, createdAt: new Date(start - 1000), targetId: `${marker}-before-day` },
        { ...common, createdAt: new Date(end + 1), targetId: `${marker}-after-day` }
      ]);
      // Historical role snapshots share an actor ID, so actor filtering cannot hide a broken role filter.
      const roleFixtureIds = new Map<string, number>();
      for (const actorRole of ["user", "expert"]) {
        const [created] = await db.insert(auditLogs).values({ ...common, actorRole, targetId: `${marker}-${actorRole}-role` });
        roleFixtureIds.set(actorRole, Number(created.insertId));
      }
      const [otherType] = await db.insert(auditLogs).values({ ...common, targetType: "catalog_export", targetId: `${marker}-other-type` });
      const persisted = await db.select().from(auditLogs).where(inArray(auditLogs.id, matchingIds))
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id));
      const expected: AuditItem[] = persisted.map((row) => ({ ...row, actorId: row.actorId!, actorRole: row.actorRole!, createdAt: row.createdAt.toISOString() }));

      await page.goto("/admin/audit");
      await expect(page.getByRole("heading", { name: "操作审计", exact: true })).toBeVisible();
      await page.getByLabel("操作者用户 ID").fill(String(admin.id));
      const roleFilter = page.getByRole("combobox", { name: /角色/ });
      expect(await roleFilter.locator("option").evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value).filter(Boolean)))
        .toEqual(expect.arrayContaining(["user", "admin", "expert", "system", "anonymous"]));
      await roleFilter.selectOption("admin");
      const targetFilter = page.getByRole("textbox", { name: "目标类型", exact: true });
      await targetFilter.fill("resource_export");
      await page.getByLabel("操作名称").fill("resource.export");
      await page.getByLabel("开始日期").fill(day);
      await page.getByLabel("结束日期").fill(day);
      const filters = { actorId: admin.id, actorRole: "admin", targetType: "resource_export", action: "resource.export", outcome: "success", from, to };
      const pendingList = page.waitForResponse((response) => {
        const input = procedureInput(response.request(), "audit.list");
        return input !== undefined && Object.entries(filters).every(([key, value]) => input[key] === value);
      });
      await page.getByLabel("执行结果").selectOption("success");
      const first = await readExportResponse<AuditList>(await pendingList, "audit.list");
      expect(first).toMatchObject({ total: expected.length, page: 1, pageSize: 30 });
      expect(first.items.map((row) => row.id)).toEqual(expected.slice(0, 30).map((row) => row.id));
      await expectAuditRows(page, first.items);
      await expect(page.getByLabel("审计留存策略")).toContainText("audit_logs");
      await captureExportPage(page, testInfo, `audit-first-page-${viewport.width}`);
      const pendingNext = page.waitForResponse((response) => procedureInput(response.request(), "audit.list")?.page === 2);
      await page.getByRole("button", { name: "下一页", exact: true }).click();
      const second = await readExportResponse<AuditList>(await pendingNext, "audit.list");
      expect(second).toMatchObject({ total: expected.length, page: 2, pageSize: 30 });
      expect(second.items.map((row) => row.id)).toEqual(expected.slice(30).map((row) => row.id));
      await expectAuditRows(page, second.items);
      await expect(page.getByRole("button", { name: "下一页", exact: true })).toBeDisabled();
      const output = await downloadExport(page, "audit.export", "audit-log.csv", testInfo);
      expect(output.input).toEqual(filters);
      const csvRows = expectAuditCsv(output.csv, expected);
      expect(csvRows).toHaveLength(first.total);
      expect(output.csv).not.toContain(`${marker}-private`);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await captureExportPage(page, testInfo, `audit-second-page-${viewport.width}`);

      const typedFilters = { ...filters, actorRole: "admin", targetType: "resource_export" };
      const typedList = exportSuccess(await browserExportQuery<AuditList>(page, "audit.list", { ...typedFilters, page: 1, pageSize: 100 }));
      expect(typedList.total).toBe(matchingIds.length);
      expect(typedList.items.map((row) => row.id)).toEqual(expected.filter((row) => row.targetType === "resource_export").map((row) => row.id));
      const typedCsv = exportSuccess(await browserExportQuery<string>(page, "audit.export", typedFilters));
      expectAuditCsv(typedCsv, typedList.items);

      const catalogFilters = { ...filters, targetType: "catalog_export" };
      const catalogList = await updateAuditFilters(page, catalogFilters, () => targetFilter.fill("catalog_export"));
      expect(catalogList.total).toBe(1);
      expect(catalogList.items.map((row) => row.id)).toEqual([Number(otherType.insertId)]);
      await expect(page.getByText("第 1 / 1 页", { exact: true })).toBeVisible();
      const catalogOutput = await downloadExport(page, "audit.export", "audit-log.csv", testInfo, "audit-catalog-filter.csv");
      expect(catalogOutput.input).toEqual(catalogFilters);
      expectAuditCsv(catalogOutput.csv, catalogList.items);
      await updateAuditFilters(page, filters, () => targetFilter.fill("resource_export"));
      const roleResults: Array<{ actorRole: string; ids: number[] }> = [];
      for (const actorRole of ["user", "expert", "system", "anonymous", "admin"]) {
        const roleFilters = { ...filters, actorRole };
        const result = await updateAuditFilters(page, roleFilters, () => roleFilter.selectOption(actorRole));
        const expectedIds = actorRole === "admin" ? expected.slice(0, 30).map((row) => row.id)
          : roleFixtureIds.has(actorRole) ? [roleFixtureIds.get(actorRole)!] : [];
        expect(result.items.map((row) => row.id)).toEqual(expectedIds);
        expect(result.total).toBe(actorRole === "admin" ? expected.length : expectedIds.length);
        expect(result.items.every((row) => row.actorRole === actorRole)).toBe(true);
        roleResults.push({ actorRole, ids: result.items.map((row) => row.id) });
        if (actorRole === "user" || actorRole === "expert") {
          const roleOutput = await downloadExport(page, "audit.export", "audit-log.csv", testInfo, `audit-role-${actorRole}.csv`);
          expect(roleOutput.input).toEqual(roleFilters);
          expectAuditCsv(roleOutput.csv, result.items);
        }
      }

      const actorInput = page.getByLabel("操作者用户 ID");
      const exportButton = page.getByRole("button", { name: "导出 CSV", exact: true });
      const refreshButton = page.getByRole("button", { name: /刷新结果|刷新中/ });
      await expect(refreshButton).toBeEnabled();
      const invalidIds = ["0", "-1", "1.5", "not-a-user", "9007199254740992"];
      for (const invalidId of invalidIds) {
        const requests: string[] = [];
        const observeRequest = (request: Request) => requests.push(...procedureNames(request)
          .filter((name) => name === "audit.list" || name === "audit.export"));
        page.on("request", observeRequest);
        try {
          await actorInput.fill(invalidId);
          await expect(actorInput).toHaveAttribute("aria-invalid", "true");
          await expect(page.getByRole("alert")).toContainText("操作者用户 ID 必须是正整数");
          await expect(exportButton).toBeDisabled();
          await expect(refreshButton).toBeDisabled();
          await exportButton.evaluate((button: HTMLButtonElement) => button.click());
          await refreshButton.evaluate((button: HTMLButtonElement) => button.click());
          // Cover input changes and a bounded quiet interval after native disabled-button activation.
          const activity = await page.waitForRequest((request) => procedureNames(request)
            .some((name) => name === "audit.list" || name === "audit.export"), { timeout: 500 })
            .then(() => "unexpected-request", (error: Error) => {
              if (error.name === "TimeoutError") return "quiet";
              throw error;
            });
          expect(activity).toBe("quiet");
          expect(requests, `Invalid actor ID ${invalidId} must not send audit requests`).toEqual([]);
        } finally { page.off("request", observeRequest); }
      }
      await captureExportPage(page, testInfo, `audit-invalid-actor-${viewport.width}`);
      const restored = await updateAuditFilters(page, filters, () => actorInput.fill(String(admin.id)));
      expect(restored.total).toBe(expected.length);
      await expect(actorInput).toHaveAttribute("aria-invalid", "false");
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(exportButton).toBeEnabled();
      await expect(refreshButton).toBeEnabled();
      const refreshed = await updateAuditFilters(page, filters, () => refreshButton.click());
      expect(refreshed.items.map((row) => row.id)).toEqual(expected.slice(0, 30).map((row) => row.id));
      const restoredOutput = await downloadExport(page, "audit.export", "audit-log.csv", testInfo, "audit-restored-filter.csv");
      expect(restoredOutput.input).toEqual(filters);
      expectAuditCsv(restoredOutput.csv, expected);
      const nextDay = new Date(start + 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
      await page.getByLabel("开始日期").fill(nextDay);
      await expect(page.getByRole("alert")).toContainText("结束日期不能早于开始日期");
      await expect(page.getByRole("button", { name: "导出 CSV", exact: true })).toBeDisabled();
      for (const procedure of ["audit.list", "audit.export"]) {
        const rejected = await browserExportQuery(page, procedure, { ...filters, from: `${nextDay}T00:00:00.000+08:00` });
        expect(rejected.status).toBe(400);
        expect(rejected.error?.code).toBe("BAD_REQUEST");
        expect(rejected.data).toBeUndefined();
      }
      await testInfo.attach("audit-reconciliation", { contentType: "application/json", body: JSON.stringify({
        viewport, browserTimezone: "America/Los_Angeles", filters, emitted: emitted.map((row) => ({ id: row.id, requestId: row.requestId, afterValue: row.afterValue })),
        first, second, csvRowCount: csvRows.length, typedFilters, typedList, catalogFilters, catalogList, roleResults, invalidIds,
        searchAudit: searches.map((row) => ({ id: row.id, afterValue: row.afterValue }))
      }, null, 2) });
      expect(errors).toEqual([]);
    } finally {
      try {
        await page.close();
        if (resourceId !== undefined) await db.delete(resources).where(eq(resources.id, resourceId));
        if (catalogId !== undefined) await db.delete(subjectDatabases).where(eq(subjectDatabases.id, catalogId));
        await removeExportAccounts(database, accounts);
      } finally { await database.pool.end(); }
    }
  });
}
