import { expect, test, type Page } from "@playwright/test";
import { requireLocalMutatingTarget } from "./helpers/mutating-target";
import { gotoStable } from "./helpers/auth";

// 数据打通闭环（真浏览器验证）：前台提交 → 管理端队列可见 → 审批生效 → 前台公开可见。
// 后端与数据库负责人无法目视检查，本套测试就是替他每天盯后端的眼睛。
// 模块加载时即 fail-closed，避免公网目标先启动浏览器、建立会话后才发现会写业务数据。
requireLocalMutatingTarget(process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173", "数据打通闭环");

async function login(page: Page, username: string, password: string, role: "user" | "expert" | "admin" = "user") {
  // 直接用登录入口的 role 参数选择身份，避免 OAuth/local session 异步回读时
  // 三个身份按钮重挂 DOM，造成“按钮已找到但点击瞬间 detached”的组合套件竞态。
  await gotoStable(page, `/login?role=${role}`);
  const usernameInput = page.getByPlaceholder(/账号/);
  await expect(usernameInput).toBeVisible();
  await usernameInput.fill(username);
  await page.getByPlaceholder("输入密码").fill(password);
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("button", { name: "退出" })).toBeVisible();
}

test("平台评价全链路：用户提交 → 管理端审核精选 → 首页公开可见 → 清理", async ({ page }) => {
  requireLocalMutatingTarget(test.info().project.use.baseURL, "平台评价全链路");
  const marker = `e2e-评价-${Date.now()}`;

  // 1. 用户在首页提交评价
  await login(page, "121212", "121212");
  await page.getByRole("button", { name: "写评价" }).click();
  await page.getByPlaceholder("谈谈平台对你研究或学习的帮助").fill(marker);
  await page.getByRole("button", { name: "提交评价" }).click();
  await page.getByRole("button", { name: "退出" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "退出登录" }).click();
  await expect(page.locator(".login-link")).toBeVisible();

  // 待审核记录不能被首页精选接口或静态兜底提前公开。
  await page.goto("/");
  await expect(page.getByText(marker, { exact: true })).toHaveCount(0);

  // 2. 管理员在「反馈管理 · 平台评价审核」看到并通过；已通过但未精选仍不公开
  await login(page, "121212admin", "121212", "admin");
  await page.goto("/admin/feedback");
  await page.getByRole("button", { name: "平台评价审核" }).click();
  const row = page.locator("tr", { hasText: marker });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "通过" }).click();
  await expect(row.getByText("已通过")).toBeVisible();
  await page.goto("/");
  await expect(page.getByText(marker, { exact: true })).toHaveCount(0);

  // 3. 只有精选后前台首页才公开可见
  await page.goto("/admin/feedback");
  await page.getByRole("button", { name: "平台评价审核" }).click();
  const publishedRow = page.locator("tr", { hasText: marker });
  await publishedRow.getByRole("button", { name: "精选", exact: true }).click();
  await expect(publishedRow.getByText("已精选")).toBeVisible();

  await page.goto("/");
  await expect(page.locator(".review-card")).toContainText(marker);

  // 4. 软撤回测试数据，首页恢复干净；审计与点赞记录仍可追溯
  await page.goto("/admin/feedback");
  await page.getByRole("button", { name: "平台评价审核" }).click();
  await page.locator("tr", { hasText: marker }).getByRole("button", { name: "撤回" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "确认撤回" }).click();
  await expect(page.locator("tr", { hasText: marker }).getByText("已撤回")).toBeVisible();
  await page.goto("/");
  await expect(page.getByText(marker, { exact: true })).toHaveCount(0);
});

test("反馈全链路：用户提交在线反馈 → 管理端队列可见并标记解决", async ({ page }) => {
  requireLocalMutatingTarget(test.info().project.use.baseURL, "反馈全链路");
  const marker = `e2e-反馈-${Date.now()}`;

  await login(page, "121212", "121212");
  await page.goto("/help");
  await page.getByRole("button", { name: "在线反馈" }).click();
  const dialogOrForm = page.locator("form", { hasText: /反馈/ }).last();
  await dialogOrForm.locator("input[type='text'], textarea").first().fill(marker);
  const textareas = dialogOrForm.locator("textarea");
  if (await textareas.count()) await textareas.first().fill(marker);
  await dialogOrForm.getByRole("button", { name: /提交/ }).click();

  await page.getByRole("button", { name: "退出" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "退出登录" }).click();
  await expect(page.locator(".login-link")).toBeVisible();
  await login(page, "121212admin", "121212", "admin");
  await page.goto("/admin/feedback");
  const row = page.locator("tr", { hasText: marker });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "回复并解决" }).click();
  const replyForm = page.locator(".admin-modal form", { hasText: "回复反馈" });
  await replyForm.locator("textarea").fill(`${marker}-已处理`);
  await replyForm.getByRole("button", { name: "提交并标记解决" }).click();
  await expect(page.locator("tr", { hasText: marker }).getByText("已解决")).toBeVisible();
});
