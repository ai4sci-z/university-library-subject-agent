import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, inArray } from "drizzle-orm";
import { parseCsv } from "../../backend/src/lib/csv-parser.js";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  procedureInput, readExportResponse, type ExportAccount
} from "./helpers/export-loop";

type Outputs = inferRouterOutputs<AppRouter>;
type AuditList = Outputs["audit"]["list"];
type ExportResult = Outputs["researchWordArtifacts"]["createExport"];
const evidenceDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../qa/evidence/word-audit-20260917");
const filters = { action: "research_word.export_", targetType: "research_word_job" };
const privateTitle = "WORD_AUDIT_BROWSER_PRIVATE_TITLE";
const privateBody = "WORD_AUDIT_BROWSER_PRIVATE_BODY";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

// Discovery never imports the backend environment, logs in, or opens a database.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.skip(process.env.WORD_AUDIT_BROWSER_SLOT !== "authorized", "Word audit browser slot must be explicitly authorized");
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, viewport: { width: 1280, height: 900 }, locale: "zh-CN",
  storageState: { cookies: [], origins: [] }, serviceWorkers: "block", trace: "off", video: "off",
  screenshot: "off", actionTimeout: 15_000, navigationTimeout: 20_000 });

let cleanupAfterTest: (() => Promise<void>) | undefined;
test.afterEach(async ({}, testInfo) => {
  testInfo.setTimeout(45_000);
  try { await cleanupAfterTest?.(); }
  finally { cleanupAfterTest = undefined; }
});

async function restrictNetwork(context: BrowserContext, blocked: { browser: number }) {
  const allowed = new Set([EXPORT_BASE_URL, EXPORT_API_ORIGIN]);
  await context.route(url => !allowed.has(url.origin), async route => {
    blocked.browser += 1;
    await route.abort("blockedbyclient");
  });
  await context.routeWebSocket(url => !allowed.has(url.origin.replace(/^ws/, "http")), socket => {
    blocked.browser += 1;
    socket.close();
  });
}

function privateAbsent(value: unknown, accounts: ExportAccount[]) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  for (const sentinel of [privateTitle, privateBody, ...accounts.flatMap(account => [account.username, account.password])]) {
    expect(serialized.includes(sentinel), "Audit evidence must not contain private fixture material").toBe(false);
  }
  expect(/filename|objectKey|storageKey|contentHash|inputHash|requestKey|apiKey|sha256\//i.test(serialized)).toBe(false);
}

async function filteredAudit(page: Page, action: () => Promise<unknown>) {
  const pending = page.waitForResponse(response => {
    const input = procedureInput(response.request(), "audit.list");
    return input?.action === filters.action && input?.targetType === filters.targetType && input?.page === 1;
  });
  await action();
  return readExportResponse<AuditList>(await pending, "audit.list");
}

