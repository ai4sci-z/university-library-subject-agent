import { expect, test, type Page, type Route } from "@playwright/test";

type Job = { id: number; publicId: string; status: string; publicationStatus?: "legacy" | "pending" | "ready" | "invalid";
  projectId: number; corpusId: number; corpusSourceId: number; version: number; phase: string; processedBlocks: number; processedChunks: number };
const job = (id: number, status: string, publicationStatus?: Job["publicationStatus"]): Job => ({
  id, publicId: `upload-${id}-fixture`, projectId: 10, corpusId: 20, corpusSourceId: 30 + id,
  status, publicationStatus, version: 1, phase: "queued", processedBlocks: 0, processedChunks: 0
});
const file = { name: "pending-research.txt", mimeType: "text/plain", buffer: Buffer.from("same private research file") };

async function fixture(page: Page, options: { jobs?: Job[]; alwaysFail?: boolean; networkFailure?: boolean } = {}) {
  const uploads: { key: string; projectId: number; corpusId: number; body: string }[] = [];
  const actions: string[] = [];
  const jobs = options.jobs ?? [];
  let sourceVisible = false;
  let sourceReads = 0;
  let jobReads = 0;
  const baseOrigin = new URL(test.info().project.use.baseURL!).origin;
  // API routes below are fulfilled locally. Every other host/port, including daily APIs, is blocked.
  await page.context().route((url) => url.origin !== baseOrigin || /^\/(trpc|api)(\/|$)/.test(url.pathname), (route) => route.abort());
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900001", name: "Upload UI fixture", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "upload-ui-fixture-token");
  });
  await page.route("**/api/research-ingestions/upload?**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    uploads.push({ key: request.headers()["x-idempotency-key"]!, projectId: Number(url.searchParams.get("projectId")),
      corpusId: Number(url.searchParams.get("corpusId")), body: request.postDataBuffer()!.toString() });
    sourceVisible = true;
    if (!jobs.length) jobs.push(job(1, "queued", "pending"));
    if (options.alwaysFail || uploads.length === 1) {
      if (options.networkFailure) return route.abort("failed");
      return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ message: "文件暂未完成上传，请重传同一文件。" }) });
    }
    jobs[0] = { ...jobs[0]!, publicationStatus: "ready", version: 2 };
    await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ corpusSourceId: 31, job: jobs[0], idempotent: true }) });
  });
  await page.route("**/trpc/**", async (route: Route) => {
    const url = new URL(route.request().url());
    const names = decodeURIComponent(url.pathname.split("/trpc/")[1]!).split(",");
    const inputs = JSON.parse(url.searchParams.get("input") ?? route.request().postData() ?? "{}");
    const replies = names.map((name, index) => {
      const input = inputs[index] ?? {};
      if (name === "auth.oauthMe") return { user: null };
      if (name === "localAuth.currentUser") return { id: 900001, name: "Upload UI fixture", role: "user" };
      if (name === "researchProjects.byId") return { id: input.projectId, title: "Upload publication fixture", status: "active", role: "owner", version: 1 };
      if (name === "researchCorpora.list") return { items: [{ id: 20, name: "Corpus A", status: "active" }, { id: 21, name: "Corpus B", status: "active" }] };
      if (name === "researchCorpora.ingestions.list") { jobReads++; return { items: jobs }; }
      if (name === "researchCorpora.sources.list") {
        sourceReads++;
        return { items: sourceVisible ? [{ id: 31, corpusId: 20, sourceId: 1, snapshotId: 1, objectId: 1, status: "queued", version: 1,
          originalFilename: file.name, mediaType: "text/plain", detectedFormat: "txt", byteSize: file.buffer.length }] : [] };
      }
      if (name.startsWith("researchCorpora.ingestions.") && name !== "researchCorpora.ingestions.list") {
        actions.push(name.split(".").at(-1)!);
        const item = jobs.find((value) => value.id === input.ingestionId)!;
        item.status = "cancelled"; item.version++;
        return item;
      }
      if (name === "researchCorpora.indexes.status") return { items: [], total: 0, activeCount: 0, configured: false,
        summary: { total: 0, ready: 0, failed: 0, pending: 0 } };
      if (name === "researchSummaries.list") return { items: [], processing: { enabled: false } };
      if (name.endsWith(".list")) return { items: [] };
      return null;
    });
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(replies.map((data) => ({ result: { data } }))) });
  });
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "长文献语料库" });
  await expect(panel.getByLabel("当前语料库")).toHaveValue("20");
  return { panel, uploads, actions, jobs, reads: () => ({ sourceReads, jobReads }) };
}

