import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const ADMIN_USERNAME = process.env.PUBLIC_ADMIN_USERNAME ?? "121212admin";
const ADMIN_PASSWORD = process.env.PUBLIC_ADMIN_PASSWORD ?? "121212";
const footerSourceUrl = new URL("../src/components/layout/Footer.tsx", import.meta.url);

test("页脚友情链接由公开接口动态渲染，并为加载与空数据保留明确状态", async ({ page }) => {
  const source = await readFile(footerSourceUrl, "utf8");
  expect(source).toContain("api.friendLinks.list.query()");
  expect(source).toContain("友情链接加载中");
  expect(source).toContain("暂无友情链接");

  let friendLinksRequests = 0;
  await page.route("**/trpc/**", (route) => {
    const procedures = decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
    if (!procedures.includes("friendLinks.list")) return route.continue();
    friendLinksRequests += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(procedures.map((procedure) => ({
        result: {
          data: procedure === "friendLinks.list"
            ? { items: [
                { id: 1, name: "国家图书馆", url: "https://www.nlc.cn", sortOrder: 1, visible: true },
                { id: 2, name: "CALIS", url: "https://www.calis.edu.cn", sortOrder: 2, visible: true }
              ] }
            : null
        }
      })))
    });
  });
  await page.goto("/terms", { waitUntil: "domcontentloaded" });
  const group = page.locator(".footer-friend-links");
  await expect(group).toBeVisible();
  await expect.poll(() => friendLinksRequests).toBeGreaterThan(0);
  await expect(group.getByRole("link")).toHaveCount(2);
  await expect(group.getByRole("link", { name: "国家图书馆" })).toHaveAttribute("href", "https://www.nlc.cn");
  await expect(group.getByRole("link", { name: "CALIS" })).toHaveAttribute("href", "https://www.calis.edu.cn");
});

test("真实管理员页面在窄桌面与手机保持顶栏、审计、LLM 和友情链接布局完整", async ({ page }) => {
  test.setTimeout(90_000);
  await loginWithCachedSession(page, { username: ADMIN_USERNAME, password: ADMIN_PASSWORD, role: "admin" });

  for (const width of [1280, 1100, 820, 412, 390, 360, 320]) {
    await page.setViewportSize({ width, height: width >= 1000 ? 800 : 844 });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const workspace = page.getByRole("link", { name: "进入管理员工作台" });
    await expect(workspace).toBeVisible();
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    const search = page.getByPlaceholder("搜索学科资源…");
    await search.focus();
    await expect(search).toBeFocused();
    await expect(workspace).toBeVisible();
    const searchForm = page.locator(".header-search-form");
    const searchSubmit = page.getByRole("button", { name: "执行搜索" });
    const [formBox, inputBox, submitBox] = await Promise.all([searchForm.boundingBox(), search.boundingBox(), searchSubmit.boundingBox()]);
    [formBox, inputBox, submitBox].forEach((box) => expect(box).not.toBeNull());
    expect(submitBox!.x + submitBox!.width).toBeLessThanOrEqual(formBox!.x + formBox!.width + 1);
    expect(inputBox!.x + inputBox!.width).toBeLessThanOrEqual(submitBox!.x + 1);
    await expect(search).toHaveCSS("border-top-width", "0px");
    await expect(search).toHaveCSS("box-shadow", "none");
    await expect(searchForm).toHaveCSS("box-shadow", "none");
    const geometry = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scrollWidth: document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth,
      actionsRight: document.querySelector(".top-actions")!.getBoundingClientRect().right,
      offenders: Array.from(document.querySelectorAll("body *")).flatMap((element) => {
        const rect = element.getBoundingClientRect();
        return rect.right > document.documentElement.clientWidth + 1
          ? [`${element.tagName.toLowerCase()}.${String((element as HTMLElement).className).split(/\s+/).slice(0, 2).join(".")} right=${Math.round(rect.right)}`]
          : [];
      }).slice(0, 8)
    }));
    expect(geometry.scrollWidth, `横向溢出元素：${geometry.offenders.join("；")}`).toBe(geometry.viewport);
    expect(geometry.actionsRight).toBeLessThanOrEqual(geometry.viewport + 1);

    if (width === 390) {
      await page.getByRole("button", { name: "打开导航菜单" }).click();
      const personal = page.locator(".mobile-nav a", { hasText: "个人中心" });
      const signout = page.locator(".mobile-nav>.mobile-signout");
      const [personalBox, signoutBox] = await Promise.all([personal.boundingBox(), signout.boundingBox()]);
      expect(personalBox).not.toBeNull();
      expect(signoutBox).not.toBeNull();
      expect(Math.abs(personalBox!.width - signoutBox!.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(personalBox!.height - signoutBox!.height)).toBeLessThanOrEqual(1);
    }
  }

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/admin/llm", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "LLM 配置" })).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/预留配置|当前版本未生效|LLM_MAX_OUTPUT_TOKENS/);

  const auditResponse = page.waitForResponse((response) => response.url().includes("audit.list"));
  await page.goto("/admin/audit", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "操作审计" })).toBeVisible();
  expect((await auditResponse).status()).toBe(200);
  const toolbar = page.locator(".admin-audit-toolbar");
  const refresh = page.locator(".admin-audit-refresh");
  const desktopBoxes = await Promise.all([page.getByLabel("操作名称"), page.getByLabel("执行结果"), refresh].map((item) => item.boundingBox()));
  desktopBoxes.forEach((box) => expect(box).not.toBeNull());
  expect(Math.max(...desktopBoxes.map((box) => box!.y)) - Math.min(...desktopBoxes.map((box) => box!.y))).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 390, height: 844 });
  const [toolbarBox, actionBox, outcomeBox, refreshBox] = await Promise.all([
    toolbar.boundingBox(),
    page.getByLabel("操作名称").boundingBox(),
    page.getByLabel("执行结果").boundingBox(),
    refresh.boundingBox()
  ]);
  [toolbarBox, actionBox, outcomeBox, refreshBox].forEach((box) => expect(box).not.toBeNull());
  expect(actionBox!.width).toBeGreaterThanOrEqual(toolbarBox!.width - 26);
  expect(outcomeBox!.width).toBeGreaterThanOrEqual(toolbarBox!.width - 26);
  expect(refreshBox!.width).toBeGreaterThanOrEqual(toolbarBox!.width - 26);

  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const menu = page.getByRole("button", { name: "打开菜单" });
    const adminTop = page.locator(".admin-top");
    const [menuBox, adminTopBox] = await Promise.all([menu.boundingBox(), adminTop.boundingBox()]);
    expect(menuBox).not.toBeNull();
    expect(adminTopBox).not.toBeNull();
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(adminTopBox!.y + 1);
    const pageWidth = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scrollWidth: document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth
    }));
    expect(pageWidth.scrollWidth).toBeLessThanOrEqual(pageWidth.viewport + 1);
  }

  const friendLinksResponse = page.waitForResponse((response) => response.url().includes("friendLinks.list"));
  await page.goto("/", { waitUntil: "domcontentloaded" });
  expect((await friendLinksResponse).status()).toBe(200);
  const friendLinks = page.locator(".footer-friend-links a");
  await expect(page.locator(".footer")).toBeVisible();
  const friendLinkCount = await friendLinks.count();
  for (let index = 0; index < friendLinkCount; index += 1) {
    await expect(friendLinks.nth(index)).toHaveAttribute("href", /^https?:\/\//);
    await expect(friendLinks.nth(index)).toHaveAttribute("target", "_blank");
  }
});
