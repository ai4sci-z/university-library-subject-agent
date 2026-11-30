import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { and, eq, inArray } from "drizzle-orm";
import { parseCsv } from "../../backend/src/lib/csv-parser.js";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  procedureNames, procedureInput, readExportResponse, type ExportAccount
} from "./helpers/export-loop";
import { createResearchSearchFixture, removeResearchSearchFixture } from "./helpers/research-search-fixture";

type Outputs = inferRouterOutputs<AppRouter>;
type SearchResult = Outputs["researchCorpora"]["chunks"]["search"];
type AuditList = Outputs["audit"]["list"];
type SearchFixture = Awaited<ReturnType<typeof createResearchSearchFixture>>;
const searchProcedure = "researchCorpora.chunks.search";
const auditAction = "research_corpus.search";

// Discovery does not open a database, load backend env, create files, or log in.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, viewport: { width: 1280, height: 900 },
  storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
  trace: "off", video: "off", screenshot: "off", actionTimeout: 15_000, navigationTimeout: 20_000 });

let cleanupAfterTest: (() => Promise<void>) | undefined;
test.afterEach(async ({}, testInfo) => {
  testInfo.setTimeout(30_000);
  try { await cleanupAfterTest?.(); }
  finally { cleanupAfterTest = undefined; }
});

async function restrictNetwork(context: BrowserContext, blocked: string[]) {
  const allowed = new Set([EXPORT_BASE_URL, EXPORT_API_ORIGIN]);
  await context.route((url) => !allowed.has(url.origin), async (route) => {
    blocked.push(new URL(route.request().url()).origin);
    await route.abort("blockedbyclient");
  });
  await context.routeWebSocket((url) => !allowed.has(url.origin.replace(/^ws/, "http")), (socket) => {
    blocked.push(new URL(socket.url()).origin);
    socket.close();
  });
}

function expectPrivateAbsent(value: unknown, fixture: SearchFixture) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  for (const sentinel of [fixture.query, fixture.content, fixture.filename, fixture.title,
    "VeryLongUnbrokenExcerpt", "ResearchCorpusFile", "UnbrokenAcademicSourceTitle"]) {
    // Report only a boolean on failure; do not attach the offending response or sentinel.
    expect(serialized.includes(sentinel), "Audit material must omit private query/content/source sentinels").toBe(false);
  }
}

async function readFilteredAudit(page: Page, actorId: number, action: () => Promise<unknown>) {
  const pending = page.waitForResponse((response) => {
    const input = procedureInput(response.request(), "audit.list");
    return input?.actorId === actorId && input?.action === auditAction && input?.page === 1;
  });
  await action();
  return readExportResponse<AuditList>(await pending, "audit.list");
}

