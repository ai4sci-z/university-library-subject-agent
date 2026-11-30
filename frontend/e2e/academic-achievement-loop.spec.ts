import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const USER_USERNAME = process.env.PUBLIC_USER_USERNAME ?? "user";
const USER_PASSWORD = process.env.PUBLIC_USER_PASSWORD ?? "121212";
const ADMIN_USERNAME = process.env.PUBLIC_ADMIN_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.PUBLIC_ADMIN_PASSWORD ?? "121212";

test("学术成果从用户提交、管理员审核到公开资源详情形成零 mock 闭环", async ({ browser, baseURL }) => {
  test.setTimeout(90_000);
  const marker = `e2e-学术成果公开-${Date.now()}`;
  const doi = `10.5555/e2e.${Date.now()}`;
  const officialUrl = `https://repository.example.edu/works/${Date.now()}`;

  const userContext = await browser.newContext({ baseURL });
  const userPage = await userContext.newPage();
  await loginWithCachedSession(userPage, { username: USER_USERNAME, password: USER_PASSWORD, role: "user" });
  await userPage.goto("/profile", { waitUntil: "domcontentloaded" });
  await userPage.getByRole("button", { name: "学术成果" }).click();
  await userPage.getByRole("button", { name: "提交成果" }).click();
  const submitForm = userPage.locator("form", { hasText: "提交审核" });
  await submitForm.getByLabel("成果标题").fill(marker);
  await submitForm.getByLabel("学科领域").selectOption({ label: "哲学" });
  await submitForm.getByLabel("作者").fill("成果测试用户、共同作者");
  await submitForm.getByLabel("发表载体 / 来源").fill("高校学术成果测试辑刊");
  await submitForm.getByLabel("DOI").fill(doi);
  await submitForm.getByLabel("官方落地页").fill(officialUrl);
  await submitForm.getByLabel("成果摘要").fill("这是用于真实浏览器验收的自制成果摘要，不包含第三方全文。");
  const submitResponse = userPage.waitForResponse((response) => response.url().includes("publications.submit"));
  await submitForm.getByRole("button", { name: "提交审核" }).click();
  expect((await submitResponse).status()).toBe(200);
  await expect(userPage.locator(".profile-fields")).toContainText(marker);
  await userContext.close();

  const adminContext = await browser.newContext({ baseURL });
  const adminPage = await adminContext.newPage();
  await loginWithCachedSession(adminPage, { username: ADMIN_USERNAME, password: ADMIN_PASSWORD, role: "admin" });
  await adminPage.goto("/admin/publications", { waitUntil: "domcontentloaded" });
  const row = adminPage.locator("tr", { hasText: marker });
  await expect(row).toBeVisible();
  const approveResponse = adminPage.waitForResponse((response) => response.url().includes("publications.approve"));
  await row.getByRole("button", { name: "通过" }).click();
  expect((await approveResponse).status()).toBe(200);
  await expect(row.getByRole("link", { name: "查看公开详情" })).toBeVisible();
  const publicHref = await row.getByRole("link", { name: "查看公开详情" }).getAttribute("href");
  expect(publicHref).toMatch(/^\/resources\/db-resource-\d+$/);
  await adminContext.close();

  const publicContext = await browser.newContext({ baseURL });
  const publicPage = await publicContext.newPage();
  await publicPage.goto(publicHref!, { waitUntil: "domcontentloaded" });
  await expect(publicPage.getByRole("heading", { name: marker })).toBeVisible();
  await expect(publicPage.getByText(doi, { exact: true })).toBeVisible();
  await expect(publicPage.getByText("高校学术成果测试辑刊", { exact: true })).toBeVisible();
  await expect(publicPage.getByText(/仅提供官方落地页或 DOI/)).toBeVisible();
  await expect(publicPage.getByRole("link", { name: "访问官方资源页" })).toHaveAttribute("href", officialUrl);
  await expect(publicPage.getByRole("link", { name: "通过 DOI 查看" })).toHaveAttribute("href", `https://doi.org/${doi}`);
  await expect(publicPage.getByText(/支持原文访问、馆藏定位、引用导出/)).toHaveCount(0);
  await publicContext.close();
});
