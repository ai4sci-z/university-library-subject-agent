import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { eq, inArray } from "drizzle-orm";
import { EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, openExportDatabase,
  loginExportAccount, removeExportAccounts, browserExportQuery, exportSuccess,
  type ExportAccount, type ExportDatabase } from "./helpers/export-loop";

const OBJECT_ROOT = "/tmp/subject-agent-publication-objects-20260917";
const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = exportEnvironmentEnabled && process.env.RESEARCH_OBJECT_STORE_DIR === OBJECT_ROOT
  && process.env.E2E_PUBLICATION_FAULTS === "1";
test.skip(!enabled, "Requires coordinated 5190/8790/3307, the dedicated publication object root and E2E_PUBLICATION_FAULTS=1");
test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block", trace: "off", video: "off" });

test.describe("real upload publication recovery", () => {
  test.describe.configure({ mode: "serial", retries: 0 });
  let database: ExportDatabase;
  const lockPath = `${OBJECT_ROOT}.browser-lock`;
  const lockMarker = randomUUID();
  let lockHeld = false;

  test.beforeAll(async ({ baseURL }) => {
    expect(process.env.DATABASE_URL).toBe(TEST_DATABASE_URL);
    expect(baseURL).toBe(EXPORT_BASE_URL);
    await mkdir(OBJECT_ROOT).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    expect((await lstat(OBJECT_ROOT)).isDirectory(), "The isolated API object root must already be a real directory").toBe(true);
    await writeFile(lockPath, lockMarker, { flag: "wx" });
    lockHeld = true;
    database = await openExportDatabase();
    const [rows] = await database.pool.query("SELECT DATABASE() AS name");
    expect((rows as { name: string }[])[0]?.name).toBe("subject_agent_test");
  });
  test.afterAll(async () => {
    await database?.pool.end();
    if (lockHeld) {
      expect(await readFile(lockPath, "utf8")).toBe(lockMarker);
      await unlink(lockPath);
    }
  });

  for (const mode of [
    { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
    { name: "narrow", viewport: { width: 390, height: 844 }, isMobile: false, hasTouch: false },
    { name: "touch", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
  ]) test.describe(mode.name, () => {
    test.use({ viewport: mode.viewport, isMobile: mode.isMobile, hasTouch: mode.hasTouch });
    test("failed publication persists, same-file retry recovers, cancellation permits a fresh upload", async ({ page, context }, testInfo) => {
      test.setTimeout(90_000);
      const marker = `e2e-publication-${randomUUID()}`;
      const blockedOrigins: string[] = [];
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      // All application requests are real. Only the two explicitly isolated local origins are allowed.
      await context.route((url) => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async (route) => {
        blockedOrigins.push(new URL(route.request().url()).origin);
        await route.abort("blockedbyclient");
      });
      let account: ExportAccount | undefined;
      try {
        account = await createAccount(database, marker);
        await loginExportAccount(page, account);
        await page.goto("/research");
        await page.getByLabel("项目名称").fill(marker);
        await page.getByRole("button", { name: "创建项目", exact: true }).click();
        await expect(page.getByRole("heading", { name: marker, exact: true })).toBeVisible();
        const projectId = Number(new URL(page.url()).pathname.split("/").at(-1));
        expect(projectId).toBeGreaterThan(0);
        const panel = page.getByRole("region", { name: "长文献语料库" });
        await panel.getByLabel("新建语料库").fill("Publication recovery");
        await panel.getByRole("button", { name: "建立语料库", exact: true }).click();
        await expect(panel.getByRole("status", { name: "语料库操作结果" })).toContainText("语料库已建立");
        const corpusId = Number(await panel.getByLabel("当前语料库").inputValue());
        const file = { name: "publication-retry.txt", mimeType: "text/plain", buffer: Buffer.from(`Publication retry ${marker}\n`) };
        const cancelledFile = { name: "publication-cancel.txt", mimeType: "text/plain", buffer: Buffer.from(`Publication cancellation ${marker}\n`) };

        const failed = await withPublicationFailure(() => upload(page, panel, file));
        expect(failed.status).toBe(500);
        await expect(panel.getByRole("alert")).toBeVisible();
        const pending = await readJobs(database, projectId);
        expect(pending).toHaveLength(1);
        const original = pending[0]!;
        expect(original.requestKey).toBe(failed.key);
        expectPending(original);
        const row = panel.getByRole("row").filter({ hasText: original.publicId.slice(0, 8) });
        await expect(row).toContainText("上传待完成");
        await expect(row.getByRole("button", { name: /暂停|恢复|重试|查看解析/ })).toHaveCount(0);
        await expect(panel.locator(".research-corpus-source-card").filter({ hasText: file.name })).toHaveCount(1);
        const dto = exportSuccess(await browserExportQuery<{ items: { id: number; publicationStatus: string }[] }>(
          page, "researchCorpora.ingestions.list", { projectId, corpusId, status: "all", limit: 50 }));
        expect(dto.items.find((job) => job.id === original.id)?.publicationStatus).toBe("pending");
        expect(dto.items.every((job) => !["requestKey", "checkpoint", "inputHash", "leaseOwner"].some((key) => key in job))).toBe(true);
        await capturePanel(page, panel, testInfo, "pending", mode.hasTouch);

        const recovered = await upload(page, panel, file);
        expect([200, 202]).toContain(recovered.status);
        expect(recovered.key).toBe(failed.key);
        const ready = await readJobs(database, projectId);
        expect(ready).toHaveLength(1);
        expect(ready[0]!.id).toBe(original.id);
        expect(publication(ready[0]!)).toBe("ready");
        expect(ready[0]!.version).toBeGreaterThan(original.version);
        await expect(row.getByRole("button", { name: "暂停", exact: true })).toBeVisible();
        const firstObject = await verifyObject(database, projectId, file);
        await capturePanel(page, panel, testInfo, "success", mode.hasTouch);

        const failedCancel = await withPublicationFailure(() => upload(page, panel, cancelledFile));
        expect(failedCancel.status).toBe(500);
        const cancellationJobs = await readJobs(database, projectId);
        expect(cancellationJobs).toHaveLength(2);
        const cancelJob = cancellationJobs.find((job) => job.requestKey === failedCancel.key)!;
        expectPending(cancelJob);
        const cancelRow = panel.getByRole("row").filter({ hasText: cancelJob.publicId.slice(0, 8) });
        await expect(cancelRow).toContainText("上传待完成");
        const cancel = cancelRow.getByRole("button", { name: "取消", exact: true });
        if (mode.hasTouch) {
          await expect(cancel).toHaveCSS("min-height", "44px");
          await cancel.tap();
        } else await cancel.click();
        await expect(cancelRow).toContainText("已取消");
        expect((await readJobs(database, projectId)).find((job) => job.id === cancelJob.id)?.status).toBe("cancelled");

        const fresh = await upload(page, panel, cancelledFile);
        expect([200, 202]).toContain(fresh.status);
        expect(fresh.key).not.toBe(failedCancel.key);
        const finalJobs = await readJobs(database, projectId);
        expect(finalJobs).toHaveLength(3);
        const freshJob = finalJobs.find((job) => job.requestKey === fresh.key)!;
        expect(freshJob.id).not.toBe(cancelJob.id);
        expect(freshJob.corpusSourceId).toBe(cancelJob.corpusSourceId);
        expect(publication(freshJob)).toBe("ready");
        const secondObject = await verifyObject(database, projectId, cancelledFile);
        const sources = await database.db.select({ id: database.schema.researchCorpusSources.id }).from(database.schema.researchCorpusSources)
          .where(eq(database.schema.researchCorpusSources.projectId, projectId));
        expect(sources).toHaveLength(2);

        await page.reload();
        await expect(cancelRow).toContainText("已取消");
        await expect(panel.getByRole("row").filter({ hasText: freshJob.publicId.slice(0, 8) })
          .getByRole("button", { name: "暂停", exact: true })).toBeVisible();
        await expect(panel.locator(".research-corpus-source-card")).toHaveCount(2);
        await capturePanel(page, panel, testInfo, "after-cancel-reupload", mode.hasTouch);
        expect(errors).toEqual([]);
        expect(blockedOrigins).toEqual([]);
        await writeFile(testInfo.outputPath("publication-evidence.json"), JSON.stringify({
          mode: mode.name, realApi: EXPORT_API_ORIGIN, database: "3307/subject_agent_test", objectRoot: OBJECT_ROOT,
          statuses: [failed.status, recovered.status, failedCancel.status, fresh.status],
          retryReusedKey: failed.key === recovered.key, cancelRetiredKey: failedCancel.key !== fresh.key,
          sourceCount: sources.length, jobCount: finalJobs.length,
          jobs: finalJobs.map((job) => ({ id: job.id, status: job.status, publicationStatus: publication(job),
            version: job.version, attempt: job.attempt, leased: job.leaseOwner !== null })),
          objects: [firstObject, secondObject], rootRestored: (await lstat(OBJECT_ROOT)).isDirectory(),
          browserErrors: errors.length, blockedRequests: blockedOrigins.length
        }, null, 2));
      } finally {
        await page.close();
        if (account) {
          const cleanup = await removeProjects(database, account.id);
          await removeExportAccounts(database, [account]);
          await writeFile(testInfo.outputPath("cleanup.json"), JSON.stringify({ ...cleanup, remainingUsers: 0,
            rootRestored: (await lstat(OBJECT_ROOT)).isDirectory() }, null, 2));
        }
      }
    });
  });
});

async function withPublicationFailure<T>(operation: () => Promise<T>): Promise<T> {
  expect(process.env.RESEARCH_OBJECT_STORE_DIR).toBe(OBJECT_ROOT);
  expect((await lstat(OBJECT_ROOT)).isDirectory(), "Never replace symlinks or unrelated roots").toBe(true);
  const backup = `${OBJECT_ROOT}.backup-${randomUUID()}`;
  const marker = `publication-browser-fault:${randomUUID()}`;
  await rename(OBJECT_ROOT, backup);
  let markerCreated = false;
  try {
    await writeFile(OBJECT_ROOT, marker, { flag: "wx" });
    markerCreated = true;
    return await operation();
  } finally {
    if (markerCreated) {
      expect((await lstat(OBJECT_ROOT)).isFile()).toBe(true);
      expect(await readFile(OBJECT_ROOT, "utf8")).toBe(marker);
      await unlink(OBJECT_ROOT);
    }
    await rename(backup, OBJECT_ROOT);
    expect((await lstat(OBJECT_ROOT)).isDirectory()).toBe(true);
  }
}

async function upload(page: Page, panel: Locator, file: { name: string; mimeType: string; buffer: Buffer }) {
  await panel.getByLabel("上传文献文件").setInputFiles(file);
  await panel.getByLabel("我确认有权将该文件用于本项目的科研分析。").check();
  const response = page.waitForResponse((item) => item.url().includes("/api/research-ingestions/upload") && item.request().method() === "POST");
  const submit = panel.getByRole("button", { name: /^(上传并进入摄取队列|重新上传同一文件)$/ });
  if (await page.evaluate(() => matchMedia("(pointer: coarse)").matches)) await submit.tap();
  else await submit.click();
  const result = await response;
  expect(new URL(result.url()).origin).toBe(EXPORT_API_ORIGIN);
  await result.finished();
  await expect(submit).not.toHaveText("正在校验并上传…");
  return { status: result.status(), key: result.request().headers()["x-idempotency-key"]! };
}

async function readJobs({ db, schema }: ExportDatabase, projectId: number) {
  return db.select().from(schema.researchIngestionJobs).where(eq(schema.researchIngestionJobs.projectId, projectId));
}
type Job = Awaited<ReturnType<typeof readJobs>>[number];
function publication(job: Job): string | undefined {
  return (job.checkpoint as { publication?: { status: string } } | null)?.publication?.status;
}
function expectPending(job: Job) {
  expect(publication(job)).toBe("pending");
  expect(job.status).toBe("queued");
  expect(job.attempt).toBe(0);
  expect(job.leaseOwner).toBeNull();
}

async function verifyObject({ db, schema }: ExportDatabase, projectId: number, file: { name: string; buffer: Buffer }) {
  const objects = await db.select().from(schema.researchSourceObjects).where(eq(schema.researchSourceObjects.projectId, projectId));
  const object = objects.find((item) => item.originalFilename === file.name)!;
  expect(object).toBeDefined();
  expect(object.storageKey).toMatch(/^sha256\/[0-9a-f]{2}\/[0-9a-f]{64}$/);
  const stored = await readFile(resolve(OBJECT_ROOT, object.storageKey));
  const digest = createHash("sha256").update(file.buffer).digest("hex");
  expect(stored.equals(file.buffer)).toBe(true);
  expect(object.sha256).toBe(digest);
  expect(Number(object.byteSize)).toBe(file.buffer.length);
  return { sha256: digest, byteSize: file.buffer.length, bytesVerified: true };
}

async function capturePanel(page: Page, panel: Locator, testInfo: TestInfo, state: string, touch: boolean) {
  const geometry = await panel.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { viewportWidth: innerWidth, documentWidth: document.documentElement.scrollWidth,
      coarsePointer: matchMedia("(pointer: coarse)").matches, panel: { left: rect.left, right: rect.right },
      controls: Array.from(element.querySelectorAll<HTMLElement>(".research-corpus-upload input:not([type=checkbox]), .research-corpus-upload select, .research-corpus-upload button, .research-corpus-source-card"))
        .map((control) => { const bounds = control.getBoundingClientRect(); return { left: bounds.left, right: bounds.right, height: bounds.height }; }) };
  });
  expect(geometry.documentWidth).toBe(geometry.viewportWidth);
  expect(geometry.coarsePointer).toBe(touch);
  expect(geometry.controls.every((control) => control.left >= geometry.panel.left - 1 && control.right <= geometry.panel.right + 1)).toBe(true);
  await writeFile(testInfo.outputPath(`${state}-geometry.json`), JSON.stringify(geometry, null, 2));
  for (const [name, selector] of [["upload", ".research-corpus-upload"], ["jobs", ".research-corpus-table"]] as const) {
    const target = panel.locator(selector);
    if (name === "jobs") await target.evaluate((element) => { element.scrollLeft = 0; });
    const path = testInfo.outputPath(`${state}-${name}.png`);
    await target.screenshot({ path, animations: "disabled" });
    await testInfo.attach(`${state}-${name}`, { path, contentType: "image/png" });
  }
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(touch);
  const table = panel.getByRole("region", { name: "摄取任务列表" });
  if (geometry.viewportWidth < 720) {
    expect(await table.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    await table.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
    expect(await table.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    if (touch) await expect(table.getByRole("button", { name: "取消", exact: true }).first()).toHaveCSS("min-height", "44px");
  }
}

async function createAccount({ db, schema }: ExportDatabase, username: string): Promise<ExportAccount> {
  const password = randomBytes(24).toString("base64url");
  const salt = randomBytes(16).toString("hex");
  return db.transaction(async (tx) => {
    const email = `${username}@example.invalid`;
    const [created] = await tx.insert(schema.users).values({ name: username, email, role: "user" });
    const id = Number(created.insertId);
    await tx.insert(schema.localUsers).values({ userId: id, username, displayName: username, email, role: "user",
      passwordHash: `${salt}:${scryptSync(password, salt, 64).toString("hex")}`, status: "active", emailVerifiedAt: new Date(), sessionVersion: 1 });
    return { id, username, password, role: "user" };
  });
}

async function removeProjects({ db, schema }: ExportDatabase, ownerId: number) {
  const projects = await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects).where(eq(schema.researchProjects.ownerId, ownerId));
  const ids = projects.map((project) => project.id);
  if (!ids.length) return { removedProjects: 0, remainingProjects: 0, removedObjects: 0, remainingObjects: 0, remainingJobs: 0, remainingSources: 0 };
  const objects = await db.select({ key: schema.researchSourceObjects.storageKey }).from(schema.researchSourceObjects).where(inArray(schema.researchSourceObjects.projectId, ids));
  await db.transaction(async (tx) => {
    await tx.delete(schema.researchChunkEmbeddings).where(inArray(schema.researchChunkEmbeddings.projectId, ids));
    await tx.delete(schema.researchSourceChunks).where(inArray(schema.researchSourceChunks.projectId, ids));
    await tx.update(schema.researchParsedBlocks).set({ parentBlockId: null }).where(inArray(schema.researchParsedBlocks.projectId, ids));
    await tx.delete(schema.researchParsedBlocks).where(inArray(schema.researchParsedBlocks.projectId, ids));
    await tx.delete(schema.researchCorpusSourceHeads).where(inArray(schema.researchCorpusSourceHeads.projectId, ids));
    await tx.delete(schema.researchIngestionJobs).where(inArray(schema.researchIngestionJobs.projectId, ids));
    await tx.delete(schema.researchCorpusSources).where(inArray(schema.researchCorpusSources.projectId, ids));
    await tx.delete(schema.sourceSnapshots).where(inArray(schema.sourceSnapshots.projectId, ids));
    await tx.delete(schema.researchSources).where(inArray(schema.researchSources.projectId, ids));
    await tx.delete(schema.researchSourceObjects).where(inArray(schema.researchSourceObjects.projectId, ids));
    await tx.delete(schema.researchParserVersions).where(inArray(schema.researchParserVersions.projectId, ids));
    await tx.delete(schema.researchCorpora).where(inArray(schema.researchCorpora.projectId, ids));
    await tx.delete(schema.projectMembers).where(inArray(schema.projectMembers.projectId, ids));
    await tx.delete(schema.researchProjects).where(inArray(schema.researchProjects.id, ids));
  });
  let removedObjects = 0;
  for (const { key } of objects) {
    expect(key).toMatch(/^sha256\/[0-9a-f]{2}\/[0-9a-f]{64}$/);
    const references = await db.select({ id: schema.researchSourceObjects.id }).from(schema.researchSourceObjects).where(eq(schema.researchSourceObjects.storageKey, key)).limit(1);
    if (!references.length) await unlink(resolve(OBJECT_ROOT, key)).then(() => { removedObjects++; }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  const remainingProjects = (await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects).where(eq(schema.researchProjects.ownerId, ownerId))).length;
  const remainingObjects = (await db.select({ id: schema.researchSourceObjects.id }).from(schema.researchSourceObjects).where(inArray(schema.researchSourceObjects.projectId, ids))).length;
  const remainingJobs = (await db.select({ id: schema.researchIngestionJobs.id }).from(schema.researchIngestionJobs).where(inArray(schema.researchIngestionJobs.projectId, ids))).length;
  const remainingSources = (await db.select({ id: schema.researchCorpusSources.id }).from(schema.researchCorpusSources).where(inArray(schema.researchCorpusSources.projectId, ids))).length;
  expect([remainingProjects, remainingObjects, remainingJobs, remainingSources]).toEqual([0, 0, 0, 0]);
  return { removedProjects: ids.length, removedObjects, remainingProjects, remainingObjects, remainingJobs, remainingSources };
}