test("Q51 Word request, failure, retry and cancellation reconcile with admin audit and actual CSV", async ({ page, context, browser }) => {
  test.setTimeout(120_000);
  const database = await openExportDatabase();
  const { db, schema } = database;
  let accounts: ExportAccount[] = [];
  let projectId: number | undefined;
  let manuscriptId: number | undefined;
  let jobId: number | undefined;
  let adminContext: BrowserContext | undefined;
  let backendDatabase: typeof import("../../backend/src/db/client") | undefined;
  const oldFetch = globalThis.fetch;
  const oldEnvironment = new Map<string, string | undefined>();
  const blocked = { browser: 0, worker: 0 };
  let pageErrors = 0;
  const result: Record<string, boolean | number | string> = {
    mockedApiResponses: 0, browserCases: 1, objectReads: 0, objectWrites: 0,
    syntheticRunningState: true, realStoreFailureTransition: true
  };
  cleanupAfterTest = cleanup;
  page.on("pageerror", () => { pageErrors += 1; });
  await mkdir(evidenceDir, { recursive: true });
  await restrictNetwork(context, blocked);
  // Claiming the global queue could touch another test. This scenario transitions only its own job ID.
  globalThis.fetch = async () => { blocked.worker += 1; throw new Error("Word audit forbids upstream HTTP"); };
  for (const [key, value] of Object.entries({ RESEARCH_OBJECT_STORE_DIR: `/tmp/word-audit-browser-unused-${randomUUID()}`,
    LLM_API_KEY: "", LLM_BASE_URL: "", OPENAI_API_KEY: "", OPENAI_BASE_URL: "", DEEPSEEK_API_KEY: "",
    DEEPSEEK_BASE_URL: "", SILICONFLOW_API_KEY: "", SILICONFLOW_BASE_URL: "", CUSTOM_LLM_API_KEY: "",
    CUSTOM_LLM_BASE_URL: "", REDIS_URL: "", WEB_SEARCH_ENDPOINT: "" })) {
    oldEnvironment.set(key, process.env[key]);
    process.env[key] = value;
  }
  const auditScope = () => and(eq(schema.auditLogs.targetType, filters.targetType),
    eq(schema.auditLogs.targetId, String(jobId)));
  const readAudits = () => db.select().from(schema.auditLogs).where(auditScope()).orderBy(schema.auditLogs.id);
  const readJob = async () => (await db.select().from(schema.researchWordJobs)
    .where(eq(schema.researchWordJobs.id, jobId!)))[0]!;
  const baseline = await db.select({ id: schema.auditLogs.id }).from(schema.auditLogs)
    .where(eq(schema.auditLogs.targetType, filters.targetType));
  expect(baseline, "Browser audit filters must be fixture-only; never delete unrelated audits").toEqual([]);
  accounts = await createExportAccounts(database, `word-audit-${randomUUID()}`);
  const owner = accounts.find(account => account.role === "user")!;
  const admin = accounts.find(account => account.role === "admin")!;
  const [project] = await db.insert(schema.researchProjects).values({ ownerId: owner.id, title: privateTitle });
  projectId = Number(project.insertId);
  await db.insert(schema.projectMembers).values({ projectId, userId: owner.id, role: "owner" });
  const [manuscript] = await db.insert(schema.researchManuscripts).values({ projectId, title: privateTitle, createdBy: owner.id });
  manuscriptId = Number(manuscript.insertId);
  const sectionsLib = await import("../../backend/src/lib/manuscript-sections");
  const sections = sectionsLib.normalizeManuscriptSections([{ heading: "Body", level: 1, content: privateBody }]);
  const [revision] = await db.insert(schema.manuscriptRevisions).values({ projectId, manuscriptId, revisionNo: 1,
    contentHash: sectionsLib.manuscriptContentHash(sections), idempotencyKey: randomUUID(), createdBy: owner.id });
  const revisionId = Number(revision.insertId);
  await db.insert(schema.manuscriptSections).values(sections.map(section => ({ ...section, projectId: projectId!, manuscriptId: manuscriptId!, revisionId })));
  await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId }).where(eq(schema.researchManuscripts.id, manuscriptId));

  await loginExportAccount(page, owner);
  await page.goto(`/research/${projectId}`);
  const panel = page.getByRole("region", { name: "Word 产物与 DOCX 往返", exact: true });
  await panel.scrollIntoViewIfNeeded();
  const createdResponse = page.waitForResponse(response => Boolean(procedureInput(response.request(), "researchWordArtifacts.createExport")));
  await panel.getByRole("button", { name: "导出 v1 为 DOCX", exact: true }).click();
  const created = await readExportResponse<ExportResult>(await createdResponse, "researchWordArtifacts.createExport");
  expect(created).toMatchObject({ idempotent: false, reused: false });
  const [initial] = await db.select().from(schema.researchWordJobs).where(and(
    eq(schema.researchWordJobs.projectId, projectId), eq(schema.researchWordJobs.publicId, created.item.publicId)));
  expect(initial).toBeDefined();
  jobId = initial!.id;
  expect(initial!.status).toBe("queued");
  const jobCard = panel.getByTestId(`word-job-${created.item.publicId}`);
  await expect(jobCard).toContainText("等待处理");
  expect((await readAudits()).map(row => row.action)).toEqual(["research_word.export_requested"]);
  const reuseResponse = page.waitForResponse(response => Boolean(procedureInput(response.request(), "researchWordArtifacts.createExport")));
  await panel.getByRole("button", { name: "导出 v1 为 DOCX", exact: true }).click();
  expect(await readExportResponse<ExportResult>(await reuseResponse, "researchWordArtifacts.createExport"))
    .toMatchObject({ reused: true, item: { publicId: initial!.publicId } });
  expect((await readAudits()).length).toBe(1);

  backendDatabase = await import("../../backend/src/db/client");
  const store = await import("../../backend/src/lib/research-word-store");
  await db.update(schema.researchWordJobs).set({ status: "running", attempt: initial!.maxAttempts,
    leaseOwner: "word-audit-browser-fixture", leaseExpiresAt: new Date(Date.now() + 60_000),
    startedAt: new Date(), version: initial!.version + 1 }).where(eq(schema.researchWordJobs.id, jobId));
  expect(await store.failWordJob({ jobId, owner: "word-audit-browser-fixture", errorCode: "max_attempts", retryable: false })).toBe("failed");
  // Explicit reload proves persisted state even when polling stops for an empty queued set.
  await page.reload();
  await expect(jobCard).toContainText("Word 处理失败，未发布任何产物版本");
  await expect(jobCard.getByRole("button", { name: "重试作业", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "下载 DOCX", exact: true })).toHaveCount(0);
  await jobCard.screenshot({ path: resolve(evidenceDir, "word-failed.png"), animations: "disabled" });
  const retryResponse = page.waitForResponse(response => Boolean(procedureInput(response.request(), "researchWordArtifacts.retry")));
  await jobCard.getByRole("button", { name: "重试作业", exact: true }).click();
  await readExportResponse(await retryResponse, "researchWordArtifacts.retry");
  expect(await readJob()).toMatchObject({ status: "queued", attempt: 0 });
  await expect(jobCard).toContainText("等待处理");
  const cancelResponse = page.waitForResponse(response => Boolean(procedureInput(response.request(), "researchWordArtifacts.cancel")));
  await jobCard.getByRole("button", { name: "取消作业", exact: true }).click();
  await readExportResponse(await cancelResponse, "researchWordArtifacts.cancel");
  expect((await readJob()).status).toBe("cancelled");
  await page.reload();
  await expect(jobCard).toContainText("已取消");
  await expect(jobCard.getByRole("button", { name: "取消作业", exact: true })).toHaveCount(0);
  const emitted = await readAudits();
  expect(emitted.map(row => row.action)).toEqual(["research_word.export_requested", "research_word.export_failed",
    "research_word.export_retried", "research_word.export_cancelled"]);
  expect(emitted.map(row => row.actorRole)).toEqual(["user", "system", "user", "user"]);
  expect(emitted.map(row => row.outcome)).toEqual(["success", "failure", "success", "success"]);
  expect(emitted[1]!.reason).toBe("max_attempts");
  expect((emitted[2]!.afterValue as { attempt: number }).attempt).toBe(0);
  privateAbsent(emitted, accounts);
  result.businessAuditRows = emitted.length;
  result.reuseHasNoDuplicateAudit = true;
  result.cancelledPersistsAfterReload = true;

  adminContext = await browser.newContext({ baseURL: EXPORT_BASE_URL, viewport: { width: 1280, height: 900 },
    locale: "zh-CN", storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });
  await restrictNetwork(adminContext, blocked);
  const adminPage = await adminContext.newPage();
  adminPage.on("pageerror", () => { pageErrors += 1; });
  await loginExportAccount(adminPage, admin);
  const applyFilters = async () => {
    await adminPage.getByRole("textbox", { name: "操作名称", exact: true }).fill(filters.action);
    return filteredAudit(adminPage, () => adminPage.getByRole("textbox", { name: "目标类型", exact: true }).fill(filters.targetType));
  };
  const assertListed = async (listed: AuditList) => {
    privateAbsent(listed, accounts);
    expect(listed.total).toBe(4);
    expect(listed.items.map(row => row.id).sort((a, b) => a - b)).toEqual(emitted.map(row => row.id));
    expect(JSON.parse(JSON.stringify(listed.items)).sort((a: { id: number }, b: { id: number }) => a.id - b.id))
      .toEqual(JSON.parse(JSON.stringify(emitted)));
    await expect(adminPage.locator(".admin-audit-results tbody tr")).toHaveCount(4);
  };
  await adminPage.goto("/admin/audit");
  await assertListed(await applyFilters());
  await assertListed(await filteredAudit(adminPage, () => adminPage.getByRole("button", { name: "刷新结果", exact: true }).click()));
  await adminPage.reload();
  await assertListed(await applyFilters());
  const pendingCsv = adminPage.waitForResponse(response => Boolean(procedureInput(response.request(), "audit.export")));
  const pendingDownload = adminPage.waitForEvent("download");
  await adminPage.getByRole("button", { name: "导出 CSV", exact: true }).click();
  const response = await pendingCsv;
  expect(procedureInput(response.request(), "audit.export")).toEqual(filters);
  const csv = await readExportResponse<string>(response, "audit.export");
  privateAbsent(csv, accounts);
  const rows = parseCsv(csv, { strictColumns: true });
  expect(rows.length).toBe(4);
  for (const row of rows) {
    const audit = emitted.find(item => item.action === row["操作"]);
    expect(audit).toBeDefined();
    expect(row).toMatchObject({ "时间": audit!.createdAt.toISOString(), "角色": audit!.actorRole,
      "操作者": audit!.actorId === null ? "系统" : String(audit!.actorId), "目标类型": filters.targetType,
      "目标标识": String(jobId), "结果": audit!.outcome, "请求标识": audit!.requestId ?? "", "原因": audit!.reason ?? "" });
  }
  const download = await pendingDownload;
  expect(download.suggestedFilename()).toBe("audit-log.csv");
  expect(await download.failure()).toBeNull();
  const downloaded = await readFile((await download.path())!);
  expect(downloaded.equals(Buffer.from(csv))).toBe(true);
  await download.saveAs(resolve(evidenceDir, "word-audit.csv"));
  await download.delete();
  await adminPage.locator(".admin-audit-panel").screenshot({ path: resolve(evidenceDir, "admin-word-audit.png"), animations: "disabled" });
  result.csvRows = rows.length;
  result.csvSha256 = hash(downloaded);
  result.csvMatchesDatabase = true;
  result.adminIndependentContext = true;
  result.adminRefreshAndReloadPreservedRows = true;
  const exportAudits = await db.select({ id: schema.auditLogs.id }).from(schema.auditLogs).where(and(
    eq(schema.auditLogs.actorId, admin.id), eq(schema.auditLogs.action, "audit.export"),
    eq(schema.auditLogs.outcome, "success")));
  expect(exportAudits.length).toBe(1);
  result.actualExportAuditRows = exportAudits.length;
  expect(await readAudits()).toEqual(emitted);
  expect(await db.select({ id: schema.researchWordArtifactVersions.id }).from(schema.researchWordArtifactVersions)
    .where(eq(schema.researchWordArtifactVersions.projectId, projectId))).toEqual([]);
  result.readyWordVersions = 0;
  expect(blocked).toEqual({ browser: 0, worker: 0 });
  expect(pageErrors).toBe(0);
  result.businessAssertionsComplete = true;

  async function cleanup() {
    const errors: unknown[] = [];
    const attempt = async (action: () => Promise<unknown>) => {
      try { await action(); } catch (error) { errors.push(error); }
    };
    await attempt(() => context.close());
    if (adminContext) await attempt(() => adminContext!.close());
    if (jobId !== undefined) await attempt(() => db.delete(schema.auditLogs).where(auditScope()));
    if (projectId !== undefined) {
      await attempt(() => db.update(schema.researchManuscripts).set({ currentRevisionId: null })
        .where(eq(schema.researchManuscripts.projectId, projectId!)));
      for (const table of [schema.researchWordArtifactVersions, schema.researchWordJobs, schema.researchWordArtifacts,
        schema.manuscriptSections, schema.manuscriptRevisions, schema.researchManuscripts, schema.projectMembers]) {
        await attempt(() => db.delete(table).where(eq(table.projectId, projectId!)));
      }
      await attempt(() => db.delete(schema.researchProjects).where(eq(schema.researchProjects.id, projectId!)));
      await attempt(async () => {
        for (const table of [schema.researchWordArtifactVersions, schema.researchWordJobs, schema.researchWordArtifacts,
          schema.manuscriptSections, schema.manuscriptRevisions, schema.researchManuscripts, schema.projectMembers]) {
          expect(await db.select({ id: table.id }).from(table).where(eq(table.projectId, projectId!))).toEqual([]);
        }
        expect(await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
          .where(eq(schema.researchProjects.id, projectId!))).toEqual([]);
        result.remainingProjectRows = 0;
      });
    }
    await attempt(() => removeExportAccounts(database, accounts));
    if (jobId !== undefined) await attempt(async () => { expect(await readAudits()).toEqual([]); result.remainingTargetAudits = 0; });
    if (accounts.length) await attempt(async () => {
      expect(await db.select({ id: schema.users.id }).from(schema.users)
        .where(inArray(schema.users.id, accounts.map(account => account.id)))).toEqual([]);
      result.remainingUsers = 0;
    });
    if (backendDatabase) await attempt(() => backendDatabase!.pool.end());
    await attempt(() => database.pool.end());
    globalThis.fetch = oldFetch;
    for (const [key, value] of oldEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    result.browserBlockedRequests = blocked.browser;
    result.workerBlockedRequests = blocked.worker;
    result.pageErrors = pageErrors;
    result.cleanupErrors = errors.length;
    await writeFile(resolve(evidenceDir, "browser-reconciliation.json"), `${JSON.stringify(result, null, 2)}\n`);
    if (errors.length) throw new AggregateError(errors, "Word audit browser fixture cleanup failed");
  }
});
