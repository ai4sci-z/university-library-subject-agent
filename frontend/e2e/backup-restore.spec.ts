import { expect, test, type Response } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { BACKUP_TEST_DATABASE_URL, prepareBackupRestoreFixture, type BackupRestoreFixture } from "../../backend/tests/fixtures/backup-restore-fixture";

const baseUrl = "http://127.0.0.1:5194";
const apiOrigin = "http://127.0.0.1:8794";
const enabled = process.env.E2E_BASE_URL === baseUrl && process.env.DATABASE_URL === BACKUP_TEST_DATABASE_URL;
test.skip(!enabled, "Requires isolated MySQL3307 and a dedicated5194 frontend pointing to8794");
test.describe.configure({ retries: 0 });
test.use({ baseURL: baseUrl, viewport: { width: 1280, height: 900 }, storageState: { cookies: [], origins: [] },
  serviceWorkers: "block", screenshot: "off", trace: "off", video: "off" });

function procedures(response: Response) {
  return new URL(response.url()).pathname.replace(/^\/trpc\//, "").split(",");
}

async function data<T>(response: Response, procedure: string): Promise<T> {
  expect(new URL(response.url()).origin).toBe(apiOrigin);
  expect(response.status()).toBe(200);
  const index = procedures(response).indexOf(procedure);
  expect(index).toBeGreaterThanOrEqual(0);
  const body = await response.json();
  const result = Array.isArray(body) ? body[index] : body;
  expect(result.error, `${procedure} failed`).toBeUndefined();
  expect(result.result).toBeDefined();
  return result.result.data as T;
}

test("restored account, resource and parsed corpus remain usable through real pages", async ({ page, context }, testInfo) => {
  test.setTimeout(180_000);
  let fixture: BackupRestoreFixture | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await context.route((url) => ![baseUrl, apiOrigin].includes(url.origin), (route) => route.abort("blockedbyclient"));
  try {
    fixture = await prepareBackupRestoreFixture();
    await fixture.backupRestore();
    await fixture.startRestoredApp(8794);
    await page.goto("/login?role=user&returnTo=%2Fresources");
    await page.getByLabel("用户名", { exact: true }).fill(fixture.credentials.username);
    await page.getByPlaceholder("输入密码", { exact: true }).fill(fixture.credentials.password);
    await page.locator(".auth-agreement input").check();
    const loggedIn = page.waitForResponse((response) => procedures(response).includes("localAuth.login"));
    await page.getByRole("button", { name: "登录", exact: true }).click();
    expect((await loggedIn).status()).toBe(200);
    await expect(page).toHaveURL(`${baseUrl}/resources`);
    await page.getByPlaceholder("搜索资源标题、作者或关键词").fill("quartzrestore");
    const resourceSearch = page.waitForResponse((response) => procedures(response).includes("resources.list") && response.url().includes("quartzrestore"));
    await page.locator(".search-row").getByRole("button", { name: "搜索", exact: true }).click();
    const resourceData = await data<{ items: { id: number }[] }>(await resourceSearch, "resources.list");
    expect(resourceData.items.map((item) => item.id)).toContain(fixture.seed.resourceId);
    const resource = page.locator(".resource-card").filter({ has: page.getByRole("heading", { name: "SW19 quartzrestore resource", exact: true }) });
    await expect(resource).toBeVisible();
    await resource.scrollIntoViewIfNeeded();
    await expect(resource.getByRole("heading")).toBeInViewport();
    await expect(resource).toHaveCSS("opacity", "1");
    await page.screenshot({ path: testInfo.outputPath("restored-resource.png"), fullPage: false, animations: "disabled" });

    await page.goto(`/research/${fixture.seed.projectId}`);
    await expect(page.getByRole("heading", { name: "SW19 quartzrestore research", exact: true })).toBeVisible();
    const corpus = page.getByRole("region", { name: "长文献语料库" });
    await corpus.getByLabel("当前语料库").selectOption(String(fixture.seed.corpusId));
    await corpus.getByLabel("语料库分片检索").fill("quartzrestore");
    const searched = page.waitForResponse((response) => procedures(response).includes("researchCorpora.chunks.search"));
    await corpus.getByRole("button", { name: "检索", exact: true }).click();
    const search = await data<{ mode: string; items: { chunkId: number; sourceTitle: string; originalFilename: string }[] }>(
      await searched, "researchCorpora.chunks.search");
    expect(search.mode).toBe("keyword_fallback");
    expect(search.items.length).toBeGreaterThan(0);
    expect(search.items.every((item) => item.originalFilename === "sw19-source.md")).toBe(true);
    const results = corpus.getByRole("region", { name: "语料库检索结果" });
    await expect(results.getByRole("status", { name: "检索模式" })).toContainText("关键词检索");
    await expect(results).toContainText("sw19-source.md");
    await results.evaluate((element) => window.scrollTo({ top: element.getBoundingClientRect().top + scrollY - 100, behavior: "instant" }));
    await page.screenshot({ path: testInfo.outputPath("restored-corpus.png"), fullPage: false, animations: "disabled" });
    await page.reload();
    await expect(page.getByRole("heading", { name: "SW19 quartzrestore research", exact: true })).toBeVisible();
    expect(pageErrors).toEqual([]);
    fixture.report.browser = { login: true, resourceVisible: true, corpusSearchMode: search.mode,
      corpusHits: search.items.length, originalFilename: "sw19-source.md", refresh: true, externalRequests: 0 };
  } finally {
    await page.close();
    if (fixture) {
      await fixture.cleanup();
      await writeFile(testInfo.outputPath("restore-browser-report.json"), await readFile(fixture.reportPath));
    }
  }
});
