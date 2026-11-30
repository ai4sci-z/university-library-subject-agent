import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import yauzl from "yauzl";
import { loginWithCachedSession } from "./helpers/auth";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const username = process.env.PUBLIC_USER_USERNAME ?? "121212";
const password = process.env.PUBLIC_USER_PASSWORD ?? "121212";
const workerTimeoutMs = 180_000;

test.describe.configure({ mode: "serial", retries: 0 });

async function login(page: Page) {
  await loginWithCachedSession(page, { username, password, role: "user" });
}

async function unzipDocx(bytes: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, {
      lazyEntries: true,
      decodeStrings: true,
      validateEntrySizes: true,
      strictFileNames: true,
    }, (error, archive) => {
      if (error || !archive) return reject(error ?? new Error("DOCX_ZIP_OPEN_FAILED"));
      const entries = new Map<string, Buffer>();
      let expandedBytes = 0;
      archive.on("error", reject);
      archive.on("end", () => resolve(entries));
      archive.on("entry", (entry) => {
        if (entry.uncompressedSize > 8 * 1_024 * 1_024) {
          archive.close();
          return reject(new Error(`DOCX_ZIP_ENTRY_TOO_LARGE:${entry.fileName}`));
        }
        if (/\/$/.test(entry.fileName)) return archive.readEntry();
        archive.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) return reject(streamError ?? new Error("DOCX_ZIP_STREAM_FAILED"));
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => {
            expandedBytes += chunk.length;
            if (expandedBytes > 24 * 1_024 * 1_024) {
              stream.destroy(new Error("DOCX_ZIP_EXPANDED_SIZE_EXCEEDED"));
              return;
            }
            chunks.push(chunk);
          });
          stream.on("error", reject);
          stream.on("end", () => {
            entries.set(entry.fileName, Buffer.concat(chunks));
            archive.readEntry();
          });
        });
      });
      archive.readEntry();
    });
  });
}

async function expectCompletedWordJob(card: ReturnType<Page["getByTestId"]>) {
  const completed = card.getByText("已完成", { exact: true });
  const failed = card.getByText("失败", { exact: true });
  await expect(completed.or(failed).first()).toBeVisible({ timeout: workerTimeoutMs });
  await expect(failed).toHaveCount(0);
  await expect(completed).toBeVisible();
  await expect(card).toContainText("门禁：package 通过 · reopen 通过 · render 通过");
}

