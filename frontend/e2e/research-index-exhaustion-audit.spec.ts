import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { and, count, eq, inArray } from "drizzle-orm";
import { parseCsv } from "../../backend/src/lib/csv-parser.js";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  procedureInput, readExportResponse, type ExportAccount
} from "./helpers/export-loop";
import { createResearchSearchFixture, removeResearchSearchFixture } from "./helpers/research-search-fixture";

type Outputs = inferRouterOutputs<AppRouter>;
type IndexStatus = Outputs["researchCorpora"]["indexes"]["status"];
type AuditList = Outputs["audit"]["list"];
type Fixture = Awaited<ReturnType<typeof createResearchSearchFixture>>;
const evidenceDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../qa/evidence/index-exhaustion-audit-20260917");
const indexProcedure = "researchCorpora.indexes.status";
const auditFilters = { actorRole: "system", action: "research_index.failed", targetType: "research_index" } as const;
const failureMessage = "任务多次中断，可重新提交并复用已完成向量";
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

// Discovery has no database, backend environment, filesystem, or login effects.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, viewport: { width: 1280, height: 900 }, locale: "zh-CN",
  storageState: { cookies: [], origins: [] }, serviceWorkers: "block", trace: "off", video: "off",
  screenshot: "off", actionTimeout: 15_000, navigationTimeout: 20_000 });

let cleanupAfterTest: (() => Promise<void>) | undefined;
test.afterEach(async ({}, testInfo) => {
  // A timed-out browser assertion must not consume fixture cleanup's budget.
  testInfo.setTimeout(45_000);
  try { await cleanupAfterTest?.(); }
  finally { cleanupAfterTest = undefined; }
});

async function restrictNetwork(context: BrowserContext, blocked: { browser: number }) {
  const allowed = new Set([EXPORT_BASE_URL, EXPORT_API_ORIGIN]);
  await context.route((url) => !allowed.has(url.origin), async (route) => {
    blocked.browser += 1;
    await route.abort("blockedbyclient");
  });
  await context.routeWebSocket((url) => !allowed.has(url.origin.replace(/^ws/, "http")), (socket) => {
    blocked.browser += 1;
    socket.close();
  });
}

function expectPrivateAbsent(value: unknown, fixture: Fixture, accounts: ExportAccount[]) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  const sentinels = [fixture.query, fixture.content, fixture.title, fixture.filename, fixture.section,
    "VeryLongUnbrokenExcerpt", "ResearchCorpusFile", "UnbrokenAcademicSourceTitle",
    ...[fixture.account, ...accounts].flatMap((account) => [account.username, account.password])];
  expect(sentinels.some((sentinel) => serialized.includes(sentinel)),
    "Audit evidence must omit private content and account credentials").toBe(false);
}

async function filteredAudit(page: Page, action: () => Promise<unknown>) {
  const pending = page.waitForResponse((response) => {
    const input = procedureInput(response.request(), "audit.list");
    return input?.actorRole === auditFilters.actorRole && input?.action === auditFilters.action
      && input?.targetType === auditFilters.targetType && input?.page === 1;
  });
  await action();
  return readExportResponse<AuditList>(await pending, "audit.list");
}

