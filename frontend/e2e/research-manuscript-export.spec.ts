import { expect, test, type Page } from "@playwright/test";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import {
  EXPORT_API_ORIGIN, EXPORT_BASE_URL, exportEnvironmentEnabled, exportEnvironmentReason, exportViewports,
  openExportDatabase, createExportAccounts, removeExportAccounts, loginExportAccount,
  browserExportQuery, exportSuccess, procedureNames, procedureInput, readExportResponse,
  type ExportAccount, type ExportReply
} from "./helpers/export-loop";

type Outputs = inferRouterOutputs<AppRouter>;
const exportProcedure = "researchManuscripts.exportRevision";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({
  baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
  trace: "off", video: "off", screenshot: "off"
});

async function mutate<T>(page: Page, procedure: string, input: Record<string, unknown>): Promise<ExportReply<T>> {
  expect(new URL(page.url()).origin).toBe(EXPORT_BASE_URL);
  return page.evaluate(async ({ origin, procedure, input }) => {
    const token = sessionStorage.getItem("library-subject-agent-token") ?? localStorage.getItem("library-subject-agent-token");
    const response = await fetch(`${origin}/trpc/${procedure}`, {
      method: "POST", credentials: "include", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {}) },
      body: JSON.stringify(input)
    });
    const envelope = await response.json();
    return { status: response.status, data: envelope.result?.data,
      error: envelope.error ? { code: envelope.error.data?.code, message: envelope.error.message } : undefined };
  }, { origin: EXPORT_API_ORIGIN, procedure, input });
}