test("真实 Word 往返固定 revision、三门发布、授权下载和人工接受后才升级版本", async ({ page }) => {
  test.setTimeout(420_000);
  const marker = `Word真实闭环-${Date.now()}`;
  const manuscriptTitle = `${marker}-文稿`;

  await login(page);
  await page.goto("/research");
  await expect(page.getByRole("heading", { name: "论文项目工作台" })).toBeVisible();
  await page.getByLabel("项目名称").fill(marker);
  await page.getByLabel("研究说明（可选）").fill("P0-07 真实 DOCX 导出、下载、再导入与人工 revision 门禁");
  await page.getByRole("button", { name: "创建项目" }).click();
  await expect(page.getByRole("heading", { name: marker })).toBeVisible();

  await page.getByLabel("文稿名称").fill(manuscriptTitle);
  await page.getByRole("button", { name: "创建第一份文稿" }).click();
  await expect(page.getByText("当前版本 v1")).toBeVisible();
  await page.getByLabel("章节标题").fill("引言与方法");
  await page.getByLabel("正文").fill([
    "本研究建立可重开、可追溯的 Word 往返验收基线。",
    "",
    "- 导出固定到不可变 revision。",
    "- 导入只能形成待审建议。",
    "",
    "| 验收项 | 预期 |",
    "| --- | --- |",
    "| package | passed |",
    "| reopen | passed |",
    "| render | passed |",
    "",
    "```python",
    "def revision_is_immutable(before: int, after: int) -> bool:",
    "    return before == after",
    "```",
  ].join("\n"));
  await page.getByRole("button", { name: "预览并保存待审建议" }).click();
  const initialProposal = page.getByRole("dialog", { name: "保存为待审建议" });
  await initialProposal.getByLabel("建议标题/修改说明（可选）").fill("建立 Word 往返精确基线");
  await initialProposal.getByRole("button", { name: "保存为待审建议" }).click();
  const initialReview = page.getByRole("dialog", { name: "审阅持久建议" });
  await expect(initialReview).toContainText("固定基线");
  await initialReview.getByRole("button", { name: "接受并创建新版本" }).click();
  await expect(page.getByText("当前版本 v2")).toBeVisible();

  const panel = page.getByRole("region", { name: "Word 产物与 DOCX 往返" });
  const preciseVersion = panel.getByLabel("Word 精确版本");
  await expect(preciseVersion).toContainText("v2 · revision #");
  const baselineText = await preciseVersion.innerText();
  const revisionMatch = /v(\d+) · revision #(\d+) · sha256:([0-9a-f]{16})…/.exec(baselineText);
  expect(revisionMatch, `无法从精确版本卡读取 revision：${baselineText}`).not.toBeNull();
  const baselineVersion = Number(revisionMatch![1]);
  const baselineRevisionId = Number(revisionMatch![2]);
  expect(baselineVersion).toBe(2);
  expect(baselineRevisionId).toBeGreaterThan(0);

  await panel.getByRole("button", { name: `导出 v${baselineVersion} 为 DOCX` }).click();
  await expect(panel.getByRole("status")).toContainText(`revision #${baselineRevisionId}`);
  const exportJob = panel.getByTestId(/^word-job-/).filter({
    hasText: `DOCX 导出 · revision #${baselineRevisionId}`,
  });
  await expect(exportJob).toHaveCount(1);
  await expectCompletedWordJob(exportJob);

  const versionCard = panel.locator("article", {
    hasText: `Word v1 · revision #${baselineRevisionId}`,
  });
  await expect(versionCard).toContainText("package / reopen / render：通过 / 通过 / 通过");
  const responsePromise = page.waitForResponse((response) =>
    response.url().includes("/api/research-word/versions/")
      && response.url().includes("/download?")
      && response.request().method() === "GET",
  );
  const downloadPromise = page.waitForEvent("download");
  await versionCard.getByRole("button", { name: "下载 DOCX" }).click();
  const [downloadResponse, download] = await Promise.all([responsePromise, downloadPromise]);
  expect(downloadResponse.status()).toBe(200);
  expect(downloadResponse.headers()["content-type"]?.split(";", 1)[0]).toBe(DOCX_MIME);
  expect(downloadResponse.headers()["cache-control"]).toContain("no-store");
  const downloadPath = await download.path();
  expect(downloadPath, "授权下载必须产生本地 DOCX 文件").toBeTruthy();
  const downloadedBytes = await readFile(downloadPath!);
  expect(downloadedBytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const archive = await unzipDocx(downloadedBytes);
  expect(archive.has("word/document.xml")).toBe(true);
  const contentTypes = archive.get("[Content_Types].xml")?.toString("utf8") ?? "";
  expect(contentTypes).toContain("application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml");
  await expect(panel.getByRole("status")).toContainText("当前项目权限下载");

  const importForm = panel.getByRole("heading", { name: "导入修改后的 DOCX" }).locator("..");
  await importForm.getByLabel("导入 DOCX 文件").setInputFiles({
    name: download.suggestedFilename(),
    mimeType: DOCX_MIME,
    buffer: downloadedBytes,
  });
  const upload = importForm.getByRole("button", { name: "上传并生成待审建议" });
  await expect(upload).toBeDisabled();
  await importForm.getByLabel("我确认拥有保存和导入该 DOCX 的权利。").check();
  await expect(upload).toBeEnabled();
  await upload.click();
  const importJob = panel.getByTestId(/^word-job-/).filter({
    hasText: `DOCX 导入 · revision #${baselineRevisionId}`,
  });
  await expect(importJob).toHaveCount(1);
  await expectCompletedWordJob(importJob);
  await expect(importJob).toContainText(/已生成待审建议 #\d+；当前正文未改变。/);
  const proposalMatch = /已生成待审建议 #(\d+)/.exec(await importJob.innerText());
  expect(Number(proposalMatch?.[1])).toBeGreaterThan(0);
  await expect(page.getByText(`当前版本 v${baselineVersion}`)).toBeVisible();
  await expect(preciseVersion).toContainText(`v${baselineVersion} · revision #${baselineRevisionId}`);

  await importJob.getByRole("button", { name: "进入现有建议审阅" }).click();
  const importReview = page.getByRole("dialog", { name: "审阅持久建议" });
  await expect(importReview).toContainText(`revision #${baselineRevisionId}`);
  await expect(page.getByText(`当前版本 v${baselineVersion}`)).toBeVisible();
  await importReview.getByRole("button", { name: "接受并创建新版本" }).click();
  await expect(page.getByText(`建议已接受并生成不可变版本 v${baselineVersion + 1}。`)).toBeVisible();
  await expect(page.getByText(`当前版本 v${baselineVersion + 1}`)).toBeVisible();

  await page.reload();
  await expect(page.getByRole("heading", { name: marker })).toBeVisible();
  await expect(page.getByText(`当前版本 v${baselineVersion + 1}`)).toBeVisible();
  await expect(panel.getByLabel("Word 精确版本")).toContainText(`v${baselineVersion + 1} · revision #`);
  await page.getByRole("button", { name: "归档项目" }).click();
  await expect(page.getByRole("heading", { name: "论文项目工作台" })).toBeVisible();
  await page.getByLabel("显示已归档项目").check();
  const archived = page.locator("article", { hasText: marker });
  await expect(archived).toContainText("已归档");
  await archived.getByRole("link", { name: "进入项目" }).click();
  await expect(page.getByRole("button", { name: "恢复项目" })).toBeVisible();
});
