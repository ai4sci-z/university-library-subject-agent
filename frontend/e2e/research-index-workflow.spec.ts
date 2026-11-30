import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { and, eq, inArray } from "drizzle-orm";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, loginExportAccount, removeExportAccounts, procedureNames, procedureInput,
  readExportResponse, type ExportAccount, type ExportDatabase
} from "./helpers/export-loop";
import { createResearchSearchAccount, removeResearchSearchFixture } from "./helpers/research-search-fixture";
import { startResearchIndexEmbeddingStub } from "./helpers/research-index-stub";

type Indexes = inferRouterOutputs<AppRouter>["researchCorpora"]["indexes"];
type Search = inferRouterOutputs<AppRouter>["researchCorpora"]["chunks"]["search"];
const testDatabase = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const modes = [
  { name: "desktop", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false,
    failure: true, errorCode: "server_error", errorMessage: "向量构建暂时失败" },
  { name: "narrow", viewport: { width: 390, height: 844 }, isMobile: false, hasTouch: false,
    failure: "timeout", errorCode: "timeout", errorMessage: "向量服务响应超时" },
  { name: "touch", viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true,
    failure: "disconnect", errorCode: "network", errorMessage: "向量服务连接中断" }
] as const;

test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ mode: "serial", retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
  trace: "off", video: "off", screenshot: "off" });

let database: ExportDatabase;
let backendDatabase: typeof import("../../backend/src/db/client");
let indexWorker: typeof import("../../backend/src/lib/research-index-worker");
let ingestionWorker: typeof import("../../backend/src/lib/research-ingestion-worker");
let stub: Awaited<ReturnType<typeof startResearchIndexEmbeddingStub>>;

test.beforeAll(async () => {
  expect(process.env.DATABASE_URL).toBe(testDatabase);
  expect(process.env.RESEARCH_OBJECT_STORE_DIR).toBe("/tmp/subject-agent-index-objects");
  const embedding = await import("../../backend/src/lib/research-embedding");
  expect(embedding.resolveResearchEmbeddingConfig()).toMatchObject({ provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:8792/v1", apiKey: "local-index-contract-key", model: "local-index-contract",
    modelVersion: "local-index-v1", maxAttempts: 1, timeoutMs: 1_000 });
  stub = await startResearchIndexEmbeddingStub();
  database = await openExportDatabase();
  backendDatabase = await import("../../backend/src/db/client");
  indexWorker = await import("../../backend/src/lib/research-index-worker");
  ingestionWorker = await import("../../backend/src/lib/research-ingestion-worker");
});

test.afterAll(async () => {
  await stub?.close();
  await database?.pool.end();
  await backendDatabase?.pool.end();
});

async function activate(locator: Locator, touch: boolean) {
  if (touch) await locator.tap();
  else await locator.click();
}

async function observe<T>(page: Page, procedure: string, action: () => Promise<unknown>) {
  const pending = page.waitForResponse((response) => procedureNames(response).includes(procedure));
  await action();
  const response = await pending;
  return { data: await readExportResponse<T>(response, procedure), input: procedureInput(response.request(), procedure) };
}

async function capture(page: Page, panel: Locator, testInfo: TestInfo, name: string, touch: boolean) {
  await page.evaluate(async () => { await document.fonts.ready; });
  const geometry = await panel.evaluate((root) => {
    const bounds = root.getBoundingClientRect();
    return { width: innerWidth, touch: navigator.maxTouchPoints > 0,
      scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
      overflow: Array.from(root.querySelectorAll<HTMLElement>("*")).flatMap((element) => {
        const rect = element.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(element);
        const textOverflow = Array.from(range.getClientRects()).some((line) => line.left < bounds.left - 1 || line.right > bounds.right + 1);
        return rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || element.scrollWidth > element.clientWidth + 1 || textOverflow
          ? [{ tag: element.tagName, text: element.textContent?.slice(0, 50) }] : [];
      }) };
  });
  expect(geometry.width).toBe(page.viewportSize()!.width);
  expect(geometry.touch).toBe(touch);
  expect(geometry.scrollWidth - geometry.clientWidth, "The entire page must fit its viewport, including academic sources").toBeLessThanOrEqual(1);
  expect(geometry.overflow).toEqual([]);
  await panel.evaluate((element) => window.scrollTo({ top: element.getBoundingClientRect().top + scrollY - 100,
    left: 0, behavior: "instant" }));
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: false, scale: "css", animations: "disabled" });
  await testInfo.attach(name, { path, contentType: "image/png" });
  await writeFile(testInfo.outputPath(`${name}-geometry.json`), JSON.stringify(geometry, null, 2));
}