for (const viewport of exportViewports) test.describe(`已保存文稿导出 ${viewport.width}px`, () => {
  test.use({ viewport, hasTouch: viewport.width === 390, isMobile: viewport.width === 390 });

  test("TXT/JSON完整导出5400段已确认正文，隔离草稿并支持刷新后再次下载", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const database = await openExportDatabase();
    const { db, schema } = database;
    let accounts: ExportAccount[] = [];
    let projectId: number | undefined;
    let pageErrors = 0;
    let externalRequests = 0;
    const mutations: string[] = [];
    page.on("pageerror", () => { pageErrors += 1; });
    // Only external traffic is blocked; every local API response comes from the real backend.
    await page.context().route(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async route => {
      externalRequests += 1;
      await route.abort("blockedbyclient");
    });
    await page.context().routeWebSocket(url => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin.replace(/^ws/, "http")), socket => {
      externalRequests += 1;
      socket.close();
    });

    try {
      accounts = await createExportAccounts(database, `ms-export-${randomUUID()}`);
      const owner = accounts.find(account => account.role === "user")!;
      await loginExportAccount(page, owner);
      page.on("request", request => {
        if (request.method() === "POST") mutations.push(...procedureNames(request));
      });
      const project = exportSuccess(await mutate<Outputs["researchProjects"]["create"]>(page,
        "researchProjects.create", { title: `文稿导出验收 ${viewport.width}px` }));
      projectId = project.id;
      const title = `已确认多章节文稿 ${viewport.width}px`;
      const manuscript = exportSuccess(await mutate<Outputs["researchManuscripts"]["create"]>(page,
        "researchManuscripts.create", { projectId, title, firstHeading: "引言" }));
      // 5,400 distinct blank-line-separated paragraphs exceed Word's 5,000-block budget.
      // Each section stays below 60,000 characters and the whole revision below 500,000.
      const sections = Array.from({ length: 6 }, (_, sectionIndex) => ({
        sectionKey: randomUUID(), heading: `已确认章节 ${sectionIndex + 1}`, level: sectionIndex % 3 + 1,
        content: Array.from({ length: 900 }, (_, paragraphIndex) =>
          `S${sectionIndex + 1}-P${String(paragraphIndex + 1).padStart(4, "0")} 已确认正文 "引文" <>&，保留  双空格与\t制表符。`
        ).join("\n\n")
      }));
      const characterCount = sections.reduce((sum, section) => sum + section.heading.length + section.content.length, 0);
      expect(characterCount).toBeLessThan(500_000);
      expect(sections.every(section => section.content.length < 60_000)).toBe(true);
      expect(sections.reduce((sum, section) => sum + section.content.split("\n\n").length, 0)).toBe(5_400);
      const revision = exportSuccess(await mutate<Outputs["researchManuscripts"]["commitRevision"]>(page,
        "researchManuscripts.commitRevision", {
          projectId, manuscriptId: manuscript.id, manuscriptVersion: manuscript.version,
          baseRevisionId: manuscript.revisionId, idempotencyKey: randomUUID(), sections
        }));
      expect(revision).toMatchObject({ revisionNo: 2, noChange: false });
      const orderedSections = sections.map((section, sortOrder) => ({
        sectionKey: section.sectionKey, heading: section.heading, level: section.level, sortOrder, content: section.content
      }));
      expect(revision.contentHash).toBe(sha256(JSON.stringify(orderedSections)));
      const expectedSections = orderedSections.map(section => ({ ...section, contentHash: sha256(section.content) }));
      const identity = { projectId, manuscriptId: manuscript.id, revisionId: revision.revisionId,
        revisionNo: revision.revisionNo, contentHash: revision.contentHash };
      const savedInput = { projectId, manuscriptId: manuscript.id, revisionId: revision.revisionId };
      const saved = exportSuccess(await browserExportQuery<Outputs["researchManuscripts"]["revisionById"]>(page,
        "researchManuscripts.revisionById", savedInput));
      expect(saved.revision).toMatchObject({ id: revision.revisionId, contentHash: revision.contentHash });
      expect(saved.sections).toHaveLength(expectedSections.length);
      for (const [index, section] of expectedSections.entries()) expect(saved.sections[index]).toMatchObject(section);

      await page.goto(`/research/${projectId}`);
      await expect(page).toHaveURL(`/research/${projectId}`);
      const panel = page.getByRole("region", { name: "论文文稿与版本", exact: true });
      const editors = panel.getByRole("textbox", { name: "正文", exact: true });
      await expect(panel.getByRole("heading", { name: title, exact: true })).toBeVisible();
      await expect(editors).toHaveCount(sections.length);
      for (const [index, section] of sections.entries()) await expect(editors.nth(index)).toHaveValue(section.content);

      const draftMarker = `UNCONFIRMED-DRAFT-${randomUUID()}`;
      const draftBody = `${sections.at(-1)!.content}\n\n${draftMarker} 未确认草稿不得进入导出。`;
      const pendingSave = page.waitForResponse(response => procedureNames(response).includes("researchDrafts.save"));
      await editors.last().fill(draftBody);
      await readExportResponse<Outputs["researchDrafts"]["save"]>(await pendingSave, "researchDrafts.save");
      await expect(panel.getByRole("status", { name: "自动保存状态", exact: true })).toContainText("草稿已自动保存到服务器");
      const draft = exportSuccess(await browserExportQuery<Outputs["researchDrafts"]["get"]>(page,
        "researchDrafts.get", { projectId, manuscriptId: manuscript.id }));
      expect(draft.draft).toMatchObject({ baseRevisionId: revision.revisionId });
      expect(draft.sections.at(-1)?.content).toBe(draftBody);

      const firstDownloadHashes = new Map<string, string>();
      for (let refresh = 0; refresh < 2; refresh += 1) {
        if (refresh > 0) await page.reload();
        await expect(editors).toHaveCount(sections.length);
        await expect(editors.last()).toHaveValue(draftBody);
        const formatSelect = panel.getByRole("combobox", { name: "文稿导出格式", exact: true });
        const exportButton = panel.getByRole("button", { name: "导出已保存版本", exact: true });
        await expect(formatSelect).toBeVisible();
        if (refresh === 0) {
          await expect(exportButton).toBeEnabled();
          await page.evaluate(async () => { await document.fonts.ready; });
          await exportButton.scrollIntoViewIfNeeded();
          await formatSelect.scrollIntoViewIfNeeded();
          const screenshotName = `manuscript-export-controls-${viewport.width}px.png`;
          const screenshotPath = testInfo.outputPath(screenshotName);
          await page.screenshot({ path: screenshotPath, fullPage: false, animations: "disabled" });
          await testInfo.attach(screenshotName, { path: screenshotPath, contentType: "image/png" });
          for (const control of [formatSelect, exportButton]) {
            const bounds = await control.evaluate(element => {
              const rect = element.getBoundingClientRect();
              return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
                width: rect.width, height: rect.height };
            });
            expect(bounds.width).toBeGreaterThan(0);
            expect(bounds.height).toBeGreaterThan(0);
            expect(bounds.left).toBeGreaterThanOrEqual(-1);
            expect(bounds.right).toBeLessThanOrEqual(viewport.width + 1);
            expect(bounds.top).toBeGreaterThanOrEqual(-1);
            expect(bounds.bottom).toBeLessThanOrEqual(viewport.height + 1);
          }
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
          expect(await page.evaluate(() => window.scrollX)).toBe(0);
        }
        for (const format of ["txt", "json"] as const) {
          await formatSelect.selectOption(format);
          await expect(formatSelect).toHaveValue(format);
          await expect(exportButton).toBeEnabled();
          const pendingResponse = page.waitForResponse(response => procedureNames(response).includes(exportProcedure));
          const pendingDownload = page.waitForEvent("download");
          if (viewport.width === 390) await exportButton.tap();
          else await exportButton.click();
          const response = await pendingResponse;
          expect(response.request().method()).toBe("POST");
          expect(procedureInput(response.request(), exportProcedure)).toEqual({ ...savedInput, format });
          const result = await readExportResponse<Outputs["researchManuscripts"]["exportRevision"]>(response, exportProcedure);
          const fileName = `manuscript-${manuscript.id}-revision-${revision.revisionId}-v2.${format}`;
          const mimeType = format === "json" ? "application/json;charset=utf-8" : "text/plain;charset=utf-8";
          expect(result).toMatchObject({ ...identity, format, fileName, mimeType,
            sectionCount: sections.length, characterCount });
          const download = await pendingDownload;
          expect(download.suggestedFilename()).toBe(fileName);
          expect(await download.failure()).toBeNull();
          if (refresh === 0) {
            const path = testInfo.outputPath(fileName);
            await download.saveAs(path);
            const content = await readFile(path, "utf8");
            expect(content).toBe(result.content);
            expect(content).not.toContain(draftMarker);
            if (format === "json") {
              expect(JSON.parse(content)).toEqual({ schemaVersion: "manuscript-revision-export-v1",
                ...identity, title, sections: expectedSections });
            } else {
              const header = `${title}\nProject: ${projectId}\nManuscript: ${manuscript.id}\nRevision: ${revision.revisionId} (v2)\nSHA-256: ${revision.contentHash}\n\n`;
              expect(content.startsWith(header)).toBe(true);
              expect(content.slice(header.length)).toBe(sections.map(section => `${section.heading}\n\n${section.content}`).join("\n\n"));
            }
            firstDownloadHashes.set(format, sha256(content));
            await testInfo.attach(fileName, { path, contentType: mimeType });
          } else {
            const stream = await download.createReadStream();
            expect(stream).not.toBeNull();
            const hash = createHash("sha256");
            for await (const chunk of stream!) hash.update(chunk);
            const downloadedHash = hash.digest("hex");
            expect(downloadedHash).toBe(sha256(result.content));
            expect(downloadedHash).toBe(firstDownloadHashes.get(format));
          }
          await download.delete();
          await expect(exportButton).toBeEnabled();
        }
      }

      const current = exportSuccess(await browserExportQuery<Outputs["researchManuscripts"]["byId"]>(page,
        "researchManuscripts.byId", { projectId, manuscriptId: manuscript.id }));
      expect(current?.currentRevision).toMatchObject({ id: revision.revisionId, revisionNo: 2, contentHash: revision.contentHash });
      expect(current?.sections.map(section => section.content)).toEqual(sections.map(section => section.content));
      expect(mutations.filter(procedure => procedure === exportProcedure)).toHaveLength(4);
      expect(mutations.filter(procedure => ![
        "researchProjects.create", "researchManuscripts.create", "researchManuscripts.commitRevision",
        "researchDrafts.save", exportProcedure
      ].includes(procedure))).toEqual([]);
      expect(pageErrors).toBe(0);
      expect(externalRequests).toBe(0);
    } finally {
      const cleanupErrors: unknown[] = [];
      const attempt = async (action: () => Promise<unknown>) => {
        try { await action(); } catch (error) { cleanupErrors.push(error); }
      };
      await attempt(() => page.close());
      if (projectId !== undefined) {
        const fixtureProjectId = projectId;
        await attempt(() => db.update(schema.researchManuscripts).set({ currentRevisionId: null })
          .where(eq(schema.researchManuscripts.projectId, fixtureProjectId)));
        // Migration 0015 adds a revision self FK; clear only this fixture's lineage.
        await attempt(() => db.update(schema.manuscriptRevisions).set({ parentRevisionId: null })
          .where(eq(schema.manuscriptRevisions.projectId, fixtureProjectId)));
        for (const table of [schema.manuscriptDraftSections, schema.manuscriptDrafts,
          schema.manuscriptSections, schema.manuscriptRevisions, schema.researchManuscripts, schema.projectMembers]) {
          await attempt(() => db.delete(table).where(eq(table.projectId, fixtureProjectId)));
          await attempt(async () => {
            expect(await db.select({ id: table.id }).from(table).where(eq(table.projectId, fixtureProjectId))).toEqual([]);
          });
        }
        await attempt(() => db.delete(schema.researchProjects).where(eq(schema.researchProjects.id, fixtureProjectId)));
        await attempt(async () => {
          expect(await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
            .where(eq(schema.researchProjects.id, fixtureProjectId))).toEqual([]);
        });
      }
      await attempt(() => removeExportAccounts(database, accounts));
      await attempt(() => database.pool.end());
      if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Manuscript export fixture cleanup failed");
    }
  });
});
