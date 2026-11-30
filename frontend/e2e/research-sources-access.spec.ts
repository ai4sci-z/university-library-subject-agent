import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { eq, inArray } from "drizzle-orm";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, readExportResponse,
  type ExportAccount, type ExportReply
} from "./helpers/export-loop";

type Outputs = inferRouterOutputs<AppRouter>;
type Fixture = { doi: string; title: string; url: string };
const evidenceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../qa/evidence/sources-access-browser-20260917");
const deniedMessage = "当前项目角色无权执行此操作";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const modes = [
  { name: "desktop1280", viewport: { width: 1280, height: 900 }, hasTouch: false, isMobile: false },
  { name: "touch390", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
] as const;

test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.skip(process.env.SOURCES_ACCESS_BROWSER_SLOT !== "authorized", "Explicit 5190/8790 sources browser slot required");
test.describe.configure({ retries: 0 });
test.use({ trace: "off", video: "off", screenshot: "off" });

async function mutate<T>(page: Page, procedure: string, input: Record<string, unknown>): Promise<ExportReply<T>> {
  expect(new URL(page.url()).origin).toBe(EXPORT_BASE_URL);
  return page.evaluate(async ({ origin, procedure, input }) => {
    const token = sessionStorage.getItem("library-subject-agent-token") ?? localStorage.getItem("library-subject-agent-token");
    const response = await fetch(`${origin}/trpc/${procedure}`, {
      method: "POST", credentials: "include", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {}) },
      body: JSON.stringify(input)
    });
    const envelope = await response.json();
    return { status: response.status, data: envelope.result?.data as T | undefined,
      error: envelope.error ? { code: envelope.error.data?.code, message: envelope.error.message } : undefined };
  }, { origin: EXPORT_API_ORIGIN, procedure, input });
}

