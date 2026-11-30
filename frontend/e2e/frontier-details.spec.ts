import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

test("行业标准从管理端发布到公开详情并归档形成零 mock 闭环", async ({ browser, baseURL }) => {
  test.setTimeout(90_000);
  const marker = `e2e-行业标准-${Date.now()}`;
  const sourceUrl = `https://standards.example.edu/source/${Date.now()}`;
  const documentUrl = `${sourceUrl}/document.pdf`;
  const context = await browser.newContext({ baseURL });
  const admin = await context.newPage();

  await loginWithCachedSession(admin, {
    username: process.env.PUBLIC_ADMIN_USERNAME ?? "admin",
    password: process.env.PUBLIC_ADMIN_PASSWORD ?? "121212",
    role: "admin"
  });
  await admin.goto("/admin/frontier");
  await admin.getByRole("button", { name: "+ 发布动态" }).click();
  const dialog = admin.getByRole("dialog", { name: "发布前沿动态" });
  await dialog.getByLabel("动态标题").fill(marker);
  await dialog.getByLabel("学科").selectOption({ label: "工学" });
  await dialog.getByLabel("类型").selectOption({ label: "行业标准" });
  await dialog.getByLabel("来源机构").fill("高校标准信息中心");
  await dialog.getByLabel("官方来源（HTTPS）").fill(sourceUrl);
  await dialog.getByLabel("报告号/标准号").fill("T/E2E 2030-01");
  await dialog.getByLabel("官方文件入口").fill(documentUrl);
  await dialog.getByLabel("标准发布机构").fill("测试标准化技术委员会");
  await dialog.getByLabel("实施日期").fill("2030-10-01");
  await dialog.getByLabel("版本标识").fill("2030 版");
  await dialog.getByLabel("内容摘要").fill("用于验证行业标准详情、来源和版本字段的自制测试摘要。");
  await dialog.getByLabel("正文/材料说明").fill("本条目只保存自制说明和官方入口，不复制第三方标准全文。");
  await dialog.getByLabel("重点观察（每行一条）").fill("明确标准适用范围\n核验发布与实施日期");
  await dialog.getByLabel("权利说明").fill("仅展示自制元数据，标准正文以官方文件入口为准");

  const createResponse = admin.waitForResponse((response) => response.url().includes("frontier.create"));
  await dialog.getByRole("button", { name: "保存并发布" }).click();
  expect((await createResponse).status()).toBe(200);
  const row = admin.locator(".admin-table tr", { hasText: marker });
  await expect(row).toBeVisible();
  await expect(row).toContainText("published");

  await row.getByRole("button", { name: "编辑" }).click();
  const editDialog = admin.getByRole("dialog", { name: "编辑前沿动态" });
  await editDialog.getByLabel("版本标识").fill("2030 核验修订版");
  const updateResponse = admin.waitForResponse((response) => response.url().includes("frontier.update"));
  await editDialog.getByRole("button", { name: "保存修改" }).click();
  expect((await updateResponse).status()).toBe(200);

  const publicPage = await context.newPage();
  await publicPage.goto("/frontier?subject=工学&type=行业标准");
  const card = publicPage.locator(".frontier-grid article", { hasText: marker });
  await expect(card).toBeVisible();
  await card.getByRole("link", { name: "查看详情 →" }).click();
  await expect(publicPage.getByRole("heading", { name: marker })).toBeVisible();
  await expect(publicPage.getByText("T/E2E 2030-01", { exact: true })).toBeVisible();
  await expect(publicPage.getByText("测试标准化技术委员会", { exact: true })).toBeVisible();
  await expect(publicPage.getByText("2030 核验修订版", { exact: true })).toBeVisible();
  await expect(publicPage.getByText("本条目只保存自制说明和官方入口，不复制第三方标准全文。", { exact: true })).toBeVisible();
  await expect(publicPage.getByText("明确标准适用范围", { exact: true })).toBeVisible();
  await expect(publicPage.getByRole("link", { name: "查看原始来源" })).toHaveAttribute("href", sourceUrl);
  await expect(publicPage.getByRole("link", { name: "官方文件/报告" })).toHaveAttribute("href", documentUrl);

  await admin.bringToFront();
  const archiveResponse = admin.waitForResponse((response) => response.url().includes("frontier.remove"));
  await row.getByRole("button", { name: "归档" }).click();
  expect((await archiveResponse).status()).toBe(200);
  await expect(row).toContainText("archived");

  await publicPage.reload();
  await expect(publicPage.getByText("未找到该前沿动态。", { exact: true })).toBeVisible();

  await admin.bringToFront();
  const restoreResponse = admin.waitForResponse((response) => response.url().includes("frontier.update"));
  await row.getByRole("button", { name: "恢复" }).click();
  expect((await restoreResponse).status()).toBe(200);
  await expect(row).toContainText("published");
  await publicPage.reload();
  await expect(publicPage.getByRole("heading", { name: marker })).toBeVisible();

  await admin.bringToFront();
  const cleanupResponse = admin.waitForResponse((response) => response.url().includes("frontier.remove"));
  await row.getByRole("button", { name: "归档" }).click();
  expect((await cleanupResponse).status()).toBe(200);
  await context.close();
});
