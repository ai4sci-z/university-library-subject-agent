import { expect, test, type BrowserContext, type Page } from "@playwright/test";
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
  browserExportQuery, exportSuccess, procedureNames, readExportResponse, type ExportAccount
} from "./helpers/export-loop";

type Outputs = inferRouterOutputs<AppRouter>;
const evidenceDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../qa/evidence/manuscripts-concurrency-browser-20260917");
const title = "Synthetic title retained after write access revocation";
const body = "Synthetic approved manuscript baseline.";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.skip(process.env.MANUSCRIPTS_CONCURRENCY_BROWSER_SLOT !== "authorized", "Explicit 5190/8790 manuscript browser slot required");
test.describe.configure({ retries: 0 });
test.use({ trace: "off", video: "off", screenshot: "off" });

async function mutate<T>(page: Page, procedure: string, input: Record<string, unknown>) {
  expect(new URL(page.url()).origin).toBe(EXPORT_BASE_URL);
  return page.evaluate(async ({ origin, procedure, input }) => {
    const token = sessionStorage.getItem("library-subject-agent-token") ?? localStorage.getItem("library-subject-agent-token");
    const response = await fetch(`${origin}/trpc/${procedure}`, {
      method: "POST", credentials: "include", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {}) },
      body: JSON.stringify(input)
    });
    const envelope = await response.json();
    return { status: response.status, code: envelope.error?.data?.code as string | undefined,
      data: envelope.result?.data as T | undefined };
  }, { origin: EXPORT_API_ORIGIN, procedure, input });
}

function accepted<T>(reply: { status: number; code?: string; data?: T }): T {
  expect(reply.status).toBe(200);
  expect(reply.code).toBeUndefined();
  expect(reply.data).toBeDefined();
  return reply.data!;
}

