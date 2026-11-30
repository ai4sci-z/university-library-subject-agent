import { expect, test, type Page } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const username = process.env.PUBLIC_USER_USERNAME ?? "121212";
const password = process.env.PUBLIC_USER_PASSWORD ?? "121212";

async function login(page: Page) {
  await loginWithCachedSession(page, { username, password, role: "user" });
}

test("真实全文分片可以关联主张、刷新保留并点击回看原文", async ({ page }) => {
  const stamp = Date.now();
  const marker = `全文证据验收-${stamp}`;
  const exactSentence = `全文证据区域 ${stamp} 只能由服务器依据真实分片派生，用户不能手工伪造定位。`;

  await login(page);
  await page.goto("/research");
  await page.getByLabel("项目名称").fill(marker);
  await page.getByRole("button", { name: "创建项目" }).click();
  await expect(page.getByRole("heading", { name: marker })).toBeVisible();

  const corpus = page.getByRole("region", { name: "长文献语料库" });
  await corpus.getByLabel("新建语料库").fill("证据来源库");
  await corpus.getByRole("button", { name: "建立语料库" }).click();
  await expect(corpus.getByRole("status", { name: "语料库操作结果" })).toContainText("语料库已建立");
  const document = Buffer.from(`# 证据链验收\n\n${exactSentence}\n\n第二段用于确认刷新后仍能精确回看同一个解析区域。`, "utf8");
  await corpus.getByLabel("上传文献文件").setInputFiles({ name: `证据链-${stamp}.md`, mimeType: "text/markdown", buffer: document });
  await corpus.getByLabel("我确认有权将该文件用于本项目的科研分析。").check();
  await corpus.getByRole("button", { name: "上传并进入摄取队列" }).click();
  await expect(corpus.getByText("已完成", { exact: true })).toBeVisible({ timeout: 25_000 });

  await page.getByLabel("文稿名称").fill(`${marker}-文稿`);
  await page.getByRole("button", { name: "创建第一份文稿" }).click();
  await expect(page.getByText("当前版本 v1")).toBeVisible();
  await page.getByLabel("主张内容").fill("真实全文证据的定位和正文必须可以被授权用户复核。");
  await page.getByRole("button", { name: "保存主张" }).click();
  await expect(page.getByText("缺少支持证据")).toBeVisible();

  await page.getByLabel("全文证据检索").fill(String(stamp));
  await page.getByRole("button", { name: "检索全文分片" }).click();
  const result = page.locator("article", { hasText: exactSentence });
  await expect(result).toBeVisible();
  await result.getByRole("button", { name: "选择该分片" }).click();
  await page.getByLabel("全文证据关系").selectOption("supports");
  await page.getByRole("button", { name: "作为证据关联" }).click();
  await expect(page.getByText("全文分片已作为可追溯证据关联。", { exact: true })).toBeVisible();
  await expect(page.getByText("全文证据", { exact: true })).toBeVisible();
  await expect(page.getByText("原文可回看", { exact: true })).toBeVisible();
  await expect(page.getByText("已支持", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "查看证据区域" }).click();
  const viewer = page.getByRole("dialog", { name: "查看证据区域" });
  await expect(viewer).toContainText(exactSentence);
  await expect(viewer).toContainText("sha256:");
  await expect(viewer).toContainText(/chunk 1/);
  await viewer.getByRole("button", { name: "关闭" }).click();

  await page.reload();
  await expect(page.getByText("全文证据", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "查看证据区域" }).click();
  await expect(page.getByRole("dialog", { name: "查看证据区域" })).toContainText(exactSentence);
});