test("Q47 exhausted index recovery persists user failure, system audit and real admin CSV", async ({ page, context, browser }, testInfo) => {
  test.setTimeout(120_000);
  const database = await openExportDatabase();
  const { db, schema } = database;
  let fixture: Fixture | undefined;
  let accounts: ExportAccount[] = [];
  let adminContext: BrowserContext | undefined;
  let backendDatabase: typeof import("../../backend/src/db/client") | undefined;
  let objectDir: string | undefined;
  let jobId: number | undefined;
  const previousObjectDir = process.env.RESEARCH_OBJECT_STORE_DIR;
  const originalFetch = globalThis.fetch;
  const blocked = { browser: 0, worker: 0 };
  let pageErrors = 0;
  const results: Record<string, string | number | boolean> = {
    syntheticParsedFixture: true, mockedApiResponses: 0, desktopCases: 1
  };
  const failures = () => and(eq(schema.auditLogs.actorRole, auditFilters.actorRole),
    eq(schema.auditLogs.action, auditFilters.action), eq(schema.auditLogs.targetType, auditFilters.targetType));
  const ownedSystemAudit = () => and(eq(schema.auditLogs.targetType, "research_index"),
    eq(schema.auditLogs.targetId, String(jobId)));
  cleanupAfterTest = cleanup;
  page.on("pageerror", () => { pageErrors += 1; });

  await mkdir(evidenceDir, { recursive: true });
  objectDir = await mkdtemp("/tmp/subject-agent-q47-index-audit-objects-");
  process.env.RESEARCH_OBJECT_STORE_DIR = objectDir;
  // Deny upstream HTTP in the real worker process. No success/error API response is fabricated.
  globalThis.fetch = async () => {
    blocked.worker += 1;
    throw new Error("Q47 index exhaustion acceptance forbids worker HTTP");
  };
  await restrictNetwork(context, blocked);
  const [baseline] = await db.select({ value: count() }).from(schema.auditLogs).where(failures());
  expect(baseline!.value, "Admin CSV filters must be fixture-only; do not delete unrelated audits").toBe(0);
  results.baselineMatchingAudits = baseline!.value;
  fixture = await createResearchSearchFixture(database);
  const f = fixture;
  accounts = await createExportAccounts(database, `q47-${randomUUID()}`);
  const admin = accounts.find((account) => account.role === "admin")!;
  const [ingestion] = await db.select({ id: schema.researchIngestionJobs.id, status: schema.researchIngestionJobs.status })
    .from(schema.researchIngestionJobs).where(and(eq(schema.researchIngestionJobs.projectId, f.projectId),
      eq(schema.researchIngestionJobs.corpusId, f.corpusId)));
  expect(ingestion?.status).toBe("completed");
  const [chunkCount] = await db.select({ value: count() }).from(schema.researchSourceChunks)
    .where(eq(schema.researchSourceChunks.projectId, f.projectId));
  expect(chunkCount!.value).toBe(1);
  const publicId = randomUUID();
  const configHash = sha256("q47-offline-exhausted-index");
  const [inserted] = await db.insert(schema.researchIndexJobs).values({
    publicId, projectId: f.projectId, corpusId: f.corpusId, ingestionJobId: ingestion!.id,
    createdBy: f.account.id, requestKey: randomUUID(), configHash,
    activeKey: `${ingestion!.id}:${configHash}`, status: "running", attempt: 3, version: 4,
    totalChunks: 1, leaseOwner: `q47-expired-${randomUUID()}`,
    leaseExpiresAt: new Date(Date.now() - 60_000), startedAt: new Date(Date.now() - 120_000)
  });
  jobId = Number(inserted.insertId);
  const readJob = async () => (await db.select().from(schema.researchIndexJobs)
    .where(eq(schema.researchIndexJobs.id, jobId!)))[0]!;
  const readAudits = () => db.select().from(schema.auditLogs).where(ownedSystemAudit());
  expect((await readAudits()).length).toBe(0);
  const initial = await readJob();
  expect(initial).toMatchObject({ status: "running", attempt: 3, version: 4, errorCode: null, completedAt: null });
  expect(initial.leaseExpiresAt!.getTime()).toBeLessThan(Date.now());

  await loginExportAccount(page, f.account);
  await page.goto(`/research/${f.projectId}`);
  const corpus = page.locator(".research-corpus-panel");
  await corpus.scrollIntoViewIfNeeded();
  // The surrounding label contains option text, so use the exact accessible combobox name.
  await corpus.getByRole("combobox", { name: "当前语料库", exact: true }).selectOption(String(f.corpusId));
  const indexes = corpus.getByRole("region", { name: "向量索引", exact: true });
  const jobRow = indexes.getByRole("listitem").filter({ hasText: publicId.slice(0, 8) });
  await expect(jobRow).toContainText("构建中");
  await expect(jobRow.getByRole("button", { name: "取消构建", exact: true })).toBeVisible();
  results.initialRunningVisible = true;

  // Import only after the dedicated DB guard, object directory, and network deny guard.
  backendDatabase = await import("../../backend/src/db/client");
  const store = await import("../../backend/src/lib/research-index-store");
  const worker = await import("../../backend/src/lib/research-index-worker");
  expect(store.INDEX_MAX_ATTEMPTS).toBe(3);
  expect(await worker.runOneResearchIndex({ owner: "q47-recovery", runId: jobId, config: null })).toEqual({ status: "idle" });
  const terminal = await readJob();
  expect(terminal).toMatchObject({ status: "failed", errorCode: "max_attempts", attempt: 3,
    version: initial.version + 1, activeKey: null, leaseOwner: null, leaseExpiresAt: null,
    totalChunks: 1, processedChunks: 0, embeddedChunks: 0, reusedChunks: 0, failedChunks: 0 });
  expect(terminal.completedAt).toBeInstanceOf(Date);
  const emitted = await readAudits();
  expect(emitted.length).toBe(1);
  const audit = emitted[0]!;
  expect(audit).toMatchObject({ actorId: null, actorRole: "system", action: auditFilters.action,
    targetType: "research_index", targetId: String(jobId), outcome: "failure", reason: "max_attempts",
    requestId: null, ipHash: null, beforeValue: null, afterValue: null });
  expectPrivateAbsent(audit, f, accounts);
  // Further real claim/worker polls cannot mutate the terminal row or duplicate its audit.
  expect(await store.claimResearchIndex("q47-repoll", jobId)).toBeNull();
  expect(await worker.runOneResearchIndex({ runId: jobId, config: null })).toEqual({ status: "idle" });
  expect(await readJob()).toEqual(terminal);
  expect(await readAudits()).toEqual(emitted);
  results.terminalAuditRows = emitted.length;
  results.terminalAttempt = terminal.attempt;
  results.terminalVersionIncrement = terminal.version - initial.version;
  results.repeatedClaimAndWorkerUnchanged = true;

  await expect(jobRow).toContainText("构建失败", { timeout: 20_000 });
  await expect(jobRow).toContainText(failureMessage);
  await expect(jobRow.getByRole("button", { name: "取消构建", exact: true })).toHaveCount(0);
  await expect(jobRow.getByRole("button", { name: "重新提交", exact: true })).toBeVisible();
  await expect(indexes).toContainText("进行中 0 条 · 共 1 条");
  await captureUser("user-index-failed.png");
  const persistedResponse = page.waitForResponse((response) => {
    const input = procedureInput(response.request(), indexProcedure);
    return input?.projectId === f.projectId && input?.corpusId === f.corpusId;
  });
  await page.reload();
  await corpus.scrollIntoViewIfNeeded();
  await corpus.getByRole("combobox", { name: "当前语料库", exact: true }).selectOption(String(f.corpusId));
  const status = await readExportResponse<IndexStatus>(await persistedResponse, indexProcedure);
  expect(status).toMatchObject({ total: 1, activeCount: 0 });
  expect(status.items.length).toBe(1);
  expect(status.items[0]).toMatchObject({ id: jobId, status: "failed", errorMessage: failureMessage,
    version: terminal.version, processedChunks: 0, totalChunks: 1 });
  expect(status.items[0]!.completedAt).toBe(terminal.completedAt!.toISOString());
  expect(/leaseOwner|leaseExpiresAt|requestKey|configHash|activeKey|cursorChunkId|errorCode/.test(JSON.stringify(status.items))).toBe(false);
  await expect(jobRow).toContainText("构建失败");
  await expect(jobRow).toContainText(failureMessage);
  await captureUser("user-index-failed-after-reload.png");
  results.userFailurePersistsAfterReload = true;
  await page.close();

  adminContext = await browser.newContext({ baseURL: EXPORT_BASE_URL, viewport: { width: 1280, height: 900 },
    locale: "zh-CN", storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });
  await restrictNetwork(adminContext, blocked);
  const adminPage = await adminContext.newPage();
  adminPage.on("pageerror", () => { pageErrors += 1; });
  await loginExportAccount(adminPage, admin);
  const applyFilters = async () => {
    await expect(adminPage.getByRole("heading", { name: "操作审计", exact: true })).toBeVisible();
    await adminPage.getByRole("combobox", { name: "操作者角色", exact: true }).selectOption("system");
    await adminPage.getByRole("textbox", { name: "操作名称", exact: true }).fill(auditFilters.action);
    return filteredAudit(adminPage,
      () => adminPage.getByRole("textbox", { name: "目标类型", exact: true }).fill(auditFilters.targetType));
  };
  const assertAudit = async (listed: AuditList) => {
    expectPrivateAbsent(listed, f, accounts);
    expect(listed.total).toBe(1);
    expect(JSON.stringify(listed.items)).toBe(JSON.stringify(JSON.parse(JSON.stringify(emitted))));
    const rows = adminPage.locator(".admin-audit-results tbody tr");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("系统 · 系统");
    await expect(rows.first()).toContainText(auditFilters.action);
    await expect(rows.first()).toContainText(`research_index · ${jobId}`);
    await expect(rows.first()).toContainText("失败");
  };
  await adminPage.goto("/admin/audit");
  await assertAudit(await applyFilters());
  await assertAudit(await filteredAudit(adminPage,
    () => adminPage.getByRole("button", { name: "刷新结果", exact: true }).click()));
  await adminPage.reload();
  await assertAudit(await applyFilters());
  results.adminFilteredAuditPersistsAfterReload = true;
  results.adminIndependentContext = true;

  const pendingCsv = adminPage.waitForResponse((response) => Boolean(procedureInput(response.request(), "audit.export")));
  const pendingDownload = adminPage.waitForEvent("download");
  await adminPage.getByRole("button", { name: "导出 CSV", exact: true }).click();
  const exportResponse = await pendingCsv;
  expect(procedureInput(exportResponse.request(), "audit.export")).toEqual(auditFilters);
  const csv = await readExportResponse<string>(exportResponse, "audit.export");
  expectPrivateAbsent(csv, f, accounts);
  expect(csv.charCodeAt(0)).toBe(0xFEFF);
  const rows = parseCsv(csv, { strictColumns: true });
  expect(rows.length).toBe(1);
  const exportedAt = rows[0]!["导出时间"]!;
  expect(Number.isFinite(Date.parse(exportedAt))).toBe(true);
  expect(rows).toEqual([{
    "时间": audit.createdAt.toISOString(), "操作者": "系统", "角色": "system",
    "操作": auditFilters.action, "目标类型": "research_index", "目标标识": String(jobId),
    "结果": "failure", "请求标识": "", "原因": "max_attempts", "导出时间": exportedAt
  }]);
  const download = await pendingDownload;
  expect(download.suggestedFilename()).toBe("audit-log.csv");
  expect(await download.failure()).toBeNull();
  const downloadedPath = await download.path();
  expect(downloadedPath).not.toBeNull();
  const downloaded = await readFile(downloadedPath!);
  expect(downloaded.equals(Buffer.from(csv))).toBe(true);
  // Persist the actual download only after the complete fixture and privacy reconciliation.
  await download.saveAs(resolve(evidenceDir, "fixture-index-failed-audit.csv"));
  await download.delete();
  results.csvRows = rows.length;
  results.csvSha256 = sha256(downloaded);
  results.csvMatchesDatabase = true;
  const [exportAuditCount] = await db.select({ value: count() }).from(schema.auditLogs).where(and(
    eq(schema.auditLogs.actorId, admin.id), eq(schema.auditLogs.action, "audit.export"), eq(schema.auditLogs.outcome, "success")));
  expect(exportAuditCount!.value).toBe(1);
  results.actualExportAuditRows = exportAuditCount!.value;
  const adminScreenshot = resolve(evidenceDir, "admin-index-failed-filtered.png");
  await adminPage.locator(".admin-audit-panel").screenshot({ path: adminScreenshot, animations: "disabled" });
  results.adminScreenshotSha256 = sha256(await readFile(adminScreenshot));
  expect(await readJob()).toEqual(terminal);
  expect(await readAudits()).toEqual(emitted);
  const [embeddings] = await db.select({ value: count() }).from(schema.researchChunkEmbeddings)
    .where(eq(schema.researchChunkEmbeddings.projectId, f.projectId));
  expect(embeddings!.value).toBe(0);
  expect(blocked).toEqual({ browser: 0, worker: 0 });
  expect(pageErrors).toBe(0);
  results.completedBusinessAssertions = true;

  async function captureUser(name: string) {
    await indexes.scrollIntoViewIfNeeded();
    await page.evaluate(async () => { await document.fonts.ready; });
    const path = resolve(evidenceDir, name);
    await indexes.screenshot({ path, animations: "disabled", mask: [jobRow.locator("div > p").first()] });
    results[`${name}Sha256`] = sha256(await readFile(path));
  }

  async function cleanup() {
    const errors: unknown[] = [];
    const attempt = async (action: () => Promise<unknown>) => {
      try { await action(); } catch (error) { errors.push(error); }
    };
    await attempt(() => context.close());
    if (adminContext) await attempt(() => adminContext!.close());
    // System audits have no actor ID; remove only this fixture's target before its project.
    if (jobId !== undefined) await attempt(() => db.delete(schema.auditLogs).where(ownedSystemAudit()));
    if (fixture) await attempt(() => removeResearchSearchFixture(database, fixture!));
    await attempt(() => removeExportAccounts(database, accounts));
    const ids = [...accounts.map((account) => account.id), ...(fixture ? [fixture.account.id] : [])];
    if (ids.length) await attempt(async () => {
      const [users] = await db.select({ value: count() }).from(schema.users).where(inArray(schema.users.id, ids));
      const [audits] = await db.select({ value: count() }).from(schema.auditLogs).where(inArray(schema.auditLogs.actorId, ids));
      results.remainingOwnedUsers = users!.value;
      results.remainingOwnedActorAudits = audits!.value;
      expect(users!.value).toBe(0);
      expect(audits!.value).toBe(0);
    });
    if (fixture) await attempt(async () => {
      const [projects] = await db.select({ value: count() }).from(schema.researchProjects)
        .where(eq(schema.researchProjects.id, fixture!.projectId));
      const [jobs] = await db.select({ value: count() }).from(schema.researchIndexJobs)
        .where(eq(schema.researchIndexJobs.projectId, fixture!.projectId));
      const [objects] = await db.select({ value: count() }).from(schema.researchSourceObjects)
        .where(eq(schema.researchSourceObjects.projectId, fixture!.projectId));
      results.remainingOwnedProjects = projects!.value;
      results.remainingOwnedIndexJobs = jobs!.value;
      results.remainingOwnedObjects = objects!.value;
      expect([projects!.value, jobs!.value, objects!.value]).toEqual([0, 0, 0]);
    });
    if (jobId !== undefined) await attempt(async () => {
      const [audits] = await db.select({ value: count() }).from(schema.auditLogs).where(ownedSystemAudit());
      results.remainingOwnedSystemAudits = audits!.value;
      expect(audits!.value).toBe(0);
    });
    await attempt(() => database.pool.end());
    if (backendDatabase) await attempt(() => backendDatabase!.pool.end());
    globalThis.fetch = originalFetch;
    if (previousObjectDir === undefined) delete process.env.RESEARCH_OBJECT_STORE_DIR;
    else process.env.RESEARCH_OBJECT_STORE_DIR = previousObjectDir;
    if (objectDir) await attempt(async () => {
      await rm(objectDir!, { recursive: true, force: true });
      const exists = await stat(objectDir!).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      expect(exists).toBe(false);
      results.temporaryObjectDirectoryRemoved = true;
    });
    results.blockedBrowserRequests = blocked.browser;
    results.blockedWorkerFetchCalls = blocked.worker;
    results.pageErrors = pageErrors;
    results.cleanupErrors = errors.length;
    results.cleanupPassed = errors.length === 0;
    results.status = testInfo.status === "passed" && !errors.length ? "passed" : "failed";
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(resolve(evidenceDir, `result-${results.status}.json`), `${JSON.stringify(results, null, 2)}\n`);
    if (errors.length) throw new AggregateError(errors, "Q47 fixture cleanup failed; raw details stay in tmp output");
  }
});
