import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, inArray } from "drizzle-orm";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  procedureInput, readExportResponse, browserExportQuery, exportSuccess, type ExportAccount
} from "./helpers/export-loop";

type Outputs = inferRouterOutputs<AppRouter>;
type Created = Outputs["researchWordArtifacts"]["createExport"];
type Job = Created["item"];
type AuditList = Outputs["audit"]["list"];
type MutationReply = { status: number; code?: string; data?: { item: Job; idempotent?: boolean; reused?: boolean } };
const evidenceDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../qa/evidence/word-concurrency-browser-20260917");
const filters = { action: "research_word.export_", targetType: "research_word_job" };
const syntheticTitle = "Word concurrency synthetic manuscript";
const syntheticBody = "Synthetic fixture body for Word cancellation and retry. No real user material.";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const modes = [
  { name: "desktop1280", viewport: { width: 1280, height: 900 }, hasTouch: false, isMobile: false },
  { name: "touch390", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
] as const;

// Test discovery cannot import backend configuration, connect to MySQL, or open a browser session.
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.skip(process.env.WORD_CONCURRENCY_BROWSER_SLOT !== "authorized", "Explicit 5190/8790 Word concurrency browser slot required");
test.describe.configure({ mode: "serial", retries: 0 });
test.use({ trace: "off", video: "off", screenshot: "off" });

let backend: typeof import("../../backend/src/db/client") | undefined;
let store: typeof import("../../backend/src/lib/research-word-store");
let oldFetch: typeof globalThis.fetch;
let blockedWorkerRequests = 0;
const oldEnvironment = new Map<string, string | undefined>();

test.beforeAll(async () => {
  expect(exportEnvironmentEnabled).toBe(true);
  oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { blockedWorkerRequests += 1; throw new Error("Word concurrency fixture forbids upstream HTTP"); };
  for (const [key, value] of Object.entries({
    RESEARCH_OBJECT_STORE_DIR: `/tmp/word-concurrency-unused-${randomUUID()}`,
    LLM_API_KEY: "", LLM_BASE_URL: "", LLM_EMBED_MODEL: "", RESEARCH_EMBED_MODEL: "",
    OPENAI_API_KEY: "", OPENAI_BASE_URL: "", DEEPSEEK_API_KEY: "", DEEPSEEK_BASE_URL: "",
    CLAUDE_API_KEY: "", SILICONFLOW_API_KEY: "", SILICONFLOW_BASE_URL: "",
    CUSTOM_LLM_API_KEY: "", CUSTOM_LLM_BASE_URL: "", CUSTOM_LLM_MODEL: "", REDIS_URL: "", WEB_SEARCH_ENDPOINT: ""
  })) {
    oldEnvironment.set(key, process.env[key]);
    process.env[key] = value;
  }
  backend = await import("../../backend/src/db/client");
  store = await import("../../backend/src/lib/research-word-store");
});

test.afterAll(async () => {
  try { await backend?.pool.end(); }
  finally {
    if (oldFetch) globalThis.fetch = oldFetch;
    for (const [key, value] of oldEnvironment) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

async function mutations(page: Page, procedure: string, input: Record<string, unknown>, count = 1): Promise<MutationReply[]> {
  expect(new URL(page.url()).origin).toBe(EXPORT_BASE_URL);
  return page.evaluate(async ({ origin, procedure, input, count }) => {
    const token = sessionStorage.getItem("library-subject-agent-token") ?? localStorage.getItem("library-subject-agent-token");
    // These are actual HTTP requests released together; no route fulfills or synthetic responses.
    return Promise.all(Array.from({ length: count }, async () => {
      const response = await fetch(`${origin}/trpc/${procedure}`, {
        method: "POST", credentials: "include", redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {}) },
        body: JSON.stringify(input)
      });
      const envelope = await response.json();
      return { status: response.status, code: envelope.error?.data?.code, data: envelope.result?.data };
    }));
  }, { origin: EXPORT_API_ORIGIN, procedure, input, count });
}

for (const mode of modes) {
  test(`Q54 real Word cancellation, stale commands and retry persistence ${mode.name}`, async ({ browser }) => {
    test.setTimeout(100_000);
    const database = await openExportDatabase();
    const { db, schema } = database;
    const projects: number[] = [];
    const jobs: number[] = [];
    let accounts: ExportAccount[] = [];
    const contexts: BrowserContext[] = [];
    const screenshots: Array<{ file: string; sha256: string }> = [];
    let pageErrors = 0;
    let externalRequests = 0;
    const workerRequestsBefore = blockedWorkerRequests;
    const facts: Record<string, unknown> = {
      mode: mode.name, realApiAndDatabase: true, mockedBrowserResponses: 0,
      syntheticRunningFixture: true, storeTransitionsReal: true,
      objectReads: 0, objectWrites: 0, documentRenderingRun: false,
      sqlLockInterleavingProvenHere: false, successfulPublicationProvenHere: false
    };
    const activate = (button: Locator) => mode.hasTouch ? button.tap() : button.click();
    const jobScope = () => and(eq(schema.auditLogs.targetType, filters.targetType), inArray(schema.auditLogs.targetId, jobs.map(String)));
    const audits = () => db.select().from(schema.auditLogs).where(jobScope()).orderBy(schema.auditLogs.id);
    const readJob = async (id: number) => {
      const [job] = await db.select().from(schema.researchWordJobs).where(eq(schema.researchWordJobs.id, id));
      expect(job).toBeDefined();
      return job!;
    };
    const openPage = async (account: ExportAccount) => {
      const context = await browser.newContext({ baseURL: EXPORT_BASE_URL, viewport: mode.viewport,
        hasTouch: mode.hasTouch, isMobile: mode.isMobile, locale: "zh-CN", serviceWorkers: "block",
        storageState: { cookies: [], origins: [] } });
      contexts.push(context);
      context.setDefaultTimeout(10_000);
      context.setDefaultNavigationTimeout(15_000);
      await context.route(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async route => {
        externalRequests += 1;
        await route.abort("blockedbyclient");
      });
      await context.routeWebSocket(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin.replace(/^ws/, "http")), socket => {
        externalRequests += 1;
        socket.close();
      });
      const page = await context.newPage();
      page.on("pageerror", () => { pageErrors += 1; });
      await loginExportAccount(page, account);
      return page;
    };
    const capture = async (page: Page, region: Locator, name: string) => {
      await page.evaluate(async () => { await document.fonts.ready; });
      await region.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      const geometry = await region.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        return { width: bounds.width, withinViewport: bounds.left >= -1 && bounds.right <= innerWidth + 1,
          controlsFit: Array.from(element.querySelectorAll("button")).every(button => {
            const rect = button.getBoundingClientRect();
            return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
          }) };
      });
      expect(geometry.withinViewport && geometry.controlsFit).toBe(true);
      const file = `${mode.name}-${name}.png`;
      if (name === "admin-audit") {
        // A tall locator capture can place the real sticky header over the middle
        // of the stitched image. Capture from the actual page top without hiding UI.
        await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
        await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
        await page.screenshot({ path: resolve(evidenceDir, file), fullPage: true, animations: "disabled" });
      } else await region.screenshot({ path: resolve(evidenceDir, file), animations: "disabled" });
      screenshots.push({ file, sha256: hash(await readFile(resolve(evidenceDir, file))) });
    };
    try {
      await mkdir(evidenceDir, { recursive: true });
      // A dedicated slot is required: this avoids confusing unrelated audit rows with fixture evidence.
      expect(await db.select({ id: schema.auditLogs.id }).from(schema.auditLogs)
        .where(eq(schema.auditLogs.targetType, filters.targetType)), "Word slot must have no unrelated Word audits").toEqual([]);
      accounts = await createExportAccounts(database, `word-cas-${randomUUID()}`);
      const owner = accounts.find(account => account.role === "user")!;
      const admin = accounts.find(account => account.role === "admin")!;
      const page = await openPage(owner);
      const sectionsLib = await import("../../backend/src/lib/manuscript-sections");
      const panel = page.getByRole("region", { name: "Word 产物与 DOCX 往返", exact: true });

      const createJob = async (label: string) => {
        const [project] = await db.insert(schema.researchProjects).values({ ownerId: owner.id, title: `${syntheticTitle} ${label}` });
        const projectId = Number(project.insertId);
        projects.push(projectId);
        await db.insert(schema.projectMembers).values({ projectId, userId: owner.id, role: "owner" });
        const [manuscript] = await db.insert(schema.researchManuscripts).values({ projectId, title: syntheticTitle, createdBy: owner.id });
        const manuscriptId = Number(manuscript.insertId);
        const sections = sectionsLib.normalizeManuscriptSections([{ heading: "Body", level: 1, content: syntheticBody }]);
        const [revision] = await db.insert(schema.manuscriptRevisions).values({ projectId, manuscriptId, revisionNo: 1,
          contentHash: sectionsLib.manuscriptContentHash(sections), idempotencyKey: randomUUID(), createdBy: owner.id });
        const revisionId = Number(revision.insertId);
        await db.insert(schema.manuscriptSections).values(sections.map(section => ({ ...section, projectId, manuscriptId, revisionId })));
        await db.update(schema.researchManuscripts).set({ currentRevisionId: revisionId }).where(eq(schema.researchManuscripts.id, manuscriptId));
        await page.goto(`/research/${projectId}`);
        await panel.scrollIntoViewIfNeeded();
        const pending = page.waitForResponse(response => Boolean(procedureInput(response.request(), "researchWordArtifacts.createExport")));
        await activate(panel.getByRole("button", { name: "导出 v1 为 DOCX", exact: true }));
        const response = await pending;
        const created = await readExportResponse<Created>(response, "researchWordArtifacts.createExport");
        expect(created).toMatchObject({ idempotent: false, reused: false, item: { status: "queued" } });
        const [row] = await db.select().from(schema.researchWordJobs).where(and(
          eq(schema.researchWordJobs.projectId, projectId), eq(schema.researchWordJobs.publicId, created.item.publicId)));
        expect(row).toBeDefined();
        jobs.push(row!.id);
        const card = panel.getByTestId(`word-job-${created.item.publicId}`);
        await expect(card).toContainText("等待处理");
        return { row: row!, card, input: procedureInput(response.request(), "researchWordArtifacts.createExport")! };
      };
      const transitionInput = (job: { projectId: number; publicId: string; version: number }) => ({
        projectId: job.projectId, jobPublicId: job.publicId, expectedVersion: job.version
      });
      const clickTransition = async (card: Locator, action: "cancel" | "retry") => {
        const procedure = `researchWordArtifacts.${action}`;
        const pending = page.waitForResponse(response => Boolean(procedureInput(response.request(), procedure)));
        await activate(card.getByRole("button", { name: action === "cancel" ? "取消作业" : "重试作业", exact: true }));
        return readExportResponse<{ item: Job }>(await pending, procedure);
      };
      const assertCancelled = async (id: number, card: Locator) => {
        await page.reload();
        await expect(card).toContainText("已取消");
        await expect(card.getByRole("button")).toHaveCount(0);
        const row = await readJob(id);
        expect(row).toMatchObject({ status: "cancelled", leaseOwner: null, leaseExpiresAt: null });
        expect(exportSuccess(await browserExportQuery<Outputs["researchWordArtifacts"]["byJobId"]>(page,
          "researchWordArtifacts.byJobId", { projectId: row.projectId, jobPublicId: row.publicId })).item)
          .toMatchObject({ status: "cancelled", version: row.version });
        await expect(panel.getByRole("button", { name: "下载 DOCX", exact: true })).toHaveCount(0);
        return row;
      };
      const setRunningFixture = async (id: number, owner: string) => {
        const row = await readJob(id);
        expect(row.status).toBe("queued");
        // Fixture-only SQL sets a known lease; never claim the shared global worker queue.
        await db.update(schema.researchWordJobs).set({ status: "running", attempt: 1,
          leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + 60_000), startedAt: new Date(),
          version: row.version + 1 }).where(and(eq(schema.researchWordJobs.id, id), eq(schema.researchWordJobs.version, row.version)));
        const running = await readJob(id);
        expect(running).toMatchObject({ status: "running", leaseOwner: owner, version: row.version + 1 });
        await page.reload();
        await expect(panel.getByTestId(`word-job-${running.publicId}`)).toContainText("处理中");
        return running;
      };

      const queued = await createJob("queued");
      const replay = await mutations(page, "researchWordArtifacts.createExport", queued.input, 2);
      for (const response of replay) expect(response).toMatchObject({ status: 200, data: {
        idempotent: true, reused: true, item: { publicId: queued.row.publicId, status: "queued" }
      } });
      expect((await audits()).map(row => row.action)).toEqual(["research_word.export_requested"]);
      expect((await clickTransition(queued.card, "cancel")).item.status).toBe("cancelled");
      const cancelledQueued = await assertCancelled(queued.row.id, queued.card);
      const queuedAudits = await audits();
      const duplicateCancels = await mutations(page, "researchWordArtifacts.cancel", transitionInput(queued.row), 2);
      expect(duplicateCancels).toEqual([{ status: 409, code: "CONFLICT", data: undefined }, { status: 409, code: "CONFLICT", data: undefined }]);
      expect(await readJob(queued.row.id)).toEqual(cancelledQueued);
      expect(await audits()).toEqual(queuedAudits);
      await capture(page, queued.card, "queued-cancelled");
      facts.concurrentReplayReplies = replay.map(reply => reply.status);
      facts.concurrentStaleCancelReplies = duplicateCancels.map(reply => reply.status);

      const running = await createJob("running");
      const runningOwner = `browser-controlled-${randomUUID()}`;
      const runningRow = await setRunningFixture(running.row.id, runningOwner);
      await capture(page, running.card, "running");
      expect((await clickTransition(running.card, "cancel")).item.status).toBe("cancelled");
      const cancelledRunning = await assertCancelled(running.row.id, running.card);
      const beforeLateWorker = await audits();
      expect(await store.renewWordJobLease(running.row.id, runningOwner)).toBe(false);
      expect(await store.failWordJob({ jobId: running.row.id, owner: runningOwner,
        errorCode: "max_attempts", retryable: false })).toBe("lease_lost");
      // No DOCX or gate result is invented. This checks the stale lease guard only,
      // not successful publication or the reserved-object race (covered by SQL tests).
      await expect(store.finalizeReservedWordExport({ jobId: running.row.id, owner: runningOwner,
        expectedVersion: runningRow.version, versionId: 0 })).rejects.toMatchObject({ category: "stale" });
      expect(await readJob(running.row.id)).toEqual(cancelledRunning);
      expect(await audits()).toEqual(beforeLateWorker);
      await assertCancelled(running.row.id, running.card);
      await capture(page, running.card, "running-cancelled-late-worker");
      facts.lateWorker = { renew: false, fail: "lease_lost", finalize: "stale", mutationAndAuditDelta: 0 };

      const retry = await createJob("retry");
      const failedOwner = `browser-controlled-${randomUUID()}`;
      await setRunningFixture(retry.row.id, failedOwner);
      expect(await store.failWordJob({ jobId: retry.row.id, owner: failedOwner,
        errorCode: "max_attempts", retryable: false })).toBe("failed");
      await page.reload();
      await expect(retry.card).toContainText("Word 处理失败，未发布任何产物版本");
      await expect(retry.card.getByRole("button", { name: "重试作业", exact: true })).toBeVisible();
      await capture(page, retry.card, "failed");
      const failedRow = await readJob(retry.row.id);
      const retried = await clickTransition(retry.card, "retry");
      expect(retried.item).toMatchObject({ status: "queued", version: failedRow.version + 1, failure: null });
      const queuedAgain = await readJob(retry.row.id);
      expect(queuedAgain).toMatchObject({ status: "queued", attempt: 0, leaseOwner: null, errorCode: null, completedAt: null });
      const beforeStaleRetry = await audits();
      const staleRetries = await mutations(page, "researchWordArtifacts.retry", transitionInput(failedRow), 2);
      expect(staleRetries.map(reply => ({ status: reply.status, code: reply.code })))
        .toEqual([{ status: 409, code: "CONFLICT" }, { status: 409, code: "CONFLICT" }]);
      expect(await store.failWordJob({ jobId: retry.row.id, owner: failedOwner,
        errorCode: "max_attempts", retryable: false })).toBe("lease_lost");
      expect(await readJob(retry.row.id)).toEqual(queuedAgain);
      expect(await audits()).toEqual(beforeStaleRetry);
      await page.reload();
      await expect(retry.card).toContainText("等待处理");
      await expect(retry.card).not.toContainText("Word 处理失败");
      await expect(retry.card.getByRole("button", { name: "重试作业", exact: true })).toHaveCount(0);
      await expect(retry.card.getByRole("button", { name: "取消作业", exact: true })).toBeVisible();
      await capture(page, retry.card, "retried-after-reload");
      await clickTransition(retry.card, "cancel");
      await assertCancelled(retry.row.id, retry.card);
      facts.retryPersistsAfterReload = true;
      facts.concurrentStaleRetryReplies = staleRetries.map(reply => reply.status);

      const emitted = await audits();
      expect(emitted.map(row => row.action)).toEqual([
        "research_word.export_requested", "research_word.export_cancelled",
        "research_word.export_requested", "research_word.export_cancelled",
        "research_word.export_requested", "research_word.export_failed",
        "research_word.export_retried", "research_word.export_cancelled"
      ]);
      for (const row of emitted) {
        const failed = row.action === "research_word.export_failed";
        expect(row.actorId).toBe(failed ? null : owner.id);
        expect(row.actorRole).toBe(failed ? "system" : "user");
        expect(row.outcome).toBe(failed ? "failure" : "success");
      }
      expect(emitted[6]!.afterValue).toMatchObject({ status: "queued", attempt: 0 });
      const serializedAudit = JSON.stringify(emitted);
      for (const forbidden of [syntheticTitle, syntheticBody, ...accounts.flatMap(account => [account.username, account.password])]) {
        expect(serializedAudit.includes(forbidden)).toBe(false);
      }
      expect(serializedAudit).not.toMatch(/filename|objectKey|storageKey|contentHash|inputHash|requestKey|apiKey/i);
      for (const projectId of projects) {
        expect(await db.select({ id: schema.researchWordJobs.id }).from(schema.researchWordJobs)
          .where(eq(schema.researchWordJobs.projectId, projectId))).toHaveLength(1);
        expect(await db.select({ id: schema.researchWordArtifactVersions.id }).from(schema.researchWordArtifactVersions)
          .where(eq(schema.researchWordArtifactVersions.projectId, projectId))).toEqual([]);
      }
      facts.persistedJobCount = jobs.length;
      facts.persistedVersionCount = 0;
      facts.auditEvents = emitted.map(row => ({ action: row.action, actorRole: row.actorRole, outcome: row.outcome }));
      facts.auditRows = emitted.length;
      facts.auditRowsSha256 = hash(serializedAudit);

      const adminPage = await openPage(admin);
      const filterAdmin = async () => {
        await adminPage.getByRole("textbox", { name: "操作名称", exact: true }).fill(filters.action);
        const pending = adminPage.waitForResponse(response => {
          const input = procedureInput(response.request(), "audit.list");
          return input?.action === filters.action && input?.targetType === filters.targetType && input?.page === 1;
        });
        await adminPage.getByRole("textbox", { name: "目标类型", exact: true }).fill(filters.targetType);
        return readExportResponse<AuditList>(await pending, "audit.list");
      };
      const verifyAdmin = async (listed: AuditList) => {
        expect(listed.total).toBe(emitted.length);
        expect(JSON.parse(JSON.stringify(listed.items)).sort((a: { id: number }, b: { id: number }) => a.id - b.id))
          .toEqual(JSON.parse(JSON.stringify(emitted)));
        await expect(adminPage.locator(".admin-audit-results tbody tr")).toHaveCount(emitted.length);
      };
      await adminPage.goto("/admin/audit");
      await verifyAdmin(await filterAdmin());
      await adminPage.reload();
      await verifyAdmin(await filterAdmin());
      await capture(adminPage, adminPage.locator(".admin-audit-panel"), "admin-audit");
      facts.adminRowsMatchDatabaseAfterReload = true;
      expect(pageErrors).toBe(0);
      expect(externalRequests).toBe(0);
      expect(blockedWorkerRequests - workerRequestsBefore).toBe(0);
      facts.businessAssertionsComplete = true;
    } finally {
      const cleanupErrors: unknown[] = [];
      const attempt = async (action: () => Promise<unknown>) => { try { await action(); } catch (error) { cleanupErrors.push(error); } };
      for (const context of contexts) await attempt(() => context.close());
      if (jobs.length) await attempt(() => db.delete(schema.auditLogs).where(jobScope()));
      for (const projectId of projects) {
        await attempt(() => db.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(eq(schema.researchManuscripts.projectId, projectId)));
        for (const table of [schema.researchWordArtifactVersions, schema.researchWordJobs, schema.researchWordArtifacts,
          schema.manuscriptSections, schema.manuscriptRevisions, schema.researchManuscripts, schema.projectMembers]) {
          await attempt(() => db.delete(table).where(eq(table.projectId, projectId)));
          await attempt(async () => { expect(await db.select({ id: table.id }).from(table).where(eq(table.projectId, projectId))).toEqual([]); });
        }
        await attempt(() => db.delete(schema.researchProjects).where(eq(schema.researchProjects.id, projectId)));
        await attempt(async () => { expect(await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
          .where(eq(schema.researchProjects.id, projectId))).toEqual([]); });
      }
      await attempt(() => removeExportAccounts(database, accounts));
      if (jobs.length) await attempt(async () => { expect(await audits()).toEqual([]); });
      await attempt(() => database.pool.end());
      facts.cleanupErrors = cleanupErrors.length;
      facts.fixtureRowsRemoved = cleanupErrors.length === 0;
      facts.pageErrors = pageErrors;
      facts.externalRequests = externalRequests;
      facts.blockedWorkerRequests = blockedWorkerRequests - workerRequestsBefore;
      facts.screenshots = screenshots;
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(resolve(evidenceDir, `${mode.name}-summary.json`), `${JSON.stringify(facts, null, 2)}\n`);
      if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Word concurrency browser fixture cleanup failed");
    }
  });
}