for (const mode of modes) test.describe(mode.name, () => {
  test.use({ viewport: mode.viewport, isMobile: mode.isMobile, hasTouch: mode.hasTouch });
  test("real upload, failed index, repair, reuse, cancellation and search provenance", async ({ page, context }, testInfo) => {
    test.setTimeout(150_000);
    let account: ExportAccount | undefined;
    let projectId: number | undefined;
    const pageErrors: string[] = [];
    const deniedOrigins: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await context.route((url) => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), async (route) => {
      deniedOrigins.push(new URL(route.request().url()).origin);
      await route.abort("blockedbyclient");
    });
    try {
      stub.setFailure(true);
      account = await createResearchSearchAccount(database);
      await loginExportAccount(page, account);
      await page.goto("/research");
      const title = `索引验收-${randomUUID().slice(0, 8)}`;
      await page.getByLabel("项目名称").fill(title);
      const created = await observe<{ id: number }>(page, "researchProjects.create",
        () => activate(page.getByRole("button", { name: "创建项目", exact: true }), mode.hasTouch));
      projectId = created.data.id;
      await expect(page.getByRole("heading", { name: title })).toBeVisible();
      const corpus = page.getByRole("region", { name: "长文献语料库" });
      await corpus.getByLabel("新建语料库").fill("真实上传语料");
      const corpusCreated = await observe<{ id: number }>(page, "researchCorpora.create",
        () => activate(corpus.getByRole("button", { name: "建立语料库", exact: true }), mode.hasTouch));
      const corpusId = corpusCreated.data.id;
      const filename = `${"LongSourceFilename".repeat(8)}.md`;
      const query = `IndexToken${randomUUID().replaceAll("-", "")}`;
      const content = `# 来源定位验收\n\n${query} 已授权文献中的真实段落。${"UnbrokenExcerpt".repeat(18)}\n`;
      await corpus.getByLabel("上传文献文件").setInputFiles({ name: filename, mimeType: "text/markdown", buffer: Buffer.from(content) });
      await corpus.getByLabel("我确认有权将该文件用于本项目的科研分析。").check();
      const uploadedResponse = page.waitForResponse((response) => response.url().startsWith(`${EXPORT_API_ORIGIN}/api/research-ingestions/upload`));
      await activate(corpus.getByRole("button", { name: "上传并进入摄取队列" }), mode.hasTouch);
      const uploaded = await uploadedResponse;
      expect(uploaded.status()).toBe(202);
      const upload = await uploaded.json() as { job: { id: number; publicId: string }; corpusSourceId: number };
      const { schema, db } = database;
      const queued = await db.select({ id: schema.researchIngestionJobs.id }).from(schema.researchIngestionJobs)
        .where(inArray(schema.researchIngestionJobs.status, ["queued", "running"]));
      expect(queued, "Never let the ingestion worker consume another test's job").toEqual([{ id: upload.job.id }]);
      expect(await ingestionWorker.runOneResearchIngestionJob({ owner: `index-ui-${upload.job.id}` })).toBe("completed");
      await expect(corpus.getByRole("row").filter({ hasText: upload.job.publicId.slice(0, 8) })).toContainText("已完成", { timeout: 20_000 });
      const indexes = corpus.getByRole("region", { name: "向量索引", exact: true });
      const failedCount = indexes.getByLabel("索引分片统计").locator("div").filter({ has: page.getByText("失败", { exact: true }) }).locator("dd");
      await expect(failedCount).toHaveText("1");

      await corpus.getByLabel("语料库分片检索").fill("absent-before-index");
      const before = await observe<Search>(page, "researchCorpora.chunks.search",
        () => activate(corpus.getByRole("button", { name: "检索", exact: true }), mode.hasTouch));
      expect(before.data).toMatchObject({ mode: "keyword_fallback", items: [] });
      const corpusResults = corpus.getByRole("region", { name: "语料库检索结果" });
      await expect(corpusResults.getByRole("status", { name: "检索模式" })).toContainText("关键词检索（向量暂时降级）");
      await expect(corpusResults).toContainText("没有找到");

      await page.getByLabel("文稿名称").fill("来源验收文稿");
      await activate(page.getByRole("button", { name: "创建第一份文稿" }), mode.hasTouch);
      await expect(page.getByText("当前版本 v1")).toBeVisible();
      await page.getByLabel("主张内容").fill("检索保留可核验的来源。");
      await activate(page.getByRole("button", { name: "保存主张", exact: true }), mode.hasTouch);
      const picker = page.getByRole("region", { name: "关联全文证据区域" });
      await picker.getByLabel("全文证据检索", { exact: true }).fill(query);
      const evidenceBefore = await observe<Search>(page, "researchCorpora.chunks.search",
        () => activate(picker.getByRole("button", { name: "检索全文分片", exact: true }), mode.hasTouch));
      expect(evidenceBefore.data.mode).toBe("keyword_fallback");
      expect(evidenceBefore.data.items).toHaveLength(1);
      expect(evidenceBefore.data.items[0]).toMatchObject({ sourceTitle: filename, originalFilename: filename, section: ["来源定位验收"] });
      const evidenceResults = picker.getByRole("region", { name: "全文证据检索结果" });
      await expect(evidenceResults.getByLabel("分片来源")).toContainText(filename);

      const enqueue = () => observe<Indexes["enqueue"]>(page, "researchCorpora.indexes.enqueue",
        () => activate(indexes.getByRole("button", { name: "构建/补建索引", exact: true }), mode.hasTouch));
      const row = (id: string) => indexes.getByRole("listitem").filter({ hasText: id.slice(0, 8) });
      stub.setFailure(mode.failure);
      const first = await enqueue();
      expect(first.input).toMatchObject({ projectId, corpusId });
      expect(first.input?.requestKey).toMatch(/^[0-9a-f-]{36}$/);
      const failedJob = first.data.items[0]!;
      expect(await indexWorker.runOneResearchIndex({ runId: failedJob.id })).toMatchObject({ jobId: failedJob.id, status: "failed" });
      await expect(row(failedJob.publicId)).toContainText("构建失败", { timeout: 15_000 });
      await expect(row(failedJob.publicId)).toContainText(mode.errorMessage);
      const [persistedFailure] = await db.select({ errorCode: schema.researchIndexJobs.errorCode })
        .from(schema.researchIndexJobs).where(eq(schema.researchIndexJobs.id, failedJob.id));
      expect(persistedFailure?.errorCode).toBe(mode.errorCode);
      await expect(page.locator("body")).not.toContainText("private-provider-detail-must-not-render");
      await expect(indexes).not.toContainText("8792");
      await expect(indexes).not.toContainText("local-index-contract");
      await capture(page, indexes, testInfo, `index-${mode.errorCode}`, mode.hasTouch);

      stub.setFailure(false);
      const repair = await observe<Indexes["enqueue"]>(page, "researchCorpora.indexes.enqueue",
        () => activate(row(failedJob.publicId).getByRole("button", { name: "重新提交", exact: true }), mode.hasTouch));
      expect(repair.input).toMatchObject({ projectId, corpusId, corpusSourceId: upload.corpusSourceId });
      const repaired = repair.data.items[0]!;
      expect(repaired.id).not.toBe(failedJob.id);
      expect(await indexWorker.runOneResearchIndex({ runId: repaired.id })).toMatchObject({ jobId: repaired.id, status: "completed" });
      await expect(row(repaired.publicId)).toContainText("已完成", { timeout: 15_000 });
      await expect(failedCount).toHaveText("0");
      // Both existing searches must refresh when the indexing task reaches its terminal state.
      for (const results of [corpusResults, evidenceResults]) {
        await expect(results.getByRole("status", { name: "检索模式" })).toContainText("关键词 + 向量混合检索", { timeout: 15_000 });
        await expect(results.getByLabel("分片来源")).toContainText(filename);
      }
      await capture(page, indexes, testInfo, "index-repaired", mode.hasTouch);
      await capture(page, corpusResults, testInfo, "corpus-hybrid", mode.hasTouch);
      await capture(page, evidenceResults, testInfo, "evidence-hybrid", mode.hasTouch);

      const reuse = await enqueue();
      const reused = reuse.data.items[0]!;
      const indexedText = evidenceBefore.data.items[0]!.excerpt;
      const beforeReuse = stub.requestCountContaining(indexedText);
      expect(beforeReuse).toBeGreaterThan(0);
      expect(await indexWorker.runOneResearchIndex({ runId: reused.id })).toMatchObject({ status: "completed" });
      // This worker must reuse its stored vector. Later browser query vectors are separate requests.
      expect(stub.requestCountContaining(indexedText)).toBe(beforeReuse);
      await expect(row(reused.publicId)).toContainText("复用 1", { timeout: 15_000 });
      const cancellable = (await enqueue()).data.items[0]!;
      await expect(row(cancellable.publicId)).toContainText("等待构建");
      const cancelled = await observe<Indexes["cancel"]>(page, "researchCorpora.indexes.cancel",
        () => activate(row(cancellable.publicId).getByRole("button", { name: "取消构建", exact: true }), mode.hasTouch));
      expect(cancelled.input).toMatchObject({ projectId, jobId: cancellable.id, expectedVersion: cancellable.version });
      await expect(row(cancellable.publicId)).toContainText("已取消");
      await expect(indexes.getByRole("status", { name: "索引操作结果" })).toContainText("已完成的向量仍然保留");
      expect(await indexWorker.runOneResearchIndex({ runId: cancellable.id })).toEqual({ status: "idle" });

      if (mode.name === "desktop") {
        const [template] = await db.select().from(schema.researchIndexJobs).where(eq(schema.researchIndexJobs.id, cancellable.id));
        const { id: _id, ...base } = template!;
        await db.insert(schema.researchIndexJobs).values(Array.from({ length: 21 }, (_, index) => ({ ...base,
          publicId: randomUUID(), requestKey: randomUUID(), status: index === 0 ? "failed" as const : "cancelled" as const,
          activeKey: null, errorCode: index === 0 ? "build_failed" : "cancelled" })));
        const offPage = (await enqueue()).data.items[0]!;
        await expect(indexes.getByRole("navigation", { name: "索引任务分页" })).toBeVisible();
        const pageTwo = await observe<Indexes["status"]>(page, "researchCorpora.indexes.status",
          () => indexes.getByRole("button", { name: "索引任务下一页" }).click());
        expect(pageTwo.input).toMatchObject({ page: 2, pageSize: 20 });
        expect(pageTwo.data.activeCount).toBe(1);
        expect(pageTwo.data.items.every((job) => job.status !== "queued" && job.status !== "running")).toBe(true);
        expect(await indexWorker.runOneResearchIndex({ runId: offPage.id })).toMatchObject({ status: "completed" });
        await expect(indexes).toContainText("进行中 0 条", { timeout: 15_000 });
        await expect(indexes.getByRole("navigation", { name: "索引任务分页" })).toContainText("第 2 / 2 页");
        const pageFailure = pageTwo.data.items.find((job) => job.status === "failed")!;
        expect(pageFailure).toBeDefined();
        const retryOld = await observe<Indexes["enqueue"]>(page, "researchCorpora.indexes.enqueue",
          () => row(pageFailure.publicId).getByRole("button", { name: "重新提交" }).click());
        expect(retryOld.input).toMatchObject({ corpusSourceId: upload.corpusSourceId });
        expect(await indexWorker.runOneResearchIndex({ runId: retryOld.data.items[0]!.id })).toMatchObject({ status: "completed" });
        await expect(indexes.getByRole("navigation", { name: "索引任务分页" })).toContainText("第 1 / 2 页");
        await db.update(schema.projectMembers).set({ role: "viewer" }).where(and(
          eq(schema.projectMembers.projectId, projectId), eq(schema.projectMembers.userId, account.id)));
        await page.reload();
        await expect(indexes.getByLabel("索引分片统计")).toBeVisible();
        await expect(indexes.getByRole("button", { name: "构建/补建索引", exact: true })).toHaveCount(0);
        await expect(indexes.getByRole("button", { name: "重新提交", exact: true })).toHaveCount(0);
        await expect(indexes.getByRole("button", { name: "取消构建", exact: true })).toHaveCount(0);
        await db.update(schema.projectMembers).set({ role: "editor" }).where(and(
          eq(schema.projectMembers.projectId, projectId), eq(schema.projectMembers.userId, account.id)));
        await page.reload();
        await expect(indexes.getByRole("button", { name: "构建/补建索引", exact: true })).toBeEnabled();
      }
      expect(pageErrors).toEqual([]);
      expect(deniedOrigins).toEqual([]);
      await writeFile(testInfo.outputPath("index-workflow.json"), JSON.stringify({
        projectId, corpusId, ingestionId: upload.job.id,
        failedJobId: failedJob.id, repairedJobId: repaired.id, reusedJobId: reused.id, cancelledJobId: cancellable.id,
        initialMode: before.data.mode, finalMode: "hybrid", stubRequests: stub.requestCount(),
        scope: "real local HTTP/API/MySQL and uploaded Markdown; fixed local vectors verify protocol, not semantic quality"
      }, null, 2));
    } finally {
      await page.close();
      if (account && projectId) {
        await removeResearchSearchFixture(database, { account, projectId });
        await writeFile(testInfo.outputPath("cleanup.json"), JSON.stringify({ removedProjectId: projectId,
          removedAccountId: account.id, remainingProjects: 0, remainingAccounts: 0 }));
      }
      else if (account) await removeExportAccounts(database, [account]);
    }
  });
});