test("SW15 user corpus search persists a private-safe audit visible to a separate admin and CSV", async ({ page, context, browser }, testInfo) => {
  test.setTimeout(120_000);
  const database = await openExportDatabase();
  const { db, schema } = database;
  let fixture: SearchFixture | undefined;
  let accounts: ExportAccount[] = [];
  let adminContext: BrowserContext | undefined;
  let objectDir: string | undefined;
  const previousObjectDir = process.env.RESEARCH_OBJECT_STORE_DIR;
  const blocked: string[] = [];
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.name));
  cleanupAfterTest = cleanup;
  {
    // The fixture is synthetic, with no physical upload or worker. Never let its
    // cleanup helper resolve paths against the daily object store.
    objectDir = await mkdtemp("/tmp/subject-agent-corpus-audit-e2e-");
    process.env.RESEARCH_OBJECT_STORE_DIR = objectDir;
    await restrictNetwork(context, blocked);
    fixture = await createResearchSearchFixture(database);
    const f = fixture;
    accounts = await createExportAccounts(database, `${f.marker}-audit`);
    await testInfo.attach("fixture-identifiers", { contentType: "application/json", body: JSON.stringify({
      projectId: f.projectId, corpusId: f.corpusId, ownerId: f.account.id, accountIds: accounts.map((account) => account.id)
    }) });
    const admin = accounts.find((account) => account.role === "admin")!;
    const readSearchAudits = () => db.select().from(schema.auditLogs)
      .where(and(eq(schema.auditLogs.actorId, f.account.id), eq(schema.auditLogs.action, auditAction)))
      .orderBy(schema.auditLogs.id);

    expect(await readSearchAudits()).toEqual([]);
    // With no vectors, the real search returns before any embedding call, even
    // if the server has a model configured. No API response is mocked.
    expect(await db.select({ id: schema.researchChunkEmbeddings.id }).from(schema.researchChunkEmbeddings)
      .where(eq(schema.researchChunkEmbeddings.projectId, f.projectId))).toEqual([]);
    await loginExportAccount(page, f.account);
    await page.goto(`/research/${f.projectId}`);
    const corpus = page.locator(".research-corpus-panel");
    await expect(corpus).toBeVisible();
    const namedRegionsBeforeScroll = await page.getByRole("region", { name: "长文献语料库", exact: true }).count();
    await corpus.scrollIntoViewIfNeeded();
    await expect(corpus.getByRole("heading", { name: "长文献语料库", exact: true })).toBeVisible();
    await testInfo.attach("corpus-region-diagnostic", { contentType: "application/json", body: JSON.stringify({
      namedRegionsBeforeScroll,
      namedRegionsAfterScroll: await page.getByRole("region", { name: "长文献语料库", exact: true }).count(),
      dom: await corpus.evaluate((element) => {
        const id = element.getAttribute("aria-labelledby");
        const heading = id ? document.getElementById(id) : null;
        return { labelledBy: id, headingFound: Boolean(heading), headingText: heading?.textContent,
          headingVisibility: heading ? getComputedStyle(heading).visibility : null };
      })
    }) });
    await corpus.getByRole("combobox", { name: "当前语料库", exact: true }).selectOption(String(f.corpusId));
    // Wait for the index/ingestion-derived initial refresh before issuing a search.
    await expect(corpus.getByText("暂无索引构建任务。", { exact: true })).toBeVisible();
    await expect(corpus.getByText("已完成", { exact: true }).first()).toBeVisible();
    await corpus.getByLabel("语料库分片检索", { exact: true }).fill(f.query);
    const pendingSearch = page.waitForResponse((response) => {
      const input = procedureInput(response.request(), searchProcedure);
      return input?.projectId === f.projectId && input?.corpusId === f.corpusId && input?.query === f.query;
    });
    await corpus.getByRole("button", { name: "检索", exact: true }).click();
    const searchResponse = await pendingSearch;
    const search = await readExportResponse<SearchResult>(searchResponse, searchProcedure);
    expect(search.mode).toBe("keyword_fallback");
    expect(["not_configured", "no_ready_embeddings"]).toContain(search.degradedReason);
    expect(search.items).toHaveLength(1);
    const hit = search.items[0]!;
    expect(hit.chunkId).toBe(f.chunkId);
    expect(hit.snapshotId).toBe(f.snapshotId);
    expect(hit.sourceTitle === f.title && hit.originalFilename === f.filename).toBe(true);
    expect(hit.excerpt.includes(f.query)).toBe(true);
    const results = corpus.getByRole("region", { name: "语料库检索结果", exact: true });
    await expect(results.getByRole("status", { name: "检索模式", exact: true }))
      .toContainText("关键词检索（向量暂时降级）");
    await expect(results).toContainText("范围：当前语料库");
    await expect(results.getByRole("article")).toHaveCount(1);
    const source = results.getByLabel("分片来源", { exact: true });
    await expect(source).toContainText(`快照 #${f.snapshotId} · chunk 1 · pp. 2-3`);
    expect((await source.innerText()).includes(f.title)).toBe(true);
    expect((await source.innerText()).includes(f.filename)).toBe(true);
    expect((await results.getByRole("article").innerText()).includes(f.query)).toBe(true);

    await expect.poll(async () => (await readSearchAudits()).length).toBe(1);
    const emitted = (await readSearchAudits())[0]!;
    expect(emitted).toMatchObject({ actorId: f.account.id, actorRole: "user", action: auditAction,
      targetType: "research_corpus", targetId: String(f.corpusId), outcome: "success", reason: null });
    expect(emitted.afterValue).toEqual({ projectId: f.projectId, corpusId: f.corpusId,
      queryPresent: true, limit: 8, mode: "keyword_fallback", resultCount: 1 });
    expect(emitted.requestId).toMatch(/^[A-Za-z0-9._:-]{1,64}$/);
    expectPrivateAbsent(emitted, f);
    const maskedSearch = testInfo.outputPath("corpus-search-redacted.png");
    await results.screenshot({ path: maskedSearch, animations: "disabled",
      mask: [source, results.locator("article > p")] });
    await testInfo.attach("corpus-search-redacted", { path: maskedSearch, contentType: "image/png" });

    // Close the user page so focus/refetch cannot generate extra searches while
    // the administrator reconciles the already committed audit event.
    await page.close();
    adminContext = await browser.newContext({ baseURL: EXPORT_BASE_URL, locale: "zh-CN",
      viewport: { width: 1280, height: 900 }, storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });
    await restrictNetwork(adminContext, blocked);
    const adminPage = await adminContext.newPage();
    adminPage.on("pageerror", (error) => pageErrors.push(error.name));
    await loginExportAccount(adminPage, admin);

    const openFilteredAudit = async () => {
      await expect(adminPage.getByRole("heading", { name: "操作审计", exact: true })).toBeVisible();
      await adminPage.getByLabel("操作者用户 ID", { exact: true }).fill(String(f.account.id));
      return readFilteredAudit(adminPage, f.account.id,
        () => adminPage.getByLabel("操作名称", { exact: true }).fill(auditAction));
    };
    const assertListed = async (listed: AuditList) => {
      expectPrivateAbsent(listed, f);
      expect(listed.total).toBe(1);
      expect(listed.items.map((row) => row.id)).toEqual([emitted.id]);
      expect(listed.items[0]!.requestId).toBe(emitted.requestId);
      expect(listed.items[0]!.afterValue).toEqual(emitted.afterValue);
      const rows = adminPage.locator(".admin-audit-results tbody tr");
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText(`#${f.account.id} · 用户`);
      await expect(rows.first()).toContainText(auditAction);
      await expect(rows.first()).toContainText(`research_corpus · ${f.corpusId}`);
      await expect(rows.first()).toContainText("成功");
      await expect(rows.locator(".admin-audit-request")).toHaveAttribute("title", emitted.requestId!);
    };
    await adminPage.goto("/admin/audit");
    await assertListed(await openFilteredAudit());
    await assertListed(await readFilteredAudit(adminPage, f.account.id,
      () => adminPage.getByRole("button", { name: "刷新结果", exact: true }).click()));
    // Filters are component state; after a hard reload explicitly reapply them.
    await adminPage.reload();
    await assertListed(await openFilteredAudit());
    expect(await readSearchAudits()).toEqual([emitted]);

    const pendingCsv = adminPage.waitForResponse((response) => procedureNames(response).includes("audit.export"));
    const pendingDownload = adminPage.waitForEvent("download");
    await adminPage.getByRole("button", { name: "导出 CSV", exact: true }).click();
    const exportResponse = await pendingCsv;
    expect(procedureInput(exportResponse.request(), "audit.export")).toEqual({ actorId: f.account.id, action: auditAction });
    const csv = await readExportResponse<string>(exportResponse, "audit.export");
    expectPrivateAbsent(csv, f);
    const exported = parseCsv(csv);
    expect(exported).toHaveLength(1);
    const exportedAt = exported[0]!["导出时间"]!;
    expect(Number.isFinite(Date.parse(exportedAt))).toBe(true);
    expect(exported).toEqual([{
      "时间": emitted.createdAt.toISOString(), "操作者": String(f.account.id), "角色": "user",
      "操作": auditAction, "目标类型": "research_corpus", "目标标识": String(f.corpusId),
      "结果": "success", "请求标识": emitted.requestId, "原因": "", "导出时间": exportedAt
    }]);
    const download = await pendingDownload;
    expect(download.suggestedFilename()).toBe("audit-log.csv");
    const downloadedPath = await download.path();
    expect(downloadedPath).not.toBeNull();
    expect(await readFile(downloadedPath!, "utf8") === csv).toBe(true);
    // Attach only after privacy checks; never persist login bodies or storage state.
    await testInfo.attach("corpus-search-audit.csv", { body: csv, contentType: "text/csv" });
    const auditScreenshot = testInfo.outputPath("corpus-audit-filtered.png");
    await adminPage.locator(".admin-audit-panel").screenshot({ path: auditScreenshot, animations: "disabled" });
    await testInfo.attach("corpus-audit-filtered", { path: auditScreenshot, contentType: "image/png" });
    await testInfo.attach("corpus-audit-reconciliation", { contentType: "application/json", body: JSON.stringify({
      fixtureOnly: true, modelCallsRequired: false, actualMode: search.mode,
      syntheticParsedSource: true, uploadOrWorkerExercised: false,
      projectId: f.projectId, corpusId: f.corpusId, actorId: f.account.id, adminId: admin.id,
      auditId: emitted.id, requestId: emitted.requestId, afterValue: emitted.afterValue,
      resultCount: search.items.length, csvRows: exported.length, persistedAfterReload: true
    }, null, 2) });
    expect(blocked).toEqual([]);
    expect(pageErrors).toEqual([]);
  }

  async function cleanup() {
    try {
      try { await context.close(); }
      finally { await adminContext?.close(); }
    } finally {
      try {
        try { if (fixture) await removeResearchSearchFixture(database, fixture); }
        finally { await removeExportAccounts(database, accounts); }
        const ownedIds = [...accounts.map((account) => account.id), ...(fixture ? [fixture.account.id] : [])];
        if (ownedIds.length) {
          expect(await db.select({ id: schema.auditLogs.id }).from(schema.auditLogs)
            .where(inArray(schema.auditLogs.actorId, ownedIds))).toEqual([]);
          expect(await db.select({ id: schema.users.id }).from(schema.users)
            .where(inArray(schema.users.id, ownedIds))).toEqual([]);
        }
        await testInfo.attach("corpus-audit-cleanup", { contentType: "application/json", body: JSON.stringify({
          syntheticProjectRemoved: Boolean(fixture), ownedAccountsRemoved: ownedIds.length, remainingOwnedAuditRows: 0
        }) });
      } finally {
        try { await database.pool.end(); }
        finally {
          if (previousObjectDir === undefined) delete process.env.RESEARCH_OBJECT_STORE_DIR;
          else process.env.RESEARCH_OBJECT_STORE_DIR = previousObjectDir;
          if (objectDir) await rm(objectDir, { recursive: true, force: true });
        }
      }
    }
  }
});
