import { expect, test, type Page } from "@playwright/test";

const accounts = { username: process.env.PUBLIC_ADMIN_USERNAME ?? "admin", password: process.env.PUBLIC_ADMIN_PASSWORD ?? "121212" };

async function loginAdmin(page: Page) {
  await page.goto("/login?role=admin");
  await page.getByPlaceholder(/账号/).fill(accounts.username);
  await page.getByPlaceholder("输入密码").fill(accounts.password);
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/admin/experts");
  await expect(page.getByRole("heading", { name: "专家管理" })).toBeVisible();
}

test("零 mock：管理员创建未入驻公开档案，前台展示核验来源但不伪造咨询能力", async ({ page }) => {
  const marker = `验收专家档案-${Date.now()}`;
  await loginAdmin(page);
  await page.getByRole("button", { name: "+ 新增专家" }).click();
  const dialog = page.getByRole("dialog", { name: "新增专家" });
  await dialog.getByLabel("姓名").fill(marker);
  await dialog.getByLabel("职称").fill("研究员");
  await dialog.getByLabel("学科").selectOption({ label: "交叉学科" });
  await dialog.getByLabel("所在机构").fill("测试大学");
  await dialog.getByLabel("研究方向").fill("知识组织、数字人文");
  await dialog.getByLabel("机构官网").fill("https://institution.example.edu");
  await dialog.getByLabel("个人学术主页").fill("https://institution.example.edu/people/test-scholar");
  await dialog.getByLabel("档案来源名称").fill("测试大学公开教师目录");
  await dialog.getByLabel("档案来源链接").fill("https://institution.example.edu/directory/test-scholar");
  await dialog.getByLabel("学术简介").fill("用于浏览器验收的自制专家档案，不指向真实个人。");
  await dialog.getByLabel("公开资料使用说明").fill("仅展示自制测试元数据，以来源页面为准。");
  await dialog.getByLabel(/资料已由管理员核验/).check();
  const createResponse = page.waitForResponse((response) => response.url().includes("experts.create"));
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  expect((await createResponse).status()).toBe(200);

  const row = page.locator(".admin-table tbody tr", { hasText: marker }).first();
  await expect(row).toContainText("暂未入驻");
  await expect(row).toContainText("已核验");
  await expect(row).toContainText("展示中");

  await page.goto(`/experts?subject=交叉学科`);
  const card = page.locator(".expert-card", { hasText: marker }).first();
  await expect(card).toContainText("公开资料档案 · 暂未入驻");
  await expect(card.getByRole("link", { name: "AI 咨询" })).toHaveCount(0);
  await card.getByRole("link", { name: "查看专家详情" }).click();
  await expect(page.getByText("暂未入驻；本档案来自公开资料，不代表本人维护")).toBeVisible();
  await expect(page.getByText("测试大学公开教师目录", { exact: true })).toBeVisible();
  await expect(page.getByText("仅展示自制测试元数据，以来源页面为准。", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "所在机构官网" })).toHaveAttribute("href", "https://institution.example.edu");
  await expect(page.getByRole("link", { name: "个人学术主页" })).toHaveAttribute("href", "https://institution.example.edu/people/test-scholar");
  await expect(page.getByRole("link", { name: "查看档案来源" })).toHaveAttribute("href", "https://institution.example.edu/directory/test-scholar");
  await expect(page.getByRole("button", { name: "暂未开放咨询" })).toBeDisabled();

  await page.goto("/admin/experts");
  const cleanupRow = page.locator(".admin-table tbody tr", { hasText: marker }).first();
  await cleanupRow.getByRole("button", { name: "停用" }).click();
  await page.getByRole("alertdialog", { name: "停用专家" }).getByRole("button", { name: "停用", exact: true }).click();
  await expect(cleanupRow).toContainText("已归档");
  await cleanupRow.getByRole("button", { name: "恢复展示" }).click();
  await expect(cleanupRow).toContainText("展示中");

  // 最终仍归档测试档案，避免浏览器验收数据残留在公开列表。
  await cleanupRow.getByRole("button", { name: "停用" }).click();
  await page.getByRole("alertdialog", { name: "停用专家" }).getByRole("button", { name: "停用", exact: true }).click();
  await expect(cleanupRow).toContainText("已归档");
});
