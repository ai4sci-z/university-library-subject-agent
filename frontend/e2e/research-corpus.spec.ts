import { expect, test, type Page } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const username = process.env.PUBLIC_USER_USERNAME ?? "121212";
const password = process.env.PUBLIC_USER_PASSWORD ?? "121212";

async function login(page: Page) {
  await loginWithCachedSession(page, { username, password, role: "user" });
}

test("长文献私有上传、摄取、解析抽样、检索与重复内容复用形成闭环", async ({ page }) => {
  const marker = `长文献摄取-${Date.now()}`;
  await login(page);
  await page.goto("/research");
  await page.getByLabel("项目名称").fill(marker);
  await page.getByRole("button", { name: "创建项目" }).click();
  await expect(page.getByRole("heading", { name: marker })).toBeVisible();

  const panel = page.getByRole("region", { name: "长文献语料库" });
  await expect(panel).toBeVisible();
  await panel.getByLabel("新建语料库").fill("核心文献集");
  await panel.getByRole("button", { name: "建立语料库" }).click();
  await expect(panel.getByRole("status", { name: "语料库操作结果" })).toContainText("语料库已建立");

  const content = Buffer.from("# 摄取验收\n\n原始文献快照不可变，解析块和检索分片可以安全重建。\n\n第二段用于验证多段定位。", "utf8");
  const upload = async () => {
    await panel.getByLabel("上传文献文件").setInputFiles({ name: "摄取验收.md", mimeType: "text/markdown", buffer: content });
    await panel.getByLabel("我确认有权将该文件用于本项目的科研分析。").check();
    await panel.getByRole("button", { name: "上传并进入摄取队列" }).click();
  };
  await upload();
  await expect(panel.getByText("已完成", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(panel.getByText(/blocks/)).toBeVisible();
  await expect(page.getByRole("region", { name: "分层文献摘要" })
    .getByRole("button", { name: "摘要：摄取验收.md" })).toBeVisible();
  await panel.getByRole("button", { name: "查看解析" }).click();
  await expect(panel.getByText("解析抽样")).toBeVisible();
  await expect(panel.getByText(/原始文献快照不可变/)).toBeVisible();

  await panel.getByPlaceholder("在已完成的文献分片中检索").fill("不可变");
  await panel.getByRole("button", { name: "检索" }).click();
  await expect(panel.getByText("分片命中")).toBeVisible();
  await expect(panel.getByText(/原始文献快照不可变/).last()).toBeVisible();

  await upload();
  await expect(panel.getByRole("status", { name: "语料库操作结果" })).toContainText("已复用相同内容");
  await expect(panel.locator("tbody tr")).toHaveCount(1);

  await page.reload();
  const restoredPanel = page.getByRole("region", { name: "长文献语料库" });
  await expect(restoredPanel.getByLabel("当前语料库")).toHaveValue(/\d+/);
  await expect(restoredPanel.getByText("已完成", { exact: true })).toBeVisible();
  await expect(restoredPanel.locator("tbody tr")).toHaveCount(1);
});
