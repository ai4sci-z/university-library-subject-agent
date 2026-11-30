import { expect, test, type Page } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const user = { username: process.env.E2E_RESULT_USER ?? "user", password: "121212", role: "user" as const };
const admin = { username: process.env.E2E_RESULT_ADMIN ?? "admin", password: "121212", role: "admin" as const };

async function login(page: Page, account: typeof user | typeof admin) {
  await loginWithCachedSession(page, account);
}

test.beforeEach(async ({}, testInfo) => testInfo.setTimeout(75_000));

async function followResultNotification(page: Page, title: RegExp, group: string) {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /站内通知/ }).click();
  const notification = page.getByRole("button", { name: title }).first();
  await expect(notification).toBeVisible();
  await notification.click();
  await expect(page).toHaveURL(new RegExp(`tab=.*&group=${group}`));
}

test("意见反馈：用户提交 → 管理员回复 → 结果中心显示回复与真实处理时间", async ({ page, browser }) => {
  const marker = `e2e-反馈结果-${Date.now()}`;
  const reply = `${marker}-管理员已完成修复和回归`;
  await login(page, user);
  const adminPage = await browser.newPage();
  await login(adminPage, admin);
  await page.goto("/help");
  await page.getByRole("button", { name: "在线反馈" }).click();
  await page.locator("form.admin-form-preview textarea").fill(marker);
  await page.getByRole("button", { name: "提交反馈" }).click();
  await expect(page.getByText(/反馈已提交/)).toBeVisible();

  await adminPage.goto("/admin/feedback");
  const row = adminPage.locator("tr", { hasText: marker }).first();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "回复并解决" }).click();
  const dialog = adminPage.getByRole("dialog", { name: "回复反馈" });
  await dialog.locator("textarea").fill(reply);
  await dialog.getByRole("button", { name: "提交并标记解决" }).click();
  await expect(row).toContainText("已解决");

  await followResultNotification(page, /反馈已回复/, "feedback");
  const card = page.locator('[data-result-group="feedback"] [data-submission-record]', { hasText: marker }).first();
  await expect(card).toBeVisible();
  await expect(card).toContainText(reply);
  await expect(card).toContainText("已解决");
  await expect(card).toContainText(/处理时间：(?!尚未处理)/);
  await adminPage.close();
});

test("资源举报：用户提交 → 管理员核验 → 结果中心显示核验说明与真实处理时间", async ({ page, browser }) => {
  const marker = `e2e-举报结果-${Date.now()}`;
  const reply = `${marker}-已更新为可访问的官方链接`;
  await login(page, user);
  const adminPage = await browser.newPage();
  await login(adminPage, admin);
  await adminPage.goto("/admin/resources");
  await adminPage.getByRole("button", { name: /新增资源/ }).click();
  const createDialog = adminPage.getByRole("dialog", { name: "新增资源" });
  await createDialog.getByLabel("资源标题").fill(marker);
  await createDialog.getByLabel("作者").fill("零 mock 闭环测试");
  await createDialog.getByRole("button", { name: "保存并提交审核" }).click();
  const resourceRow = adminPage.locator(".admin-table tr", { hasText: marker }).first();
  await expect(resourceRow).toBeVisible();
  await resourceRow.getByRole("button", { name: "通过" }).click();
  await expect(resourceRow).toContainText("已发布");

  await page.goto(`/resources?keyword=${encodeURIComponent(marker)}&subject=全部学科&type=全部类型`);
  await page.locator(".resource-card .detail-link").first().click();
  await page.getByRole("button", { name: /纠错或举报/ }).click();
  const reportDialog = page.getByTestId("resource-report-dialog");
  await reportDialog.locator("textarea").fill(marker);
  await reportDialog.getByRole("button", { name: "提交" }).click();
  await expect(page.locator(".toast")).toContainText(/举报已提交/);

  await adminPage.goto("/admin/feedback");
  await adminPage.getByRole("button", { name: "资源举报" }).click();
  const row = adminPage.locator("tr", { hasText: marker }).first();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "核验并解决" }).click();
  const dialog = adminPage.getByRole("dialog", { name: "处理举报" });
  await dialog.locator("textarea").fill(reply);
  await dialog.getByRole("button", { name: "提交并标记解决" }).click();
  await expect(row).toContainText("已解决");

  await followResultNotification(page, /举报已处理/, "reports");
  const card = page.locator('[data-result-group="reports"] [data-submission-record]', { hasText: marker }).first();
  await expect(card).toBeVisible();
  await expect(card).toContainText(reply);
  await expect(card).toContainText("已解决");
  await expect(card).toContainText(/处理时间：(?!尚未处理)/);
  await adminPage.close();
});

test("期刊投稿评价：用户提交 → 管理员驳回 → 结果中心显示驳回原因与真实处理时间", async ({ page, browser }) => {
  const stamp = Date.now();
  const cycle = `e2e周期${String(stamp).slice(-7)}`;
  const marker = `e2e-期刊评价结果-${stamp}`;
  const rejectReason = `${marker}-缺少可核验的审稿周期证据`;
  await login(page, user);
  const adminPage = await browser.newPage();
  await login(adminPage, admin);
  await adminPage.goto("/admin/journals");
  await adminPage.getByRole("button", { name: /新增期刊/ }).click();
  const createDialog = adminPage.locator(".admin-modal", { hasText: "新增期刊" });
  await createDialog.getByLabel("期刊名称").fill(marker);
  await createDialog.getByLabel("英文名称").fill(`E2E Journal ${stamp}`);
  await createDialog.getByLabel("学科").selectOption({ label: "哲学" });
  await createDialog.getByRole("button", { name: "保存并发布" }).click();
  await expect(adminPage.locator(".admin-table tr", { hasText: marker }).first()).toBeVisible();

  await page.goto("/journals?subject=哲学");
  await page.getByPlaceholder(/搜索期刊/).fill(marker);
  const journalCard = page.locator(".journal-list article", { hasText: marker }).first();
  await expect(journalCard).toBeVisible();
  await journalCard.getByRole("link", { name: "查看详情" }).click();
  await page.getByRole("button", { name: "发表评价" }).click();
  const form = page.locator("form.admin-form-preview");
  await form.getByPlaceholder(/审稿|周期/).or(form.locator("input").first()).first().fill(cycle);
  await form.locator("textarea").nth(0).fill(`${marker}，编辑沟通清晰，审稿意见具体。`);
  await form.locator("textarea").nth(1).fill("投稿前应逐项核对格式和数据可用性。");
  await page.getByRole("button", { name: /提交并等待审核/ }).click();

  await adminPage.goto("/admin/journal-reviews");
  const card = adminPage.locator(".admin-review-list > article", { hasText: cycle }).first();
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: /驳回/ }).click();
  const dialog = adminPage.getByRole("dialog", { name: "驳回投稿评价" });
  await dialog.locator("textarea").fill(rejectReason);
  await dialog.getByRole("button", { name: "确认驳回" }).click();
  await expect(card).toContainText("已驳回");

  await followResultNotification(page, /投稿评价未通过审核/, "journalReviews");
  const result = page.locator('[data-result-group="journalReviews"] [data-submission-record]', { hasText: marker }).first();
  await expect(result).toBeVisible();
  await expect(result).toContainText(rejectReason);
  await expect(result).toContainText("已驳回");
  await expect(result).toContainText(/处理时间：(?!尚未处理)/);
  await adminPage.close();
});
