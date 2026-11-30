import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../backend/src/api/root";
import { writeFile } from "node:fs/promises";
import {
  EXPORT_BASE_URL, EXPORT_API_ORIGIN, exportEnvironmentEnabled, exportEnvironmentReason,
  openExportDatabase, loginExportAccount, procedureNames, procedureInput, readExportResponse
} from "./helpers/export-loop";
import { createResearchSearchFixture, removeResearchSearchFixture } from "./helpers/research-search-fixture";

type SearchResult = inferRouterOutputs<AppRouter>["researchCorpora"]["chunks"]["search"];
type SearchFixture = Awaited<ReturnType<typeof createResearchSearchFixture>>;
const procedure = "researchCorpora.chunks.search";
const modes = [
  { name: "desktop1280", viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  { name: "narrow390", viewport: { width: 390, height: 844 }, isMobile: false, hasTouch: false },
  { name: "touch390", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  { name: "touch320", viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true }
] as const;

test.skip(!exportEnvironmentEnabled, exportEnvironmentReason);
test.describe.configure({ retries: 0 });
test.use({ baseURL: EXPORT_BASE_URL, storageState: { cookies: [], origins: [] }, serviceWorkers: "block",
  trace: "off", video: "off", screenshot: "off" });

async function activate(locator: Locator, touch: boolean) {
  if (touch) await locator.tap();
  else await locator.click();
}

async function observeSearch(page: Page, query: string, action: () => Promise<unknown>) {
  const pending = page.waitForResponse((response) => procedureNames(response).includes(procedure)
    && procedureInput(response.request(), procedure)?.query === query);
  await action();
  return readExportResponse<SearchResult>(await pending, procedure);
}

async function assertSearchResult(region: Locator, data: SearchResult, fixture: SearchFixture) {
  const mode = region.getByRole("status", { name: "检索模式" });
  await expect(mode).toContainText(data.mode === "hybrid" ? "关键词 + 向量混合检索" : "关键词检索（向量暂时降级）");
  await expect(region.getByRole("article")).toHaveCount(data.items.length);
  if (!data.items.length) {
    await expect(region).toContainText(/没有找到/);
    return;
  }
  expect(data.items).toHaveLength(1);
  const item = data.items[0]!;
  expect(item).toMatchObject({ chunkId: fixture.chunkId, snapshotId: fixture.snapshotId,
    sourceTitle: fixture.title, originalFilename: fixture.filename, section: [fixture.section],
    locator: { ordinal: 0, pageStart: 2, pageEnd: 3, startOffset: 0, endOffset: fixture.content.length } });
  const source = region.getByLabel("分片来源");
  await expect(source.getByText(item.sourceTitle, { exact: true })).toBeVisible();
  await expect(source).toContainText(`文件：${item.originalFilename}`);
  await expect(source).toContainText(`快照 #${item.snapshotId} · chunk 1 · pp. 2-3 · § ${fixture.section} · chars 0-${fixture.content.length}`);
  await expect(region.getByRole("article")).toContainText(item.excerpt);
}

async function captureResults(page: Page, region: Locator, testInfo: TestInfo, name: string, touch: boolean) {
  await page.evaluate(async () => { await document.fonts.ready; });
  await region.evaluate((element) => window.scrollTo({ top: element.getBoundingClientRect().top + scrollY - 100,
    left: 0, behavior: "instant" }));
  const geometry = await region.evaluate((root) => {
    const bounds = root.getBoundingClientRect();
    const children = Array.from(root.querySelectorAll<HTMLElement>("*"));
    return {
      viewportWidth: innerWidth, clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth, touchPoints: navigator.maxTouchPoints,
      pageOverflowElements: document.documentElement.scrollWidth > innerWidth + 1
        ? Array.from(document.querySelectorAll<HTMLElement>("body *")).flatMap((element) => {
          const rect = element.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(element);
          const textOverflow = element.children.length === 0 && Array.from(range.getClientRects()).some((line) => line.right > innerWidth + 1);
          return rect.width > 0 && (rect.right > innerWidth + 1 || textOverflow || element.scrollWidth > element.clientWidth + 1)
            ? [{ tag: element.tagName, className: element.className, text: element.textContent?.slice(0, 80),
              ancestor: element.closest("section")?.getAttribute("aria-labelledby"), left: rect.left, right: rect.right,
              scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, overflowX: getComputedStyle(element).overflowX }] : [];
        }).slice(0, 25) : [],
      bounds: { left: bounds.left, right: bounds.right },
      overflow: children.flatMap((element) => {
        const rect = element.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(element);
        const textOverflow = Array.from(range.getClientRects()).some((line) => line.left < bounds.left - 1 || line.right > bounds.right + 1);
        return rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || element.scrollWidth > element.clientWidth + 1 || textOverflow
          ? [{ tag: element.tagName, text: element.textContent?.slice(0, 60), left: rect.left, right: rect.right }] : [];
      })
    };
  });
  await writeFile(testInfo.outputPath(`${name}-geometry.json`), JSON.stringify(geometry, null, 2));
  expect(geometry.viewportWidth).toBe(page.viewportSize()!.width);
  expect(geometry.touchPoints > 0).toBe(touch);
  expect(geometry.scrollWidth - geometry.clientWidth, "The entire page must fit its viewport, including academic sources").toBeLessThanOrEqual(1);
  expect(geometry.bounds.left).toBeGreaterThanOrEqual(0);
  expect(geometry.bounds.right).toBeLessThanOrEqual(geometry.viewportWidth);
  expect(geometry.overflow, "Long titles, filenames, locators and excerpts must fit the search result container").toEqual([]);
  const path = testInfo.outputPath(`${name}.png`);
  const screenshot = await page.screenshot({ path, fullPage: false, animations: "disabled", scale: "css" });
  expect(screenshot.readUInt32BE(16)).toBe(page.viewportSize()!.width);
  await testInfo.attach(name, { path, contentType: "image/png" });
}

for (const mode of modes) test.describe(mode.name, () => {
  test.use({ viewport: mode.viewport, isMobile: mode.isMobile, hasTouch: mode.hasTouch });
  test("real API mode, source metadata and empty scope appear in both search entries", async ({ page, context }, testInfo) => {
    test.setTimeout(90_000);
    const database = await openExportDatabase();
    let fixture: SearchFixture | undefined;
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await context.route((url) => ![EXPORT_BASE_URL, EXPORT_API_ORIGIN].includes(url.origin), (route) => route.abort("blockedbyclient"));
    try {
      fixture = await createResearchSearchFixture(database);
      await loginExportAccount(page, fixture.account);
      await page.goto(`/research/${fixture.projectId}`);
      const corpus = page.getByRole("region", { name: "长文献语料库" });
      await corpus.getByLabel("当前语料库").selectOption(String(fixture.corpusId));
      await corpus.getByLabel("语料库分片检索").fill(fixture.query);
      const corpusData = await observeSearch(page, fixture.query,
        () => activate(corpus.getByRole("button", { name: "检索", exact: true }), mode.hasTouch));
      expect(corpusData.mode, "No vectors are seeded; keyword hits must not be described as semantic search").toBe("keyword_fallback");
      const corpusResults = corpus.getByRole("region", { name: "语料库检索结果" });
      await assertSearchResult(corpusResults, corpusData, fixture);
      await expect(corpusResults.getByRole("status")).toContainText("范围：当前语料库");
      await captureResults(page, corpusResults, testInfo, "corpus-results", mode.hasTouch);

      const emptyData = await observeSearch(page, fixture.query,
        () => corpus.getByLabel("当前语料库").selectOption(String(fixture!.emptyCorpusId)));
      expect(emptyData.items).toEqual([]);
      await assertSearchResult(corpusResults, emptyData, fixture);
      await expect(corpusResults.getByLabel("分片来源")).toHaveCount(0);

      const picker = page.getByRole("region", { name: "关联全文证据区域" });
      await picker.getByLabel("全文证据检索", { exact: true }).fill(fixture.query);
      const evidenceData = await observeSearch(page, fixture.query,
        () => activate(picker.getByRole("button", { name: "检索全文分片", exact: true }), mode.hasTouch));
      expect(evidenceData).toEqual(corpusData);
      const evidenceResults = picker.getByRole("region", { name: "全文证据检索结果" });
      await assertSearchResult(evidenceResults, evidenceData, fixture);
      await expect(evidenceResults.getByRole("status")).toContainText("范围：本项目可访问语料库");
      await captureResults(page, evidenceResults, testInfo, "evidence-results", mode.hasTouch);
      await activate(evidenceResults.getByRole("button", { name: "选择该分片", exact: true }), mode.hasTouch);
      await expect(picker.getByRole("button", { name: "作为证据关联", exact: true })).toBeEnabled();

      const absentQuery = `absent${fixture.marker.replaceAll("-", "")}`;
      await picker.getByLabel("全文证据检索", { exact: true }).fill(absentQuery);
      const absentData = await observeSearch(page, absentQuery,
        () => activate(picker.getByRole("button", { name: "检索全文分片", exact: true }), mode.hasTouch));
      expect(absentData.items).toEqual([]);
      await assertSearchResult(evidenceResults, absentData, fixture);
      await expect(picker.getByRole("button", { name: "作为证据关联", exact: true })).toHaveCount(0);
      await captureResults(page, evidenceResults, testInfo, "evidence-empty", mode.hasTouch);
      const academicSource = page.getByRole("article").filter({ has: page.getByRole("heading", { name: fixture.title, exact: true }) });
      await captureResults(page, academicSource, testInfo, "academic-source-title", mode.hasTouch);
      expect(pageErrors).toEqual([]);
      await writeFile(testInfo.outputPath("search-contract.json"), JSON.stringify({
        source: "real local API; synthetic parsed corpus, no vector quality claim",
        projectId: fixture.projectId, chunkId: fixture.chunkId, corpusData, emptyData, evidenceData, absentData
      }, null, 2));
    } finally {
      await page.close();
      try { if (fixture) {
        await removeResearchSearchFixture(database, fixture);
        await writeFile(testInfo.outputPath("cleanup.json"), JSON.stringify({ removedProjectId: fixture.projectId,
          removedAccountId: fixture.account.id, remainingProjects: 0, remainingAccounts: 0 }));
      } }
      finally { await database.pool.end(); }
    }
  });
});
