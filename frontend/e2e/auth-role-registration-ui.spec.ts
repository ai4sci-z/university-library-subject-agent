import { expect, test } from "@playwright/test";

test("登录页四个预留入口和管理员注册使用浮层提示且不撑高表单", async ({ page }) => {
  await page.goto("/login?role=admin");
  const form = page.locator(".auth-card");
  const before = await form.boundingBox();
  expect(before).not.toBeNull();

  await page.getByRole("link", { name: "立即注册" }).click();
  await expect(page.locator(".toast")).toContainText("管理员账号不开放自助注册");
  await expect(page).toHaveURL(/\/login\?role=admin/);
  await expect(page.locator(".auth-notice")).toHaveCount(0);

  for (const label of ["微信登录", "QQ登录", "手机验证码登录", "学校统一认证登录"]) {
    await page.getByRole("button", { name: label }).click();
    await expect(page.locator(".toast")).toBeVisible();
    await expect(page.locator(".auth-notice")).toHaveCount(0);
  }
  const after = await form.boundingBox();
  expect(after).not.toBeNull();
  expect(Math.abs(after!.height - before!.height)).toBeLessThanOrEqual(1);
});

test("未勾选协议只显示短暂浮层，专家注册复用基础信息并增加审核资料", async ({ page }) => {
  await page.goto("/login?role=expert");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.locator(".toast")).toContainText("请先勾选同意");
  await expect(page.locator(".auth-notice")).toHaveCount(0);

  await page.getByRole("link", { name: "立即注册" }).click();
  await expect(page).toHaveURL(/\/register\?role=expert/);
  await expect(page.getByRole("heading", { name: "注册专家账号" })).toBeVisible();
  await expect(page.getByText("专家入驻资料", { exact: true })).toBeVisible();
  await expect(page.getByLabel("职称")).toBeVisible();
  await expect(page.getByLabel("所在机构")).toBeVisible();
  await expect(page.getByLabel("所属学科")).toBeVisible();
  await expect(page.getByLabel("学术简介")).toBeVisible();
});

test("普通用户注册不混入专家审核字段", async ({ page }) => {
  await page.goto("/login?role=user");
  await page.getByRole("link", { name: "立即注册" }).click();
  await expect(page).toHaveURL(/\/register\?role=user/);
  await expect(page.getByRole("heading", { name: "注册账号", exact: true })).toBeVisible();
  await expect(page.getByText("专家入驻资料", { exact: true })).toHaveCount(0);
});
