import { expect, test, type Locator, type Page } from "@playwright/test";
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { eq, inArray } from "drizzle-orm";
import { researchIngestionFormatFixtures, researchIngestionPdfLiteralText } from "../../backend/tests/fixtures/research-ingestion-formats";
import { EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, loginExportAccount, removeExportAccounts, type ExportAccount, type ExportDatabase } from "./helpers/export-loop";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const fixtures = researchIngestionFormatFixtures();
test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block", trace: "off", video: "off" });

test.describe("local corpus format evidence", () => {
  test.describe.configure({ mode: "serial", retries: 0 });
  let worker: typeof import("../../backend/src/lib/research-ingestion-worker");
  let database: ExportDatabase;
  let workerDatabase: typeof import("../../backend/src/db/client");

  test.beforeAll(async ({ baseURL }) => {
    expect(process.env.DATABASE_URL, "write tests require the isolated 3307 database").toBe(TEST_DATABASE_URL);
    expect(baseURL).toBe(EXPORT_BASE_URL);
    expect(process.env.RESEARCH_OBJECT_STORE_DIR, "use the same private object directory as the local API").toBeTruthy();
    const embedding = await import("../../backend/src/lib/research-embedding");
    expect(embedding.resolveResearchEmbeddingConfig(), "embedding must be disabled explicitly").toBeNull();
    database = await openExportDatabase();
    workerDatabase = await import("../../backend/src/db/client");
    worker = await import("../../backend/src/lib/research-ingestion-worker");
    const [rows] = await database.pool.query("SELECT DATABASE() AS name");
    expect((rows as Array<{ name: string }>)[0]?.name).toBe("subject_agent_test");
  });

  test.afterAll(async () => {
    await database?.pool.end();
    await workerDatabase?.pool.end();
  });

  for (const mode of [
    { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false, widths: [1280] },
    { name: "narrow-window", viewport: { width: 390, height: 844 }, isMobile: false, hasTouch: false, widths: [390, 320] },
    { name: "touch", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, widths: [390, 320] }
  ]) test.describe(mode.name, () => {
    test.use({ viewport: mode.viewport, isMobile: mode.isMobile, hasTouch: mode.hasTouch });
    test("four uploads retain validated format, real parsed text and provenance after refresh", async ({ page, context }, testInfo) => {
      test.setTimeout(90_000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const marker = `e2e-corpus-${randomUUID()}`;
      const blockedOrigins: string[] = [];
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
        await page.getByRole("button", { name: "创建项目" }).click();
        await expect(page.getByRole("heading", { name: marker })).toBeVisible();
        const panel = page.getByRole("region", { name: "长文献语料库" });
        await panel.getByLabel("新建语料库").fill("Format provenance");
        await panel.getByRole("button", { name: "建立语料库" }).click();
        await expect(panel.getByRole("status", { name: "语料库操作结果" })).toContainText("语料库已建立");

        const jobs: string[] = [];
        for (const fixture of fixtures) {
          await test.step(fixture.name, async () => {
            const response = await upload(page, panel, {
              name: fixture.name, buffer: fixture.buffer,
              // Exercise the browser's empty MIME fallback for a valid TXT file.
              mimeType: fixture.mimeType === "text/plain" ? "" : fixture.mimeType
            });
            expect(response.status()).toBe(202);
            const uploaded = await response.json() as { job: { id: number; publicId: string }; corpusSourceId: number };
            jobs.push(uploaded.job.publicId.slice(0, 8));
            expect(await worker.runOneResearchIngestionJob({ owner: `metadata-e2e-${uploaded.job.id}` })).toBe("completed");
            const row = panel.getByRole("row").filter({ hasText: uploaded.job.publicId.slice(0, 8) });
            await expect(row).toContainText("已完成", { timeout: 20_000 });
            await expectFormat(panel, fixture);
            await row.getByRole("button", { name: "查看解析" }).click();
            await expect(panel.getByRole("article").filter({ hasText: fixture.expectedText })).toBeVisible();
            if (fixture.sourceKind === "pdf") {
              await expect(panel.getByRole("article").filter({ hasText: researchIngestionPdfLiteralText })).toBeVisible();
            }
          });
        }

        // A real TXT upload already exists. Its bytes must not be reinterpreted as Markdown.
        const text = fixtures[0]!;
        const conflict = await upload(page, panel, { name: "same-bytes.md", mimeType: "text/markdown", buffer: text.buffer });
        expect(conflict.status()).toBe(409);
        await expect(panel.getByRole("alert")).toContainText("格式");
        await expect(panel.getByText("same-bytes.md", { exact: true })).toHaveCount(0);
        await expect(panel.locator("tbody tr")).toHaveCount(4);

        const forged = await upload(page, panel, { name: "forged.pdf", mimeType: "application/pdf", buffer: text.buffer });
        expect(forged.status()).toBe(400);
        await expect(panel.getByRole("alert")).toContainText(/内容特征|MIME/);
        await expect(panel.locator("tbody tr")).toHaveCount(4);

        const replay = await upload(page, panel, { name: "renamed.txt", mimeType: "", buffer: text.buffer });
        expect(replay.status()).toBe(200);
        await expect(panel.getByRole("status", { name: "语料库操作结果" })).toContainText("已复用相同内容");
        await expect(panel.locator("tbody tr")).toHaveCount(4);
        await expectFormat(panel, text);

        await page.reload();
        for (const fixture of fixtures) await expectFormat(panel, fixture);
        await expect(panel.locator("tbody tr")).toHaveCount(4);
        for (const job of jobs) await expect(panel.getByRole("row").filter({ hasText: job })).toContainText("已完成");
        await panel.getByPlaceholder("在已完成的文献分片中检索").fill(fixtures[3]!.expectedText);
        await panel.getByRole("button", { name: "检索", exact: true }).click();
        await expect(panel.getByText("关键词检索（向量暂时降级）", { exact: true })).toBeVisible();
        await expect(panel.getByRole("article").filter({ hasText: fixtures[3]!.expectedText })).toBeVisible();
        const evidencePath = testInfo.outputPath("local-format-evidence.json");
        await writeFile(evidencePath, JSON.stringify({
          project: marker, jobs,
          formats: fixtures.map(({ name, mimeType, detectedFormat }) => ({ name, mimeType, detectedFormat })),
          modelCalls: "disabled; local parser and keyword retrieval only"
        }, null, 2));
        await testInfo.attach("local-format-evidence", { path: evidencePath, contentType: "application/json" });
        for (const width of mode.widths) {
          const viewport = { width, height: mode.viewport.height };
          const extraContext = width === mode.viewport.width ? null : await context.browser()!.newContext({
            baseURL: EXPORT_BASE_URL, viewport, isMobile: mode.isMobile, hasTouch: mode.hasTouch,
            storageState: await context.storageState(), serviceWorkers: "block"
          });
          const geometryPage = extraContext ? await extraContext.newPage() : page;
          try {
            if (extraContext) {
              await extraContext.route((url) => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async (route) => {
                blockedOrigins.push(new URL(route.request().url()).origin);
                await route.abort("blockedbyclient");
              });
              const session = await page.evaluate(() => Object.fromEntries(Object.entries(sessionStorage)));
              await geometryPage.addInitScript((entries) => {
                for (const [key, value] of Object.entries(entries)) sessionStorage.setItem(key, value);
              }, session);
              await geometryPage.goto(page.url());
            }
            const geometryPanel = geometryPage.getByRole("region", { name: "长文献语料库" });
            for (const fixture of fixtures) await expectFormat(geometryPanel, fixture);
            expect(await geometryPage.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
            const geometry = await geometryPanel.evaluate((section) => {
              const panelRect = section.getBoundingClientRect();
              const elements = Array.from(section.querySelectorAll<HTMLElement>(
                ".research-corpus-upload input, .research-corpus-upload select, .research-corpus-upload button, .research-corpus-source-card, .research-corpus-source-card p, .research-corpus-search input, .research-corpus-search button, .research-corpus-table"
              ));
              return {
                viewport: innerWidth, coarsePointer: matchMedia("(pointer: coarse)").matches,
                panel: { left: panelRect.left, right: panelRect.right },
                elements: elements.map((element) => {
                  const rect = element.getBoundingClientRect();
                  const container = element.closest(".research-corpus-source-card") ?? element.parentElement!;
                  const parent = (container === element ? element.parentElement! : container).getBoundingClientRect();
                  return { tag: element.tagName, text: element.textContent?.trim().slice(0, 180),
                    left: rect.left, right: rect.right, height: rect.height,
                    containerLeft: parent.left, containerRight: parent.right };
                })
              };
            });
            await writeFile(testInfo.outputPath(`corpus-geometry-${viewport.width}.json`), JSON.stringify(geometry, null, 2));
            for (const [name, target] of [
              ["upload", geometryPanel.getByLabel("当前语料库")],
              ["sources", geometryPanel.locator(".research-corpus-source-card").first()]
            ] as const) {
              await target.evaluate((element) => window.scrollTo({
                top: element.getBoundingClientRect().top + scrollY - 120, left: 0, behavior: "instant"
              }));
              const screenshot = testInfo.outputPath(`metadata-corpus-${name}-${viewport.width}.png`);
              await geometryPage.screenshot({ path: screenshot, fullPage: false, animations: "disabled" });
              await testInfo.attach(`corpus-${name}-${viewport.width}`, { path: screenshot, contentType: "image/png" });
              expect(await geometryPage.evaluate(() => matchMedia("(pointer: coarse)").matches), "screenshots must preserve the pointer mode").toBe(mode.hasTouch);
            }
            expect(geometry.coarsePointer).toBe(mode.hasTouch);
            expect(geometry.elements.filter((element) => element.left < geometry.panel.left - 1
              || element.right > geometry.panel.right + 1 || element.left < element.containerLeft - 1
              || element.right > element.containerRight + 1), "source formats, cards and controls must fit within their containers").toEqual([]);
            const table = geometryPanel.getByRole("region", { name: "摄取任务列表" });
            if (width < 720) {
              expect(await table.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
              await table.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
              expect(await table.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
              const preview = table.getByRole("button", { name: "查看解析" }).first();
              if (mode.hasTouch) await preview.tap();
              else await preview.click();
              await expect(geometryPanel.getByText("解析抽样", { exact: true })).toBeVisible();
              await table.evaluate((element) => { element.scrollLeft = 0; });
            }
          } finally { await extraContext?.close(); }
        }
        expect(errors).toEqual([]);
        expect(blockedOrigins).toEqual([]);
      } finally {
        await page.close();
        if (account) {
          await removeCorpusProjects(database, account.id);
          await removeExportAccounts(database, [account]);
          await writeFile(testInfo.outputPath("cleanup.json"), JSON.stringify({
            marker, removedUserId: account.id, remainingUsers: 0, remainingProjects: 0
          }, null, 2));
        }
      }
    });
  });
});

async function upload(page: Page, panel: Locator, file: { name: string; mimeType: string; buffer: Buffer }) {
  await panel.getByLabel("上传文献文件").setInputFiles(file);
  if (file.mimeType === "") {
    // Playwright infers text/plain for an empty payload MIME. Recreate the real
    // browser File with an empty type to exercise the application's fallback.
    await panel.getByLabel("上传文献文件").evaluate(async (input: HTMLInputElement) => {
      const selected = input.files![0]!;
      const transfer = new DataTransfer();
      transfer.items.add(new File([await selected.arrayBuffer()], selected.name, { type: "" }));
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  expect(await panel.getByLabel("上传文献文件").evaluate((input: HTMLInputElement) => input.files?.[0]?.type)).toBe(file.mimeType);
  await panel.getByLabel("我确认有权将该文件用于本项目的科研分析。").check();
  const response = page.waitForResponse((item) => item.url().includes("/api/research-ingestions/upload") && item.request().method() === "POST");
  const submit = panel.getByRole("button", { name: "上传并进入摄取队列" });
  if (await page.evaluate(() => matchMedia("(pointer: coarse)").matches)) await submit.tap();
  else await submit.click();
  const result = await response;
  expect(new URL(result.url()).origin).toBe(EXPORT_API_ORIGIN);
  return result;
}

async function expectFormat(panel: Locator, fixture: typeof fixtures[number]) {
  const card = panel.locator(".research-corpus-source-card").filter({
    has: panel.page().getByText(fixture.name, { exact: true })
  });
  await expect(card).toHaveCount(1);
  await expect(card).toContainText(`${fixture.detectedFormat} · ${fixture.mimeType}`);
}

async function createAccount({ db, schema }: ExportDatabase, username: string): Promise<ExportAccount> {
  const password = randomBytes(24).toString("base64url");
  const salt = randomBytes(16).toString("hex");
  return db.transaction(async (tx) => {
    const email = `${username}@example.invalid`;
    const [created] = await tx.insert(schema.users).values({ name: username, email, role: "user" });
    const id = Number(created.insertId);
    await tx.insert(schema.localUsers).values({
      userId: id, username, displayName: username, email, role: "user",
      passwordHash: `${salt}:${scryptSync(password, salt, 64).toString("hex")}`,
      status: "active", emailVerifiedAt: new Date(), sessionVersion: 1
    });
    return { id, username, password, role: "user" };
  });
}

async function removeCorpusProjects({ db, schema }: ExportDatabase, ownerId: number) {
  const projects = await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
    .where(eq(schema.researchProjects.ownerId, ownerId));
  const ids = projects.map((project) => project.id);
  if (!ids.length) return;
  const objects = await db.select({ key: schema.researchSourceObjects.storageKey }).from(schema.researchSourceObjects)
    .where(inArray(schema.researchSourceObjects.projectId, ids));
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
  for (const { key } of objects) {
    const references = await db.select({ id: schema.researchSourceObjects.id }).from(schema.researchSourceObjects)
      .where(eq(schema.researchSourceObjects.storageKey, key)).limit(1);
    if (!references.length && /^sha256\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(key)) {
      await unlink(resolve(process.env.RESEARCH_OBJECT_STORE_DIR!, key)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
  expect(await db.select({ id: schema.researchProjects.id }).from(schema.researchProjects)
    .where(eq(schema.researchProjects.ownerId, ownerId))).toEqual([]);
}
