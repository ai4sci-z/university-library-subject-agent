import { expect, test, type Page } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";
import {
  buildResearchSummaryPdf,
  researchSummaryPdfManifest,
  researchSummaryPdfSha256
} from "./fixtures/research-summary-pdf";

const username = process.env.PUBLIC_USER_USERNAME ?? "121212";
const password = process.env.PUBLIC_USER_PASSWORD ?? "121212";
const plannerResultTimeoutMs = 100_000;

async function login(page: Page) {
  await loginWithCachedSession(page, { username, password, role: "user" });
}

async function selectResearchBinding(page: Page, project: string, manuscript: string) {
  await page.getByLabel("论文项目").selectOption({ label: project });
  await expect(page.getByLabel("文稿").locator("option", { hasText: manuscript })).toHaveCount(1);
  await page.getByLabel("文稿").selectOption({ label: manuscript });
}

test("真实 PDF 分层摘要、可解释上下文包、精确 Agent 绑定与撤权失效形成闭环", async ({ page }) => {
  test.setTimeout(420_000);
  const marker = `摘要上下文验收-${Date.now()}`;
  const manuscript = `${marker}-文稿`;
  const corpus = "分层摘要验收集";
  const filename = "research-summary-context-acceptance.pdf";
  const pdf = buildResearchSummaryPdf();
  expect(researchSummaryPdfSha256()).toBe(researchSummaryPdfManifest.sha256);

  await login(page);
  await page.goto("/research");
  await page.getByLabel("项目名称").fill(marker);
  await page.getByRole("button", { name: "创建项目" }).click();
  await expect(page.getByRole("heading", { name: marker })).toBeVisible();

  const corpusPanel = page.getByRole("region", { name: "长文献语料库" });
  await corpusPanel.getByLabel("新建语料库").fill(corpus);
  await corpusPanel.getByRole("button", { name: "建立语料库" }).click();
  await expect(corpusPanel.getByRole("status")).toContainText("语料库已建立");
  await corpusPanel.getByLabel("上传文献文件").setInputFiles({
    name: filename,
    mimeType: "application/pdf",
    buffer: pdf
  });
  await corpusPanel.getByLabel("我确认有权将该文件用于本项目的科研分析。").check();
  await corpusPanel.getByRole("button", { name: "上传并进入摄取队列" }).click();
  await expect(corpusPanel.getByText("已完成", { exact: true })).toBeVisible({ timeout: 35_000 });
  await corpusPanel.getByRole("button", { name: "查看解析" }).click();
  await expect(corpusPanel.getByText(researchSummaryPdfManifest.expectedText[0], { exact: false })).toBeVisible();

  const summaryPanel = page.getByRole("region", { name: "分层文献摘要" });
  const createSummary = summaryPanel.getByRole("button", { name: `摘要：${filename}` });
  await expect(createSummary).toBeEnabled();
  await createSummary.click();
  const outboundDialog = page.getByRole("alertdialog", { name: "允许外部模型处理文献正文" });
  await expect(outboundDialog).toContainText(filename);
  await expect(outboundDialog).toContainText("当前摘要模型");
  await outboundDialog.getByRole("button", { name: "允许本次发送并建立摘要" }).click();
  await expect(summaryPanel.getByText("已完成", { exact: true }).first()).toBeVisible({ timeout: 180_000 });
  const summaryTree = summaryPanel.getByRole("list", { name: "摘要树" });
  await expect(summaryTree.getByText("文档级终稿", { exact: false }).first()).toBeVisible();
  await expect(summaryTree.getByText("章节摘要", { exact: false }).first()).toBeVisible();
  await expect(summaryTree.getByText("分片摘要", { exact: false }).first()).toBeVisible();
  const anchorQuotes = (await summaryTree.locator("blockquote p").allTextContents())
    .map((value) => value.replace(/^[“\s]+|[”…\s]+$/g, "").trim())
    .filter((value) => value.length >= 12);
  expect(anchorQuotes.length).toBeGreaterThan(0);
  expect(anchorQuotes.some((quote) => researchSummaryPdfManifest.expectedText
    .some((source) => source.includes(quote) || quote.includes(source)))).toBe(true);
  await expect(summaryTree).toContainText("output sha256:");

  await page.reload();
  const restoredSummary = page.getByRole("region", { name: "分层文献摘要" });
  await expect(restoredSummary.getByRole("list", { name: "摘要树" })).toContainText("逐字证据锚点");

  await page.getByLabel("文稿名称").fill(manuscript);
  await page.getByRole("button", { name: "创建第一份文稿" }).click();
  await expect(page.getByText("当前版本 v1")).toBeVisible();
  await page.getByLabel("正文").fill("本稿将使用精确上下文包生成一段可复核的研究说明。");
  await expect(page.getByText(/草稿已自动保存到服务器 v/)).toBeVisible({ timeout: 10_000 });

  await page.goto("/agent");
  await selectResearchBinding(page, marker, manuscript);
  await page.getByLabel("任务目标").fill("依据已摄取文献说明证据锚点与上下文包的作用");
  await page.getByRole("button", { name: "生成可审阅计划" }).click();
  const planPanel = page.getByLabel("研究计划审批");
  const planned = planPanel.getByText("研究计划 v1", { exact: true });
  const plannerFailure = page.getByRole("alert");
  await expect(planned.or(plannerFailure).first()).toBeVisible({ timeout: plannerResultTimeoutMs });
  await expect(plannerFailure).toHaveCount(0);
  await expect(planned).toBeVisible();
  await planPanel.getByRole("button", { name: "批准并锁定 v1" }).click();
  await expect(planPanel).toContainText("已批准");

  const packetPanel = page.getByRole("region", { name: "研究上下文包" });
  await expect(packetPanel.getByLabel(corpus)).toBeChecked();
  await packetPanel.getByLabel("本轮检索问题").fill(researchSummaryPdfManifest.expectedText[0]);
  await packetPanel.getByLabel("Token 预算").fill("4096");
  await packetPanel.getByRole("button", { name: "构建并冻结上下文包" }).click();
  await expect(packetPanel.getByText("可绑定", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(packetPanel).toContainText("packet sha256:");
  await expect(packetPanel).toContainText(researchSummaryPdfManifest.expectedText[0]);

  await page.reload();
  await selectResearchBinding(page, marker, manuscript);
  await expect(page.getByRole("region", { name: "研究上下文包" }).getByText("可绑定", { exact: true })).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "按 v1 + 上下文包启动" }).click();
  const task = page.getByLabel("当前任务");
  await expect(task.getByLabel("已绑定上下文包")).toContainText("packet sha256:");
  await expect(task.getByRole("heading", { name: "等待你确认", exact: true })).toBeVisible({ timeout: 25_000 });
  await task.getByRole("button", { name: "批准并继续复核" }).click();
  await expect(task.getByRole("heading", { name: "已完成", exact: true })).toBeVisible({ timeout: 25_000 });
  await expect(task.getByLabel("任务结果")).toContainText("上下文证据综合");
  await expect(task.getByLabel("任务结果")).toContainText(researchSummaryPdfManifest.expectedText[0]);

  await page.goto("/research");
  const card = page.locator("article", { hasText: marker });
  await card.getByRole("link", { name: "进入项目" }).click();
  const sourceRow = page.getByRole("region", { name: "长文献语料库" }).getByText(filename, { exact: true }).locator("..");
  await sourceRow.getByRole("button", { name: "撤销" }).click();
  await page.getByRole("alertdialog", { name: "撤销语料来源" }).getByRole("button", { name: "确认撤销" }).click();
  await expect(page.getByRole("region", { name: "分层文献摘要" })).toContainText("摘要树当前不可读取");

  await page.goto("/agent");
  const revokedTask = page.getByLabel("当前任务");
  await expect(revokedTask).toContainText("research_context_invalidated", { timeout: 20_000 });
  await expect(revokedTask).not.toContainText(researchSummaryPdfManifest.expectedText[0]);
});