test("Q55 stale editor create form retains its title after role revocation; direct commit API rejects revoked writer", async ({ browser }) => {
  test.setTimeout(75_000);
  const database = await openExportDatabase();
  const { db, schema } = database;
  const contexts: BrowserContext[] = [];
  const accounts: ExportAccount[] = [];
  let projectId: number | undefined;
  let manuscriptId: number | undefined;
  let pageErrors = 0;
  let externalRequests = 0;
  const facts: Record<string, unknown> = {
    realApiAndDatabase: true, mockedBrowserResponses: 0, syntheticAccountsOnly: true,
    roleChangeViaRealOwnerApi: true, editorUiProcedure: "researchManuscripts.create",
    directCommitCheckedSeparately: true, editorDraftProposalWorkflowExercised: false, exactSqlInterleavingProvenHere: false,
    objectReads: 0, objectWrites: 0, externalModelCalls: 0
  };
  const openPage = async (account: ExportAccount) => {
    const context = await browser.newContext({ baseURL: EXPORT_BASE_URL,
      viewport: { width: 1280, height: 900 }, locale: "zh-CN", serviceWorkers: "block",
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
  try {
    await mkdir(evidenceDir, { recursive: true });
    const ownerAccounts = await createExportAccounts(database, `ms-owner-${randomUUID()}`);
    accounts.push(...ownerAccounts);
    const editorAccounts = await createExportAccounts(database, `ms-editor-${randomUUID()}`);
    accounts.push(...editorAccounts);
    const owner = ownerAccounts.find(account => account.role === "user")!;
    const editor = editorAccounts.find(account => account.role === "user")!;
    const ownerPage = await openPage(owner);
    const editorPage = await openPage(editor);
    const project = accepted(await mutate<Outputs["researchProjects"]["create"]>(ownerPage,
      "researchProjects.create", { title: "Synthetic manuscript access review" }));
    projectId = project.id;
    const member = accepted(await mutate<Outputs["researchProjects"]["members"]["add"]>(ownerPage,
      "researchProjects.members.add", { projectId, username: editor.username, role: "editor" }));
    expect(member).toMatchObject({ userId: editor.id, role: "editor" });
    await editorPage.goto(`/research/${projectId}`);
    const panel = editorPage.getByRole("region", { name: "论文文稿与版本", exact: true });
    const titleBox = panel.getByRole("textbox", { name: "文稿名称", exact: true });
    await expect(titleBox).toBeVisible();
    await titleBox.fill(title);
    const changeRole = async (role: "viewer" | "editor") => {
      const changed = accepted(await mutate<Outputs["researchProjects"]["members"]["updateRole"]>(ownerPage,
        "researchProjects.members.updateRole", { projectId, memberId: member.id, role }));
      expect(changed).toMatchObject({ id: member.id, role });
      expect(await db.select({ role: schema.projectMembers.role }).from(schema.projectMembers)
        .where(eq(schema.projectMembers.id, member.id))).toEqual([{ role }]);
    };

    const snapshot = async () => ({
      manuscripts: await db.select().from(schema.researchManuscripts).where(eq(schema.researchManuscripts.projectId, projectId!)),
      revisions: await db.select().from(schema.manuscriptRevisions).where(eq(schema.manuscriptRevisions.projectId, projectId!)).orderBy(schema.manuscriptRevisions.id),
      sections: await db.select().from(schema.manuscriptSections).where(eq(schema.manuscriptSections.projectId, projectId!)).orderBy(schema.manuscriptSections.id),
      drafts: await db.select().from(schema.manuscriptDrafts).where(eq(schema.manuscriptDrafts.projectId, projectId!)),
      draftSections: await db.select().from(schema.manuscriptDraftSections).where(eq(schema.manuscriptDraftSections.projectId, projectId!)),
      proposals: await db.select().from(schema.manuscriptProposals).where(eq(schema.manuscriptProposals.projectId, projectId!)),
      audits: await db.select().from(schema.auditLogs).where(inArray(schema.auditLogs.actorId, accounts.map(account => account.id))).orderBy(schema.auditLogs.id)
    });
    await changeRole("viewer");
    const beforeCreateDenied = await snapshot();
    expect(beforeCreateDenied.manuscripts).toEqual([]);
    const pendingDenied = editorPage.waitForResponse(response => procedureNames(response).includes("researchManuscripts.create"));
    await panel.getByRole("button", { name: "创建第一份文稿", exact: true }).click();
    const failed = await pendingDenied;
    expect(failed.status()).toBe(403);
    const payload = await failed.json();
    const envelope = Array.isArray(payload) ? payload[procedureNames(failed).indexOf("researchManuscripts.create")] : payload;
    expect(envelope.error?.data?.code).toBe("FORBIDDEN");
    await expect(titleBox).toHaveValue(title);
    await expect(panel.getByRole("button", { name: "创建第一份文稿", exact: true })).toBeEnabled();
    expect(await snapshot()).toEqual(beforeCreateDenied);
    facts.createErrorFeedbackVisible = await panel.getByRole("alert").filter({ hasText: "当前项目角色无权执行此操作" }).count() > 0;
    const capture = async (name: string) => {
      await panel.scrollIntoViewIfNeeded();
      await editorPage.evaluate(async () => { await document.fonts.ready; });
      expect(await editorPage.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      const file = `${name}.png`;
      await editorPage.screenshot({ path: resolve(evidenceDir, file), animations: "disabled" });
      return { file, sha256: hash(await readFile(resolve(evidenceDir, file))) };
    };
    const screenshots = [await capture("revoked-create-retained-title")];
    facts.screenshots = screenshots;
    await expect(panel.getByRole("alert").filter({ hasText: "当前项目角色无权执行此操作" }))
      .toBeVisible({ timeout: 5000 });

    await changeRole("editor");
    const pendingCreate = editorPage.waitForResponse(response => procedureNames(response).includes("researchManuscripts.create"));
    await panel.getByRole("button", { name: "创建第一份文稿", exact: true }).click();
    const manuscript = await readExportResponse<Outputs["researchManuscripts"]["create"]>(await pendingCreate, "researchManuscripts.create");
    manuscriptId = manuscript.id;
    await expect(panel.getByRole("heading", { name: title, exact: true })).toBeVisible();
    const editorBox = panel.getByPlaceholder("输入这一节的正文；保存前会先显示差异摘要。", { exact: true });
    await expect(editorBox).toHaveValue("");
    expect(await db.select({ title: schema.researchManuscripts.title }).from(schema.researchManuscripts)
      .where(eq(schema.researchManuscripts.projectId, projectId))).toEqual([{ title }]);
    const sections = [{ sectionKey: randomUUID(), heading: "Introduction", level: 1, content: body }];
    const revision = accepted(await mutate<Outputs["researchManuscripts"]["commitRevision"]>(editorPage,
      "researchManuscripts.commitRevision", { projectId, manuscriptId, manuscriptVersion: manuscript.version,
        baseRevisionId: manuscript.revisionId, idempotencyKey: randomUUID(), sections }));
    expect(revision.revisionNo).toBe(2);
    await editorPage.reload();
    await expect(editorBox).toHaveValue(body);
    await changeRole("viewer");
    const beforeCommitDenied = await snapshot();
    expect(beforeCommitDenied.revisions).toHaveLength(2);
    const commitDenied = await mutate(editorPage, "researchManuscripts.commitRevision", {
      projectId, manuscriptId, manuscriptVersion: revision.version, baseRevisionId: revision.revisionId,
      idempotencyKey: randomUUID(), sections: sections.map(section => ({ ...section, content: "Rejected synthetic revision" }))
    });
    const createDenied = await mutate(editorPage, "researchManuscripts.create", {
      projectId, title: "Denied synthetic manuscript", firstHeading: "Introduction"
    });
    expect(commitDenied).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(createDenied).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(await snapshot()).toEqual(beforeCommitDenied);
    const current = exportSuccess(await browserExportQuery<Outputs["researchManuscripts"]["byId"]>(editorPage,
      "researchManuscripts.byId", { projectId, manuscriptId }));
    expect(current?.sections.map(section => section.content)).toEqual([body]);
    expect(current?.currentRevision.id).toBe(revision.revisionId);
    await editorPage.reload();
    await expect(editorBox).toHaveValue(body);
    await expect(editorBox).toBeDisabled();
    await expect(panel).toContainText("当前角色只能阅读，不能创建新版本。");
    screenshots.push(await capture("viewer-reload-unchanged-manuscript"));
    expect(await snapshot()).toEqual(beforeCommitDenied);
    expect(pageErrors).toBe(0);
    expect(externalRequests).toBe(0);
    Object.assign(facts, { businessAssertionsComplete: true, UICreateDeniedStatus: 403,
      directCommitDeniedStatus: commitDenied.status, directCreateDeniedStatus: createDenied.status,
      validUICreateAfterRestoringRole: true, validDirectCommitBeforeSecondRevocation: true,
      revisionsBeforeAndAfterRejectedCommit: 2, deniedCreateNewRows: 0,
      titleRetainedInOldEditorPage: true, viewerReloadIsReadOnly: true,
      rejectedMutationAuditDelta: 0, beforeCreateDeniedSha256: hash(JSON.stringify(beforeCreateDenied)),
      beforeCommitDeniedSha256: hash(JSON.stringify(beforeCommitDenied)), screenshots });
  } finally {
    const cleanupErrors: unknown[] = [];
    const attempt = async (action: () => Promise<unknown>) => { try { await action(); } catch (error) { cleanupErrors.push(error); } };
    for (const context of contexts) await attempt(() => context.close());
    if (projectId !== undefined) {
      await attempt(() => db.update(schema.researchManuscripts).set({ currentRevisionId: null })
        .where(eq(schema.researchManuscripts.projectId, projectId!)));
      if (manuscriptId !== undefined) {
        // Migration 0015 adds a self FK not fully expressed in the TS schema.
        // Clear only this fixture's lineage before deleting its revision rows.
        await attempt(() => db.update(schema.manuscriptRevisions).set({ parentRevisionId: null }).where(and(
          eq(schema.manuscriptRevisions.projectId, projectId!), eq(schema.manuscriptRevisions.manuscriptId, manuscriptId!))));
      }
      for (const table of [schema.manuscriptProposalSections, schema.manuscriptProposals,
        schema.manuscriptDraftSections, schema.manuscriptDrafts, schema.manuscriptSections,
        schema.manuscriptRevisions, schema.researchManuscripts, schema.projectMembers]) {
        await attempt(() => db.delete(table).where(eq(table.projectId, projectId!)));
        await attempt(async () => { expect(await db.select({ id: table.id }).from(table).where(eq(table.projectId, projectId!))).toEqual([]); });
      }
      await attempt(() => db.delete(schema.researchProjects).where(eq(schema.researchProjects.id, projectId!)));
      await attempt(async () => { expect(await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
        .where(eq(schema.researchProjects.id, projectId!))).toEqual([]); });
    }
    await attempt(() => removeExportAccounts(database, accounts));
    await attempt(() => database.pool.end());
    Object.assign(facts, { cleanupErrors: cleanupErrors.length, fixtureRowsRemoved: cleanupErrors.length === 0,
      pageErrors, externalRequests, selfForeignKeyClearedWithinFixtureOnly: true, globalForeignKeysDisabled: false });
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(resolve(evidenceDir, "browser-summary.json"), `${JSON.stringify(facts, null, 2)}\n`);
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Manuscript concurrency browser fixture cleanup failed");
  }
});