for (const mode of modes) {
  test(`Q58 DOI import rechecks revoked access during upstream wait and recovers ${mode.name}`, async ({ browser }, testInfo) => {
    test.setTimeout(80_000);
    const runName = process.env.SOURCES_ACCESS_BROWSER_RUN ?? "local";
    expect(runName).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    const controlRoot = process.env.SOURCES_ACCESS_RUN_DIRECTORY;
    expect(controlRoot, "Private launcher control directory required").toBeTruthy();
    const fixture: Fixture = JSON.parse(await readFile(resolve(controlRoot!, "fixtures.json"), "utf8"))[mode.name];
    expect(fixture.doi).toMatch(/^10\.9999\/q58-[a-z0-9-]+$/);
    expect(new URL(fixture.url).hostname).toBe("example.invalid");
    const barrier = resolve(controlRoot!, mode.name);
    const evidenceDir = resolve(evidenceRoot, runName);
    const database = await openExportDatabase();
    const { db, schema } = database;
    const accounts: ExportAccount[] = [];
    const contexts: BrowserContext[] = [];
    const screenshots: Array<{ file: string; sha256: string }> = [];
    const checks: Record<string, unknown> = {};
    let projectId: number | undefined;
    let pageErrors = 0;
    let externalRequests = 0;
    let businessSequenceComplete = false;
    const activate = (control: Locator) => mode.hasTouch ? control.tap() : control.click();
    const openPage = async (account: ExportAccount) => {
      const context = await browser.newContext({ baseURL: EXPORT_BASE_URL, viewport: mode.viewport,
        hasTouch: mode.hasTouch, isMobile: mode.isMobile, locale: "zh-CN", serviceWorkers: "block",
        storageState: { cookies: [], origins: [] } });
      contexts.push(context);
      context.setDefaultTimeout(10_000);
      context.setDefaultNavigationTimeout(15_000);
      // Reject non-local requests; every product response still comes from the real API.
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
    const snapshot = async () => ({
      sources: await db.select().from(schema.researchSources).where(eq(schema.researchSources.projectId, projectId!)).orderBy(schema.researchSources.id),
      snapshots: await db.select().from(schema.sourceSnapshots).where(eq(schema.sourceSnapshots.projectId, projectId!)).orderBy(schema.sourceSnapshots.id),
      audits: await db.select().from(schema.auditLogs).where(inArray(schema.auditLogs.actorId, accounts.map(account => account.id))).orderBy(schema.auditLogs.id)
    });
    const capture = async (page: Page, region: Locator, name: string) => {
      await page.evaluate(async () => { await document.fonts.ready; });
      await region.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      const file = `${mode.name}-${name}.png`;
      await page.screenshot({ path: resolve(evidenceDir, file), animations: "disabled" });
      screenshots.push({ file, sha256: hash(await readFile(resolve(evidenceDir, file))) });
    };
    try {
      await mkdir(evidenceDir, { recursive: true });
      const ownerAccounts = await createExportAccounts(database, `source-owner-${randomUUID()}`);
      accounts.push(...ownerAccounts);
      const editorAccounts = await createExportAccounts(database, `source-editor-${randomUUID()}`);
      accounts.push(...editorAccounts);
      const owner = ownerAccounts.find(account => account.role === "user")!;
      const editor = editorAccounts.find(account => account.role === "user")!;
      const ownerPage = await openPage(owner);
      const editorPage = await openPage(editor);
      const project = exportSuccess(await mutate<Outputs["researchProjects"]["create"]>(ownerPage,
        "researchProjects.create", { title: "Synthetic DOI import access review" }));
      projectId = project.id;
      const member = exportSuccess(await mutate<Outputs["researchProjects"]["members"]["add"]>(ownerPage,
        "researchProjects.members.add", { projectId, username: editor.username, role: "editor" }));
      const changeRole = async (role: "viewer" | "editor") => {
        expect(exportSuccess(await mutate<Outputs["researchProjects"]["members"]["updateRole"]>(ownerPage,
          "researchProjects.members.updateRole", { projectId, memberId: member.id, role }))).toMatchObject({ id: member.id, role });
        expect(await db.select({ role: schema.projectMembers.role }).from(schema.projectMembers)
          .where(eq(schema.projectMembers.id, member.id))).toEqual([{ role }]);
      };
      await editorPage.goto(`/research/${projectId}`);
      const importer = editorPage.locator("aside").filter({ has: editorPage.getByRole("heading", { name: "导入真实论文元数据", exact: true }) });
      const doiBox = importer.getByRole("textbox", { name: "DOI", exact: true });
      const sourcePanel = editorPage.locator("section").filter({ has: editorPage.getByRole("heading", { name: "学术来源", exact: true }) }).last();
      const sourceCard = sourcePanel.getByRole("article").filter({ has: editorPage.getByRole("heading", { name: fixture.title, exact: true }) });
      await expect(doiBox).toBeEnabled();
      await expect(sourcePanel.getByText("尚无来源。可以从右侧导入一个 DOI。", { exact: true })).toBeVisible();

      await test.step("Real owner revokes a request already waiting on synthetic upstream", async () => {
        await doiBox.fill(fixture.doi);
        await writeFile(resolve(barrier, "armed"), "pending\n", { mode: 0o600, flag: "wx" });
        const pending = editorPage.waitForResponse(response => procedureNames(response).includes("researchSources.importDoi"));
        await activate(importer.getByRole("button", { name: "导入并建立快照", exact: true }));
        await expect.poll(() => readFile(resolve(barrier, "reached"), "utf8").catch(() => ""),
          { timeout: 6000, intervals: [25, 50, 100] }).toBe("pending\n");
        await expect(importer.getByRole("button", { name: "正在获取并校验…", exact: true })).toBeDisabled();
        await changeRole("viewer");
        const before = await snapshot();
        expect(before.sources).toEqual([]);
        expect(before.snapshots).toEqual([]);
        await writeFile(resolve(barrier, "release"), "release\n", { mode: 0o600, flag: "wx" });
        const response = await pending;
        const payload = await response.json();
        const index = procedureNames(response).indexOf("researchSources.importDoi");
        const envelope = Array.isArray(payload) ? payload[index] : payload;
        const after = await snapshot();
        // Capture the actual baseline result before asserting the expected rejection.
        await expect(importer.getByRole("button", { name: "正在获取并校验…", exact: true })).toHaveCount(0);
        const alert = importer.getByRole("alert");
        checks.inflightRevocation = { status: response.status(), code: envelope.error?.data?.code ?? null,
          message: envelope.error?.message ?? null, upstreamBarrierReached: true, ownerDowngradeCommittedBeforeRelease: true,
          inputRetained: await doiBox.inputValue() === fixture.doi, feedbackVisible: await alert.isVisible(),
          sourcesAfter: after.sources.length, snapshotsAfter: after.snapshots.length,
          importAuditsAfter: after.audits.filter(row => row.action === "research_source.import_doi").length,
          beforeSha256: hash(JSON.stringify(before)), afterSha256: hash(JSON.stringify(after)),
          businessAndAuditUnchanged: JSON.stringify(after) === JSON.stringify(before) };
        await capture(editorPage, importer, "inflight-revocation");
        expect(response.status()).toBe(403);
        expect(envelope.error?.data?.code).toBe("FORBIDDEN");
        expect(envelope.error?.message).toBe(deniedMessage);
        expect(after).toEqual(before);
        await expect(doiBox).toHaveValue(fixture.doi);
        await expect(alert).toContainText(deniedMessage);
        await expect(importer.getByRole("button", { name: "导入并建立快照", exact: true })).toBeEnabled();
      });

      let firstImport: Outputs["researchSources"]["importDoi"];
      await test.step("Restoring editor access retries retained input and refreshes the real list", async () => {
        await changeRole("editor");
        const pending = editorPage.waitForResponse(response => procedureNames(response).includes("researchSources.importDoi"));
        const refresh = editorPage.waitForResponse(response => procedureNames(response).includes("researchSources.list"));
        await activate(importer.getByRole("button", { name: "导入并建立快照", exact: true }));
        firstImport = await readExportResponse<Outputs["researchSources"]["importDoi"]>(await pending, "researchSources.importDoi");
        expect(firstImport).toMatchObject({ title: fixture.title, provider: "crossref", snapshotCreated: true });
        const list = await readExportResponse<Outputs["researchSources"]["list"]>(await refresh, "researchSources.list");
        expect(list.items).toHaveLength(1);
        expect(list.items[0]).toMatchObject({ id: firstImport.sourceId, title: fixture.title, doi: fixture.doi });
        await expect(doiBox).toHaveValue("");
        await expect(importer.getByRole("alert")).toHaveCount(0);
        await expect(importer.getByRole("status")).toContainText("已保存");
        await expect(sourceCard).toBeVisible();
        await expect(sourceCard).toContainText("Synthetic Author");
        await expect(sourceCard).toContainText("年份：2026");
        const after = await snapshot();
        expect(after.sources).toHaveLength(1);
        expect(after.snapshots).toHaveLength(1);
        expect(after.sources[0]).toMatchObject({ id: firstImport.sourceId, createdBy: editor.id, doi: fixture.doi });
        expect(after.snapshots[0]).toMatchObject({ id: firstImport.snapshotId, sourceId: firstImport.sourceId, contentHash: firstImport.contentHash });
        expect(after.audits.filter(row => row.action === "research_source.import_doi")).toHaveLength(1);
        checks.recovery = { status: 200, retainedInputRetried: true, inputClearedOnSuccess: true,
          automaticListRefresh: true, sourceRows: 1, snapshotRows: 1, importAuditRows: 1 };
        await capture(editorPage, importer, "restored-import");
      });

      await test.step("Repeated DOI reuses source and immutable snapshot; reload and authenticated details agree", async () => {
        const before = await snapshot();
        await doiBox.fill(fixture.doi);
        const pending = editorPage.waitForResponse(response => procedureNames(response).includes("researchSources.importDoi"));
        await activate(importer.getByRole("button", { name: "导入并建立快照", exact: true }));
        const repeated = await readExportResponse<Outputs["researchSources"]["importDoi"]>(await pending, "researchSources.importDoi");
        expect(repeated).toEqual({ ...firstImport!, snapshotCreated: false });
        await expect(importer.getByRole("status")).toContainText("复用已有快照");
        await expect(doiBox).toHaveValue("");
        const after = await snapshot();
        expect(after.sources).toEqual(before.sources);
        expect(after.snapshots).toEqual(before.snapshots);
        expect(after.audits.filter(row => row.action === "research_source.import_doi")).toHaveLength(2);
        await capture(editorPage, importer, "duplicate-reused");
        await editorPage.reload();
        await expect(sourceCard).toBeVisible();
        await expect(sourcePanel.getByRole("article")).toHaveCount(1);
        const link = sourceCard.getByRole("link", { name: "查看来源页面", exact: true });
        await expect(link).toHaveAttribute("href", fixture.url);
        await expect(link).toHaveAttribute("target", "_blank");
        await expect(link).toHaveAttribute("rel", "noreferrer");
        // The page has an external source link, not an internal details screen.
        const details = exportSuccess(await browserExportQuery<Outputs["researchSources"]["byId"]>(editorPage,
          "researchSources.byId", { projectId, sourceId: firstImport!.sourceId }));
        expect(details).toMatchObject({ id: firstImport!.sourceId, title: fixture.title, doi: fixture.doi });
        expect(details!.snapshots).toHaveLength(1);
        expect(details!.snapshots[0]).toMatchObject({ id: firstImport!.snapshotId, contentHash: firstImport!.contentHash });
        const content = exportSuccess(await browserExportQuery<Outputs["researchSources"]["snapshot"]>(editorPage,
          "researchSources.snapshot", { projectId, snapshotId: firstImport!.snapshotId }));
        expect(content).toMatchObject({ id: firstImport!.snapshotId, sourceId: firstImport!.sourceId,
          contentHash: firstImport!.contentHash, parserVersion: "crossref-metadata.v1" });
        expect(content!.rawPayload).toMatchObject({ DOI: fixture.doi, title: [fixture.title] });
        checks.duplicateAndDetails = { sourceReused: true, snapshotReused: true, immutableRowsUnchanged: true,
          importAuditRows: 2, reloadShowsOneSource: true, authenticatedDetailApi: true,
          authenticatedSnapshotApi: true, externalLinkAttributesVerified: true, externalLinkFollowed: false };
        await capture(editorPage, sourceCard, "reloaded-source");
      });
      expect(externalRequests).toBe(0);
      expect(pageErrors).toBe(0);
      businessSequenceComplete = true;
    } finally {
      const cleanupErrors: unknown[] = [];
      const attempt = async (action: () => Promise<unknown>) => { try { await action(); } catch (error) { cleanupErrors.push(error); } };
      // Always unblock this synthetic request before closing its browser context.
      await attempt(() => writeFile(resolve(barrier, "release"), "release\n", { mode: 0o600 }));
      for (const context of contexts) await attempt(() => context.close());
      if (projectId !== undefined) {
        for (const table of [schema.sourceSnapshots, schema.researchSources, schema.projectMembers]) {
          await attempt(() => db.delete(table).where(eq(table.projectId, projectId!)));
          await attempt(async () => { expect(await db.select({ id: table.id }).from(table).where(eq(table.projectId, projectId!))).toEqual([]); });
        }
        await attempt(() => db.delete(schema.researchProjects).where(eq(schema.researchProjects.id, projectId!)));
        await attempt(async () => { expect(await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
          .where(eq(schema.researchProjects.id, projectId!))).toEqual([]); });
      }
      await attempt(() => removeExportAccounts(database, accounts));
      await attempt(() => database.pool.end());
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(resolve(evidenceDir, `${mode.name}-summary.json`), `${JSON.stringify({
        mode: mode.name, viewport: mode.viewport, hasTouch: mode.hasTouch, isMobile: mode.isMobile,
        businessSequenceComplete, assertionErrorsBeforeCleanup: testInfo.errors.length,
        realApiAndDatabase: true, mockedBrowserResponses: 0, roleChangesViaRealOwnerApi: true,
        syntheticAccountsOnly: true, syntheticCrossrefUpstream: true, realCrossrefNetworkTest: false,
        sourceMetadataSeededDirectly: false, upstreamWaitBarrier: true, sqlInterleavingProvenHere: false,
        sourceDetailsUiExercised: false, objectReads: 0, objectWrites: 0,
        browserExternalRequests: externalRequests, pageErrors, checks, screenshots,
        cleanupErrors: cleanupErrors.length, fixtureRowsRemoved: cleanupErrors.length === 0,
        globalForeignKeysDisabled: false
      }, null, 2)}\n`);
      if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Sources browser fixture cleanup failed");
    }
  });
}
