import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const ADMIN_USERNAME = process.env.PUBLIC_ADMIN_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.PUBLIC_ADMIN_PASSWORD ?? "121212";

test("教材从管理端完整录入、审核到公开详情形成零 mock 闭环", async ({ browser, baseURL }) => {
  test.setTimeout(90_000);
  const marker = `e2e-教材资源-${Date.now()}`;
  const catalogUrl = `https://catalog.example.edu/record/${Date.now()}`;
  const contents = "第一章 学科信息检索\n第二章 学术资源评价\n第三章 引用与研究伦理";

  const adminContext = await browser.newContext({ baseURL });
  const adminPage = await adminContext.newPage();
  await loginWithCachedSession(adminPage, { username: ADMIN_USERNAME, password: ADMIN_PASSWORD, role: "admin" });
  await adminPage.goto("/admin/resources", { waitUntil: "domcontentloaded" });
  await adminPage.getByRole("button", { name: /新增资源/ }).click();
  const dialog = adminPage.getByRole("dialog", { name: "新增资源" });
  await dialog.getByLabel("资源标题").fill(marker);
  await dialog.getByLabel("学科分类").selectOption({ label: "教育学" });
  await dialog.getByLabel("资源类型").selectOption("textbook");
  await dialog.getByLabel("作者").fill("图书馆课程资源建设组");
  await dialog.getByLabel("来源机构").fill("高校教材出版测试中心");
  await dialog.getByLabel("内容简介").fill("用于真实浏览器验收的自制教材书目说明，不包含第三方全文。");
  await dialog.getByLabel("访问与权利状态").selectOption("official_link_only");
  await dialog.getByLabel("ISBN").fill("978-7-0000-2026-8");
  await dialog.getByLabel("出版社").fill("高校教材出版测试中心");
  await dialog.getByLabel("版次").fill("第2版");
  await dialog.getByLabel("适用层次").fill("本科高年级");
  await dialog.getByLabel("馆藏目录入口").fill(catalogUrl);
  await dialog.getByLabel("教材目录").fill(contents);
  const createResponse = adminPage.waitForResponse((response) => response.url().includes("resources.create"));
  await dialog.getByRole("button", { name: "保存并提交审核" }).click();
  expect((await createResponse).status()).toBe(200);
  const row = adminPage.locator(".admin-table tr", { hasText: marker }).first();
  await expect(row).toContainText("待审核");
  const approveResponse = adminPage.waitForResponse((response) => response.url().includes("resources.approve"));
  await row.getByRole("button", { name: "通过" }).click();
  expect((await approveResponse).status()).toBe(200);
  await expect(row).toContainText("已发布");
  await adminContext.close();

  const publicContext = await browser.newContext({ baseURL });
  const publicPage = await publicContext.newPage();
  await publicPage.goto(`/resources?keyword=${encodeURIComponent(marker)}&subject=全部学科&type=textbook`, { waitUntil: "domcontentloaded" });
  const card = publicPage.locator(".resource-card", { hasText: marker }).first();
  await expect(card).toBeVisible();
  await card.getByRole("link", { name: "详情" }).click();
  await expect(publicPage.getByRole("heading", { name: marker })).toBeVisible();
  await expect(publicPage.getByText("978-7-0000-2026-8", { exact: true })).toBeVisible();
  await expect(publicPage.getByText("高校教材出版测试中心", { exact: true }).first()).toBeVisible();
  await expect(publicPage.getByText("第2版", { exact: true })).toBeVisible();
  await expect(publicPage.getByText("本科高年级", { exact: true })).toBeVisible();
  await expect(publicPage.getByText("第一章 学科信息检索")).toBeVisible();
  await expect(publicPage.getByRole("link", { name: "查看馆藏目录" })).toHaveAttribute("href", catalogUrl);
  await expect(publicPage.getByText(/仅提供经过核验的官方页面、永久标识符或馆藏目录/)).toBeVisible();
  await expect(publicPage.getByRole("link", { name: /PDF|下载|在线阅读/ })).toHaveCount(0);
  await publicContext.close();
});