for (const mode of [
  { name: "desktop", width: 1280, isMobile: false, hasTouch: false },
  { name: "narrow", width: 390, isMobile: false, hasTouch: false },
  { name: "touch", width: 390, isMobile: true, hasTouch: true }
]) test.describe(mode.name, () => {
  test.use({ viewport: { width: mode.width, height: 844 }, isMobile: mode.isMobile, hasTouch: mode.hasTouch, serviceWorkers: "block" });
  test("failed upload refreshes durable placeholders and retrying the same selected file reuses its key", async ({ page }, testInfo) => {
    const { panel, uploads, reads } = await fixture(page, { networkFailure: mode.name === "touch" });
    const before = reads();
    await panel.getByLabel("上传文献文件").setInputFiles(file);
    await panel.getByRole("checkbox").check();
    await panel.getByRole("button", { name: "上传并进入摄取队列", exact: true }).click();
    await expect(panel.getByRole("alert")).toBeVisible();
    await expect.poll(() => reads().sourceReads).toBeGreaterThan(before.sourceReads);
    await expect.poll(() => reads().jobReads).toBeGreaterThan(before.jobReads);
    await expect(panel.locator(".research-corpus-source-card")).toContainText(file.name);
    const pending = panel.getByRole("row").filter({ hasText: "upload-1" });
    await expect(pending).toContainText("重新上传");
    await expect(pending.getByRole("button", { name: /暂停|恢复|重试/ })).toHaveCount(0);
    await expect(pending.getByRole("button", { name: "取消", exact: true })).toBeVisible();
    await panel.locator(".research-corpus-upload").screenshot({ path: testInfo.outputPath(`publication-pending-${mode.name}.png`), animations: "disabled" });
    await panel.locator(".research-corpus-table").screenshot({ path: testInfo.outputPath(`publication-pending-jobs-${mode.name}.png`), animations: "disabled" });
    // Reselecting creates a new File object but retains the same bytes and upload scope.
    await panel.getByLabel("上传文献文件").setInputFiles(file);
    await panel.getByRole("button", { name: /^(重新上传同一文件|上传并进入摄取队列)$/ }).click();
    await expect(panel.getByRole("status", { name: "语料库操作结果" })).toContainText("已复用相同内容");
    expect(uploads).toHaveLength(2);
    expect(uploads[0]!.key).toBe(uploads[1]!.key);
    await expect(pending.getByRole("button", { name: "暂停", exact: true })).toBeVisible();
    await panel.locator(".research-corpus-upload").screenshot({ path: testInfo.outputPath(`publication-success-${mode.name}.png`), animations: "disabled" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(mode.width);
    if (mode.hasTouch) await expect(pending.getByRole("button", { name: "暂停", exact: true })).toHaveCSS("min-height", "44px");
  });

  test("pending and invalid jobs allow cancellation only while legacy and ready keep ordinary controls", async ({ page }) => {
    const { panel, actions } = await fixture(page, { jobs: [job(1, "queued", "pending"), job(2, "failed", "invalid"),
      job(3, "paused", "pending"), job(4, "queued"), job(5, "failed", "legacy"), job(6, "paused", "ready")] });
    for (const id of [1, 2, 3]) {
      const row = panel.getByRole("row").filter({ hasText: `upload-${id}` });
      await expect(row).toContainText("重新上传");
      await expect(row.getByRole("button", { name: /暂停|恢复|重试/ })).toHaveCount(0);
      await row.getByRole("button", { name: "取消", exact: true }).click();
      await expect(row).toContainText("已取消");
      await expect(row.getByRole("button")).toHaveCount(0);
    }
    for (const [id, action] of [[4, "暂停"], [5, "重试"], [6, "恢复"]] as const) {
      await expect(panel.getByRole("row").filter({ hasText: `upload-${id}` }).getByRole("button", { name: action, exact: true })).toBeVisible();
    }
    expect(actions).toEqual(["cancel", "cancel", "cancel"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(mode.width);
  });
});

test("failed retries bind keys to file bytes and corpus/project rather than filename alone", async ({ page }) => {
  const { panel, uploads } = await fixture(page, { alwaysFail: true });
  async function attempt(corpus: string, selectedFile = file) {
    await panel.getByLabel("当前语料库").selectOption(corpus);
    await panel.getByLabel("上传文献文件").setInputFiles(selectedFile);
    await panel.getByRole("checkbox").check();
    const previous = uploads.length;
    await panel.getByRole("button", { name: /^(重新上传同一文件|上传并进入摄取队列)$/ }).click();
    await expect.poll(() => uploads.length).toBe(previous + 1);
    await expect(panel.getByRole("alert")).toBeVisible();
  }
  await attempt("20");
  await attempt("21");
  await attempt("20");
  await attempt("20", { ...file, buffer: Buffer.from("some private research file") });
  await page.goto("/research/11");
  await attempt("20");
  expect(uploads[0]!.key).not.toBe(uploads[1]!.key);
  expect(uploads[0]!.key).toBe(uploads[2]!.key);
  expect(uploads[0]!.key).not.toBe(uploads[3]!.key);
  expect(uploads[0]!.key).not.toBe(uploads[4]!.key);
  expect(uploads[4]!.projectId).toBe(11);
});

test("cancelling a pending upload retires its retry key even without Web Crypto", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, "crypto", { configurable: true, value: {} }));
  const { panel, uploads } = await fixture(page, { alwaysFail: true });
  await panel.getByLabel("上传文献文件").setInputFiles(file);
  await panel.getByRole("checkbox").check();
  await panel.getByRole("button", { name: "上传并进入摄取队列", exact: true }).click();
  const row = panel.getByRole("row").filter({ hasText: "upload-1" });
  await expect(row).toContainText("重新上传");
  await panel.getByRole("button", { name: "重新上传同一文件", exact: true }).click();
  await expect(panel.getByRole("alert")).toBeVisible();
  expect(uploads[1]!.key).toBe(uploads[0]!.key);
  await row.getByRole("button", { name: "取消", exact: true }).click();
  await expect(row).toContainText("已取消");
  await panel.getByRole("button", { name: "上传并进入摄取队列", exact: true }).click();
  await expect.poll(() => uploads.length).toBe(3);
  expect(uploads[2]!.key).not.toBe(uploads[0]!.key);
});

test("pending publication observes activation on a five-second poll without a manual refresh", async ({ page }) => {
  const { panel, jobs } = await fixture(page, { jobs: [job(1, "queued", "pending")] });
  const row = panel.getByRole("row").filter({ hasText: "upload-1" });
  await expect(row).toContainText("重新上传");
  jobs[0] = { ...jobs[0]!, publicationStatus: "ready", version: 2 };
  await expect(row.getByRole("button", { name: "暂停", exact: true })).toBeVisible({ timeout: 7_000 });
});

test("failed file cache retains at most sixteen recent attempts and releases successful entries", async ({ page }) => {
  await fixture(page);
  const result = await page.evaluate(async () => {
    const modulePath = "/src/lib/research-upload.ts";
    const { createCorpusUploadRetryCache } = await import(modulePath);
    const cache = createCorpusUploadRetryCache();
    const files = Array.from({ length: 17 }, (_, index) => new File([String(index)], `${index}.txt`, { type: "text/plain" }));
    const input = (index: number) => ({ projectId: 10, corpusId: 20, file: files[index]! });
    const keys = [];
    for (let index = 0; index < 16; index++) keys.push(await cache.get(input(index)));
    const recent = await cache.get(input(0));
    await cache.get(input(16));
    const retained = await cache.get(input(0));
    const evicted = await cache.get(input(1));
    cache.complete(retained);
    const afterSuccess = await cache.get(input(0));
    const normalized = { projectId: 10, corpusId: 21, file: new File(["x"], " cafe\u0301.txt ") };
    const beforeCancel = await cache.get(normalized);
    cache.cancelSource(10, 21, { originalFilename: "caf\u00e9.txt", byteSize: 1 });
    const afterCancel = await cache.get(normalized);
    cache.cancelSource(10, 21, { originalFilename: "older-deduplicated-name.txt", byteSize: 1 });
    const afterUnknownSource = await cache.get(normalized);
    const otherScope = await cache.get(input(0));
    return { keys, recent, retained, evicted, afterSuccess, beforeCancel, afterCancel, afterUnknownSource, otherScope };
  });
  expect(result.recent).toBe(result.keys[0]);
  expect(result.retained).toBe(result.keys[0]);
  expect(result.evicted).not.toBe(result.keys[1]);
  expect(result.afterSuccess).not.toBe(result.retained);
  expect(result.afterCancel).not.toBe(result.beforeCancel);
  expect(result.afterUnknownSource).not.toBe(result.afterCancel);
  expect(result.otherScope).toBe(result.afterSuccess);
});
