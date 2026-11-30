import { expect, test, type BrowserContext, type Locator, type Page, type Response } from "@playwright/test";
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
const evidenceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../qa/evidence/drafts-claims-browser-20260917");
const baselineText = "Synthetic confirmed baseline; draft edits must never replace this immutable revision.";
const draftText = "Synthetic local draft retained through real write denial and saved after access is restored.";
const claimText = "Synthetic claim retained until the project owner restores editor access.";
const sourceTitle = "Synthetic local metadata record";
const locatorText = "Synthetic fixture metadata record, title field";
const deniedMessage = "当前项目角色无权执行此操作";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const modes = [
  { name: "desktop1280", viewport: { width: 1280, height: 900 }, hasTouch: false, isMobile: false },
  { name: "touch390", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
] as const;

test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.skip(process.env.DRAFTS_CLAIMS_BROWSER_SLOT !== "authorized", "Explicit 5190/8790 drafts/claims browser slot required");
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

async function expectForbidden(response: Response, procedure: string) {
  expect(new URL(response.url()).origin).toBe(EXPORT_API_ORIGIN);
  expect(response.status()).toBe(403);
  const index = procedureNames(response).indexOf(procedure);
  expect(index).toBeGreaterThanOrEqual(0);
  const payload = await response.json();
  const envelope = Array.isArray(payload) ? payload[index] : payload;
  expect(envelope.error?.data?.code).toBe("FORBIDDEN");
  expect(envelope.error?.message).toBe(deniedMessage);
}

for (const mode of modes) {
  test(`Q56/57 stale editor draft and claim write denial, retention and recovery ${mode.name}`, async ({ browser }, testInfo) => {
    test.setTimeout(100_000);
    const runName = process.env.DRAFTS_CLAIMS_BROWSER_RUN ?? "local";
    expect(runName).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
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
      // Only non-local traffic is blocked. All product responses are from the real API.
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
      manuscripts: await db.select().from(schema.researchManuscripts).where(eq(schema.researchManuscripts.projectId, projectId!)).orderBy(schema.researchManuscripts.id),
      revisions: await db.select().from(schema.manuscriptRevisions).where(eq(schema.manuscriptRevisions.projectId, projectId!)).orderBy(schema.manuscriptRevisions.id),
      sections: await db.select().from(schema.manuscriptSections).where(eq(schema.manuscriptSections.projectId, projectId!)).orderBy(schema.manuscriptSections.id),
      drafts: await db.select().from(schema.manuscriptDrafts).where(eq(schema.manuscriptDrafts.projectId, projectId!)).orderBy(schema.manuscriptDrafts.id),
      draftSections: await db.select().from(schema.manuscriptDraftSections).where(eq(schema.manuscriptDraftSections.projectId, projectId!)).orderBy(schema.manuscriptDraftSections.id),
      claims: await db.select().from(schema.researchClaims).where(eq(schema.researchClaims.projectId, projectId!)).orderBy(schema.researchClaims.id),
      evidence: await db.select().from(schema.claimEvidence).where(eq(schema.claimEvidence.projectId, projectId!)).orderBy(schema.claimEvidence.id),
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
      const ownerAccounts = await createExportAccounts(database, `dc-owner-${randomUUID()}`);
      accounts.push(...ownerAccounts);
      const editorAccounts = await createExportAccounts(database, `dc-editor-${randomUUID()}`);
      accounts.push(...editorAccounts);
      const owner = ownerAccounts.find(account => account.role === "user")!;
      const editor = editorAccounts.find(account => account.role === "user")!;
      const ownerPage = await openPage(owner);
      const editorPage = await openPage(editor);
      const project = exportSuccess(await mutate<Outputs["researchProjects"]["create"]>(ownerPage,
        "researchProjects.create", { title: "Synthetic draft and claim access review" }));
      projectId = project.id;
      const member = exportSuccess(await mutate<Outputs["researchProjects"]["members"]["add"]>(ownerPage,
        "researchProjects.members.add", { projectId, username: editor.username, role: "editor" }));
      expect(member).toMatchObject({ userId: editor.id, role: "editor" });
      const created = exportSuccess(await mutate<Outputs["researchManuscripts"]["create"]>(ownerPage,
        "researchManuscripts.create", { projectId, title: "Synthetic retained manuscript", firstHeading: "Introduction" }));
      const manuscriptId = created.id;
      const baseline = exportSuccess(await mutate<Outputs["researchManuscripts"]["commitRevision"]>(ownerPage,
        "researchManuscripts.commitRevision", { projectId, manuscriptId, manuscriptVersion: created.version,
          baseRevisionId: created.revisionId, idempotencyKey: randomUUID(),
          sections: [{ sectionKey: randomUUID(), heading: "Introduction", level: 1, content: baselineText }] }));

      // An explicit synthetic metadata fixture avoids a Crossref/network dependency.
      const sourceId = await db.transaction(async tx => {
        const payload = { title: sourceTitle, synthetic: true, record: randomUUID() };
        const [source] = await tx.insert(schema.researchSources).values({ projectId: projectId!,
          canonicalType: "synthetic", canonicalKey: `synthetic:${randomUUID()}`, title: sourceTitle,
          provider: "synthetic_local", sourceType: "article", authors: [{ name: "Synthetic Author" }],
          publicationYear: 2026, metadata: payload, createdBy: owner.id });
        const sourceId = Number(source.insertId);
        await tx.insert(schema.sourceSnapshots).values({ projectId: projectId!, sourceId,
          snapshotType: "metadata", contentHash: hash(JSON.stringify(payload)), provider: "synthetic_local",
          rawPayload: payload, retrievedAt: new Date(), parserVersion: "synthetic-e2e-v1" });
        return sourceId;
      });
      const changeRole = async (role: "viewer" | "editor") => {
        const changed = exportSuccess(await mutate<Outputs["researchProjects"]["members"]["updateRole"]>(ownerPage,
          "researchProjects.members.updateRole", { projectId, memberId: member.id, role }));
        expect(changed).toMatchObject({ id: member.id, role });
        expect(await db.select({ role: schema.projectMembers.role }).from(schema.projectMembers)
          .where(eq(schema.projectMembers.id, member.id))).toEqual([{ role }]);
      };
      await editorPage.goto(`/research/${projectId}`);
      const panel = editorPage.getByRole("region", { name: "论文文稿与版本", exact: true });
      const body = panel.getByRole("textbox", { name: "正文", exact: true });
      const saveStatus = panel.getByLabel("自动保存状态", { exact: true });
      const claimForm = panel.locator("section").filter({ has: editorPage.getByRole("heading", { name: "建立事实主张", exact: true }) });
      const claimBox = claimForm.getByRole("textbox", { name: "主张内容", exact: true });
      const evidencePanel = panel.getByRole("region", { name: "主张—证据检查", exact: true });
      await expect(body).toHaveValue(baselineText);
      await expect(body).toBeEnabled();

      await test.step("Denied autosave retains text, then automatically retries after real owner restoration", async () => {
        await changeRole("viewer");
        const before = await snapshot();
        expect(before.drafts).toEqual([]);
        const pending = editorPage.waitForResponse(response => procedureNames(response).includes("researchDrafts.save"));
        await body.fill(draftText);
        await expectForbidden(await pending, "researchDrafts.save");
        await expect(saveStatus).toHaveAttribute("role", "alert");
        await expect(saveStatus).toContainText(deniedMessage);
        await expect(saveStatus).toContainText("编辑内容仍保留在当前页面");
        await expect(body).toHaveValue(draftText);
        expect(await snapshot()).toEqual(before);
        await capture(editorPage, saveStatus, "save-denied-text-retained");
        checks.saveDenied = { status: 403, feedbackVisible: true, localTextRetained: true,
          businessAndAuditUnchanged: true, beforeSha256: hash(JSON.stringify(before)) };

        const restored = editorPage.waitForResponse(response => response.status() === 200
          && procedureNames(response).includes("researchDrafts.save"));
        await changeRole("editor");
        const saved = await readExportResponse<Outputs["researchDrafts"]["save"]>(await restored, "researchDrafts.save");
        expect(saved).toMatchObject({ version: 1, created: true, stale: false });
        await expect(saveStatus).toContainText("草稿已自动保存到服务器 v1");
        await expect(body).toHaveValue(draftText);
        const after = await snapshot();
        expect(after.drafts).toHaveLength(1);
        expect(after.drafts[0]).toMatchObject({ userId: editor.id, version: 1, baseRevisionId: baseline.revisionId });
        expect(after.draftSections.map(section => section.content)).toEqual([draftText]);
        expect(after.revisions).toEqual(before.revisions);
        expect(after.sections).toEqual(before.sections);
        expect(after.audits.filter(row => row.action === "manuscript_draft.create")).toHaveLength(1);
        expect(exportSuccess(await browserExportQuery<Outputs["researchDrafts"]["get"]>(ownerPage,
          "researchDrafts.get", { projectId, manuscriptId })).draft).toBeNull();
        await editorPage.reload();
        await expect(body).toHaveValue(draftText);
        await expect(saveStatus).toContainText("草稿已自动保存到服务器 v1");
        checks.saveRecovered = { automaticRetry: true, persistedVersion: 1, reloadRetained: true, ownerPrivateDraftAbsent: true };
      });

      await test.step("Denied discard preserves server draft and page; retry restores confirmed baseline", async () => {
        await changeRole("viewer");
        const before = await snapshot();
        await activate(panel.getByRole("button", { name: "放弃未提交草稿", exact: true }));
        const dialog = editorPage.getByRole("dialog", { name: "放弃未提交草稿？", exact: true });
        const pending = editorPage.waitForResponse(response => procedureNames(response).includes("researchDrafts.discard"));
        await activate(dialog.getByRole("button", { name: "确认放弃并恢复", exact: true }));
        await expectForbidden(await pending, "researchDrafts.discard");
        await expect(dialog.getByRole("alert")).toContainText(deniedMessage);
        await expect(body).toHaveValue(draftText);
        expect(await snapshot()).toEqual(before);
        await capture(editorPage, dialog, "discard-denied-draft-retained");
        checks.discardDenied = { status: 403, feedbackVisible: true, businessAndAuditUnchanged: true,
          localTextRetained: true, beforeSha256: hash(JSON.stringify(before)) };
        await changeRole("editor");
        const retry = editorPage.waitForResponse(response => procedureNames(response).includes("researchDrafts.discard"));
        await activate(dialog.getByRole("button", { name: "确认放弃并恢复", exact: true }));
        expect(await readExportResponse<Outputs["researchDrafts"]["discard"]>(await retry, "researchDrafts.discard"))
          .toMatchObject({ discarded: true, idempotent: false });
        await expect(dialog).toBeHidden();
        await expect(body).toHaveValue(baselineText);
        const after = await snapshot();
        expect(after.drafts).toEqual([]);
        expect(after.draftSections).toEqual([]);
        expect(after.revisions).toEqual(before.revisions);
        expect(after.sections).toEqual(before.sections);
        expect(after.audits.filter(row => row.action === "manuscript_draft.discard")).toHaveLength(1);
        checks.discardRecovered = { confirmedBaselineRestored: true, draftRows: 0, draftSectionRows: 0 };
      });

      await test.step("Denied claim exposes an error without erasing text, then succeeds after restoration", async () => {
        await claimBox.fill(claimText);
        await changeRole("viewer");
        const before = await snapshot();
        const pending = editorPage.waitForResponse(response => procedureNames(response).includes("researchClaims.create"));
        await activate(claimForm.getByRole("button", { name: "保存主张", exact: true }));
        await expectForbidden(await pending, "researchClaims.create");
        await expect(claimBox).toHaveValue(claimText);
        await expect(claimForm.getByRole("button", { name: "保存主张", exact: true })).toBeEnabled();
        expect(await snapshot()).toEqual(before);
        const alert = claimForm.getByRole("alert").filter({ hasText: deniedMessage });
        // A missing error must fail the case while allowing evidence/recovery checks to finish.
        await expect.soft(alert, "A real rejected claim needs visible feedback beside its retained text")
          .toBeVisible({ timeout: 2500 });
        checks.claimDenied = { status: 403, feedbackVisible: await alert.isVisible(), localTextRetained: true,
          businessAndAuditUnchanged: true, beforeSha256: hash(JSON.stringify(before)) };
        await capture(editorPage, claimForm, "claim-denied-text-retained");
        await changeRole("editor");
        const retry = editorPage.waitForResponse(response => procedureNames(response).includes("researchClaims.create"));
        await activate(claimForm.getByRole("button", { name: "保存主张", exact: true }));
        expect(await readExportResponse<Outputs["researchClaims"]["create"]>(await retry, "researchClaims.create"))
          .toMatchObject({ created: true, status: "unsupported" });
        await expect(claimBox).toHaveValue("");
        await expect(evidencePanel.getByText(claimText, { exact: true })).toBeVisible();
        const after = await snapshot();
        expect(after.claims).toHaveLength(1);
        expect(after.claims[0]).toMatchObject({ claimText, createdBy: editor.id, status: "unsupported", revisionId: baseline.revisionId });
        expect(after.audits.filter(row => row.action === "research_claim.create")).toHaveLength(1);
        checks.claimRecovered = { createdRows: 1, auditRows: 1, inputClearedOnlyAfterSuccess: true };
      });

      await test.step("Denied metadata association retains selections, then persists exactly once after recovery", async () => {
        await evidencePanel.getByRole("combobox", { name: /^来源/ }).selectOption(String(sourceId));
        await evidencePanel.getByRole("combobox", { name: /^关系/ }).selectOption("supports");
        await evidencePanel.getByLabel("证据定位", { exact: true }).fill(locatorText);
        const attach = evidencePanel.getByRole("button", { name: "关联元数据快照", exact: true });
        await expect(attach).toBeEnabled();
        await changeRole("viewer");
        const before = await snapshot();
        const pending = editorPage.waitForResponse(response => procedureNames(response).includes("researchClaims.attachEvidence"));
        await activate(attach);
        await expectForbidden(await pending, "researchClaims.attachEvidence");
        await expect(evidencePanel.getByRole("alert").filter({ hasText: deniedMessage })).toBeVisible();
        await expect(evidencePanel.getByRole("combobox", { name: /^来源/ })).toHaveValue(String(sourceId));
        await expect(evidencePanel.getByRole("combobox", { name: /^关系/ })).toHaveValue("supports");
        await expect(evidencePanel.getByLabel("证据定位", { exact: true })).toHaveValue(locatorText);
        expect(await snapshot()).toEqual(before);
        await capture(editorPage, attach, "metadata-denied-selections-retained");
        checks.metadataDenied = { status: 403, feedbackVisible: true, selectionsRetained: true,
          businessAndAuditUnchanged: true, beforeSha256: hash(JSON.stringify(before)) };
        await changeRole("editor");
        const retry = editorPage.waitForResponse(response => procedureNames(response).includes("researchClaims.attachEvidence"));
        await activate(attach);
        const attached = await readExportResponse<Outputs["researchClaims"]["attachEvidence"]>(await retry, "researchClaims.attachEvidence");
        expect(attached).toMatchObject({ created: true, claimStatus: "supported" });
        await expect(evidencePanel.getByText("元数据证据", { exact: true })).toBeVisible();
        await expect(evidencePanel.getByText("已支持", { exact: true })).toBeVisible();
        const after = await snapshot();
        expect(after.evidence).toHaveLength(1);
        expect(after.evidence[0]).toMatchObject({ id: attached.id, locator: locatorText, evidenceKind: "metadata", supportType: "supports", createdBy: editor.id });
        expect(after.claims[0]?.status).toBe("supported");
        expect(after.audits.filter(row => row.action === "research_claim.attach_evidence")).toHaveLength(1);
        await editorPage.reload();
        await expect(body).toHaveValue(baselineText);
        await expect(evidencePanel.getByText("元数据证据", { exact: true })).toBeVisible();
        await expect(evidencePanel.getByText(`定位：${locatorText}`, { exact: true })).toBeVisible();
        await expect(evidencePanel.getByText("已支持", { exact: true })).toBeVisible();
        const current = exportSuccess(await browserExportQuery<Outputs["researchManuscripts"]["byId"]>(editorPage,
          "researchManuscripts.byId", { projectId, manuscriptId }));
        expect(current?.currentRevision.id).toBe(baseline.revisionId);
        expect(current?.sections.map(section => section.content)).toEqual([baselineText]);
        expect(await snapshot()).toEqual(after);
        checks.metadataRecovered = { evidenceRows: 1, auditRows: 1, claimStatus: "supported", reloadRetained: true };
        await capture(editorPage, evidencePanel.getByText("元数据证据", { exact: true }), "recovered-evidence-persisted");
      });
      expect(pageErrors).toBe(0);
      expect(externalRequests).toBe(0);
      businessSequenceComplete = true;
    } finally {
      const cleanupErrors: unknown[] = [];
      const attempt = async (action: () => Promise<unknown>) => { try { await action(); } catch (error) { cleanupErrors.push(error); } };
      for (const context of contexts) await attempt(() => context.close());
      if (projectId !== undefined) {
        await attempt(() => db.update(schema.researchManuscripts).set({ currentRevisionId: null })
          .where(eq(schema.researchManuscripts.projectId, projectId!)));
        // Clear the migrated self-FK only for these synthetic revision rows.
        await attempt(() => db.update(schema.manuscriptRevisions).set({ parentRevisionId: null })
          .where(eq(schema.manuscriptRevisions.projectId, projectId!)));
        for (const table of [schema.claimEvidence, schema.evidenceRegions, schema.researchClaims,
          schema.manuscriptProposalSections, schema.manuscriptProposals, schema.manuscriptDraftSections,
          schema.manuscriptDrafts, schema.manuscriptSections, schema.manuscriptRevisions,
          schema.researchManuscripts, schema.sourceSnapshots, schema.researchSources, schema.projectMembers]) {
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
        syntheticAccountsOnly: true, syntheticMetadataFixture: true, metadataSeededDirectly: true,
        sqlInterleavingProvenHere: false, fulltextIngestionExercised: false,
        attachChunkEvidenceExercised: false, objectReads: 0, objectWrites: 0,
        browserExternalRequests: externalRequests, pageErrors, checks, screenshots,
        cleanupErrors: cleanupErrors.length, fixtureRowsRemoved: cleanupErrors.length === 0,
        globalForeignKeysDisabled: false
      }, null, 2)}\n`);
      if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Drafts/claims browser fixture cleanup failed");
    }
  });
}
