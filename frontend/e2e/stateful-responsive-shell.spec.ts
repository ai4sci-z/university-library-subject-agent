import { expect, test, type APIResponse, type Locator, type Page } from "@playwright/test";
import { gotoStable, loginWithCachedSession } from "./helpers/auth";

const ADMIN_USERNAME = process.env.PUBLIC_ADMIN_USERNAME ?? "121212admin";
const ADMIN_PASSWORD = process.env.PUBLIC_ADMIN_PASSWORD ?? "121212";
const USER_USERNAME = process.env.PUBLIC_USER_USERNAME ?? "121212";
const USER_PASSWORD = process.env.PUBLIC_USER_PASSWORD ?? "121212";
const EXPERT_USERNAME = process.env.PUBLIC_EXPERT_USERNAME ?? "121212expert";
const EXPERT_PASSWORD = process.env.PUBLIC_EXPERT_PASSWORD ?? "121212";
const EXPLICIT_API_URL = (process.env.E2E_API_URL ?? process.env.E2E_API_ORIGIN)?.replace(/\/$/, "");

const VIEWPORTS = [
  { width: 320, height: 844 },
  { width: 360, height: 844 },
  { width: 390, height: 844 },
  { width: 412, height: 915 },
  { width: 768, height: 1024 },
  { width: 1100, height: 800 },
  { width: 1180, height: 800 },
  { width: 1181, height: 800 },
  { width: 1280, height: 800 }
] as const;

const CONTINUOUS_HEADER_WIDTHS = [
  320, 360, 390, 412,
  ...Array.from({ length: 11 }, (_, index) => 760 + index * 8),
  ...Array.from({ length: 7 }, (_, index) => 840 + index * 80),
  820, 821, 1179, 1180, 1181, 1319, 1320
] as const;

const ROLE_ACCOUNTS = [
  { role: "user" as const, username: USER_USERNAME, password: USER_PASSWORD, workspaceLabel: null },
  { role: "expert" as const, username: EXPERT_USERNAME, password: EXPERT_PASSWORD, workspaceLabel: "进入专家工作台" },
  { role: "admin" as const, username: ADMIN_USERNAME, password: ADMIN_PASSWORD, workspaceLabel: "进入管理员工作台" }
];

async function clearBrowserAuth(page: Page) {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    window.localStorage.removeItem("library-subject-agent-token");
    window.localStorage.removeItem("library-subject-agent-user");
    window.localStorage.removeItem("library-subject-agent-remember");
    window.sessionStorage.removeItem("library-subject-agent-token");
    window.sessionStorage.removeItem("library-subject-agent-user");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
}

type Box = NonNullable<Awaited<ReturnType<Locator["boundingBox"]>>>;
type FriendLink = { name: string; url: string };

function expectBox(box: Awaited<ReturnType<Locator["boundingBox"]>>, label: string): asserts box is Box {
  expect(box, `${label} 应当具有可测量的可见几何区域`).not.toBeNull();
}

function intersects(a: Box, b: Box) {
  return Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x)
    && Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y);
}

async function topbarGeometry(page: Page) {
  return page.evaluate(() => {
    const viewport = document.documentElement.clientWidth;
    const actions = document.querySelector<HTMLElement>(".top-actions")?.getBoundingClientRect();
    const searchForm = document.querySelector<HTMLElement>(".header-search-form")?.getBoundingClientRect();
    return {
      viewport,
      scrollWidth: document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth,
      actions: actions ? { left: actions.left, right: actions.right } : null,
      searchForm: searchForm ? { left: searchForm.left, right: searchForm.right } : null
    };
  });
}

async function shellGeometry(page: Page) {
  return page.evaluate(() => {
    const viewport = document.documentElement.clientWidth;
    const scrollWidth = document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth;
    const offenders = Array.from(document.querySelectorAll<HTMLElement>("body *")).flatMap((element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (style.display === "none" || style.visibility === "hidden" || rect.width === 0 || rect.height === 0) return [];
      if (rect.left >= -1 && rect.left < viewport && rect.right > viewport + 1) {
        return [`${element.tagName.toLowerCase()}.${element.className.toString().split(/\s+/).slice(0, 2).join(".")} right=${Math.round(rect.right)}`];
      }
      return [];
    }).slice(0, 12);
    return { viewport, scrollWidth, offenders };
  });
}

function extractFriendLinks(payload: unknown): FriendLink[] {
  const seen = new Set<unknown>();
  const visit = (value: unknown): FriendLink[] | undefined => {
    if (!value || typeof value !== "object" || seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item);
        if (found) return found;
      }
      return undefined;
    }
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.items)) {
      const items = record.items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
      if (items.every((item) => typeof item.name === "string" && typeof item.url === "string")) {
        return items.map((item) => ({ name: String(item.name), url: String(item.url) }));
      }
    }
    for (const child of Object.values(record)) {
      const found = visit(child);
      if (found) return found;
    }
    return undefined;
  };
  return visit(payload) ?? [];
}

async function friendLinksFrom(response: APIResponse) {
  expect(response.ok(), `友情链接接口 ${response.status()} ${response.url()}`).toBe(true);
  return extractFriendLinks(await response.json());
}

test("九档视口：真实登录后的顶栏交互状态均不溢出、不漂移", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await loginWithCachedSession(page, {
    username: ADMIN_USERNAME,
    password: ADMIN_PASSWORD,
    role: "admin"
  });

  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    // 前序真实登录用例会推进单账号 sessionVersion。每一档都通过同一认证助手
    // 复核缓存令牌，避免把“匿名顶栏也没横向溢出”误判成管理员布局通过。
    await loginWithCachedSession(page, {
      username: ADMIN_USERNAME,
      password: ADMIN_PASSWORD,
      role: "admin"
    });
    await expect(page.locator(".topbar")).toBeVisible();

    const workspace = page.getByRole("link", { name: "进入管理员工作台" });
    if (viewport.width <= 820) {
      await expect(workspace, `${viewport.width}px 移动顶栏不应重复显示工作台入口`).toBeHidden();
    } else {
      await expect(workspace, `${viewport.width}px 桌面顶栏必须保留管理员工作台入口`).toBeVisible();
      const workspaceBox = await workspace.boundingBox();
      expectBox(workspaceBox, "工作台入口");
      expect(workspaceBox.x).toBeGreaterThanOrEqual(0);
      expect(workspaceBox.x + workspaceBox.width).toBeLessThanOrEqual(viewport.width + 1);
      expect(workspaceBox.width).toBeGreaterThan(workspaceBox.height);
      await expect(workspace).toHaveCSS("writing-mode", "horizontal-tb");
    }

    const notification = page.getByRole("button", { name: /站内通知/ });
    await expect(notification).toBeVisible();
    const notificationBox = await notification.boundingBox();
    expectBox(notificationBox, "通知铃铛");
    const badge = notification.locator(".notification-badge");
    // 通知查询会在首屏挂载后异步更新。这里验证用户真正看到的徽标几何，
    // 不用前一帧 aria-label 的计数去推断后一帧是否应当存在徽标。
    if (await badge.count() > 0) {
      await expect(badge).toBeVisible();
      const [badgeBox, iconBox] = await Promise.all([
        badge.boundingBox(),
        notification.locator("svg").boundingBox()
      ]);
      expectBox(badgeBox, "未读徽标");
      expectBox(iconBox, "铃铛图形");
      expect(await badge.evaluate((element) => element.offsetParent === element.closest(".notification-anchor")), "徽标必须相对铃铛图形锚点定位").toBe(true);
      expect(badgeBox.y).toBeLessThan(notificationBox.y + notificationBox.height / 2);
      expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(notificationBox.x + notificationBox.width + 6);
      expect(badgeBox.y).toBeGreaterThanOrEqual(notificationBox.y - 6);
      expect(badgeBox.x + badgeBox.width / 2, "徽标中心应位于铃铛中心右侧").toBeGreaterThan(iconBox.x + iconBox.width / 2);
      expect(badgeBox.x, "徽标必须与铃铛图形水平相交，不能漂浮在旁边").toBeLessThan(iconBox.x + iconBox.width);
      expect(badgeBox.y + badgeBox.height, "徽标必须与铃铛图形垂直相交，不能漂浮在上方").toBeGreaterThan(iconBox.y);
    }

    await page.getByRole("button", { name: "搜索", exact: true }).click();
    const searchForm = page.locator(".header-search-form");
    const search = page.getByPlaceholder("搜索学科资源…");
    const submit = page.getByRole("button", { name: "执行搜索" });
    await expect(search).toBeFocused();
    await expect(submit).toBeVisible();
    const [formBox, inputBox, submitBox] = await Promise.all([
      searchForm.boundingBox(),
      search.boundingBox(),
      submit.boundingBox()
    ]);
    expectBox(formBox, "搜索框外壳");
    expectBox(inputBox, "搜索输入框");
    expectBox(submitBox, "搜索放大镜");
    expect(inputBox.x).toBeGreaterThanOrEqual(formBox.x - 1);
    expect(inputBox.x + inputBox.width).toBeLessThanOrEqual(submitBox.x + 1);
    expect(submitBox.x + submitBox.width).toBeLessThanOrEqual(formBox.x + formBox.width + 1);
    expect(submitBox.y).toBeGreaterThanOrEqual(formBox.y - 1);
    expect(submitBox.y + submitBox.height).toBeLessThanOrEqual(formBox.y + formBox.height + 1);
    await expect(searchForm).toHaveCSS("border-top-width", "1px");
    await expect(search).toHaveCSS("border-top-width", "0px");
    await expect(search).toHaveCSS("box-shadow", "none");
    await expect(searchForm).toHaveCSS("box-shadow", "none");
    if (viewport.width <= 820) await expect(workspace).toBeHidden();
    else await expect(workspace).toBeVisible();

    let geometry = await shellGeometry(page);
    expect(geometry.scrollWidth, `${viewport.width}px 搜索展开横向溢出：${geometry.offenders.join("；")}`).toBeLessThanOrEqual(geometry.viewport + 1);

    await page.locator("main").first().click({ position: { x: 10, y: 10 } });
    await expect(searchForm, "空搜索框失焦后应收回为单个搜索按钮").toHaveCount(0);

    const mobileMenu = page.getByRole("button", { name: "打开导航菜单" });
    if (viewport.width <= 1180) {
      await expect(mobileMenu).toBeVisible();
      await mobileMenu.click();
      const mobileNav = page.getByRole("navigation", { name: "移动端导航" });
      await expect(mobileNav).toBeVisible();
      await expect(mobileNav.getByRole("link", { name: "管理员工作台", exact: true }), "移动菜单必须保留工作台入口").toBeVisible();
      const personal = mobileNav.getByRole("link", { name: "个人中心" });
      const signout = mobileNav.getByRole("button", { name: "退出登录" });
      const [personalBox, signoutBox] = await Promise.all([
        personal.boundingBox(),
        signout.boundingBox()
      ]);
      expectBox(personalBox, "个人中心菜单项");
      expectBox(signoutBox, "退出登录菜单项");
      expect(Math.abs(personalBox.width - signoutBox.width), "退出登录必须与普通菜单网格项等宽").toBeLessThanOrEqual(1);
      expect(Math.abs(personalBox.height - signoutBox.height), "退出登录必须与普通菜单网格项等高").toBeLessThanOrEqual(1);
      await expect(signout).toHaveCSS("text-align", "center");
      await expect(signout).toHaveCSS("writing-mode", "horizontal-tb");
      geometry = await shellGeometry(page);
      expect(geometry.scrollWidth, `${viewport.width}px 菜单展开横向溢出：${geometry.offenders.join("；")}`).toBeLessThanOrEqual(geometry.viewport + 1);
      await page.getByRole("button", { name: "关闭导航菜单" }).click();
    } else {
      await expect(mobileMenu).toBeHidden();
    }

    await testInfo.attach(`header-state-${viewport.width}.png`, {
      body: await page.screenshot({ fullPage: false }),
      contentType: "image/png"
    });
  }
});

test("三角色连续临界宽度：搜索聚焦不把顶栏操作推出视口", async ({ page }) => {
  // 三类真实账号分别覆盖全部临界宽度；单角色在较慢 CI 上可能需要数分钟，
  // 总时限必须覆盖完整矩阵，不能在第二/第三角色登录时误判为页面失败。
  test.setTimeout(720_000);
  for (const account of ROLE_ACCOUNTS) {
    // 同一 Page 连续验证三类账号时必须先清掉上一角色的浏览器会话；否则
    // 已登录用户访问 /login 会被产品路由送回首页，测试无法真正进入下一角色。
    await clearBrowserAuth(page);
    await loginWithCachedSession(page, account);
    await gotoStable(page, "/");
    for (const width of CONTINUOUS_HEADER_WIDTHS) {
      await page.setViewportSize({ width, height: 844 });
      await expect(page.locator(".topbar")).toBeVisible();
      if (width <= 412) {
        const brand = page.getByRole("link", { name: "学科智能体服务首页" });
        await expect(brand).toContainText("学科智能体服务");
        const brandBox = await brand.boundingBox();
        expectBox(brandBox, `${account.role} ${width}px 移动端品牌`);
        expect(brandBox.x, `${account.role} ${width}px 品牌越过左边界`).toBeGreaterThanOrEqual(-1);
      }
      if (account.role !== "user") {
        const bell = page.getByRole("button", { name: /站内通知/ });
        const badge = bell.locator(".notification-badge");
        if (await badge.count()) {
          const [bellBox, iconBox, badgeBox] = await Promise.all([bell.boundingBox(), bell.locator("svg").boundingBox(), badge.boundingBox()]);
          expectBox(bellBox, `${account.role} ${width}px 通知铃铛`);
          expectBox(iconBox, `${account.role} ${width}px 铃铛图形`);
          expectBox(badgeBox, `${account.role} ${width}px 未读徽标`);
          // 99+ 会比单数字更宽，不能用徽标左缘判断“是否在右上角”；应以
          // 徽标中心和真实 SVG 图形交叠为准，否则宽徽标会被误报成向左漂移。
          expect(badgeBox.x + badgeBox.width / 2, `${account.role} ${width}px 红点中心必须位于铃铛中心右侧`).toBeGreaterThan(iconBox.x + iconBox.width / 2);
          expect(badgeBox.x, `${account.role} ${width}px 红点必须与铃铛图形水平相交`).toBeLessThan(iconBox.x + iconBox.width);
          expect(badgeBox.y + badgeBox.height, `${account.role} ${width}px 红点必须与铃铛图形垂直相交`).toBeGreaterThan(iconBox.y);
          expect(badgeBox.x, `${account.role} ${width}px 红点不得脱离铃铛`).toBeLessThanOrEqual(bellBox.x + bellBox.width + 3);
          expect(badgeBox.y, `${account.role} ${width}px 红点不得垂直漂离铃铛`).toBeLessThanOrEqual(bellBox.y + bellBox.height * .35);
        }
      }
      await page.getByRole("button", { name: "搜索", exact: true }).click();
      await expect(page.getByPlaceholder("搜索学科资源…")).toBeFocused();
      const geometry = await topbarGeometry(page);
      expect(geometry.scrollWidth, `${account.role} ${width}px 搜索聚焦产生页面横向滚动`).toBeLessThanOrEqual(geometry.viewport + 1);
      expect(geometry.actions, `${account.role} ${width}px 应保留顶栏操作区`).not.toBeNull();
      expect(geometry.actions!.left, `${account.role} ${width}px 顶栏操作区越过左边界`).toBeGreaterThanOrEqual(-1);
      expect(geometry.actions!.right, `${account.role} ${width}px 顶栏操作区越过右边界`).toBeLessThanOrEqual(width + 1);
      expect(geometry.searchForm!.left, `${account.role} ${width}px 搜索框越过左边界`).toBeGreaterThanOrEqual(-1);
      expect(geometry.searchForm!.right, `${account.role} ${width}px 搜索框越过右边界`).toBeLessThanOrEqual(width + 1);
      const [searchBrandBox, actionsBox] = await Promise.all([
        page.locator(".topbar>.logo>b").boundingBox(),
        page.locator(".top-actions").boundingBox()
      ]);
      expectBox(searchBrandBox, `${account.role} ${width}px 搜索展开品牌`);
      expectBox(actionsBox, `${account.role} ${width}px 搜索展开操作区`);
      expect(intersects(searchBrandBox, actionsBox), `${account.role} ${width}px 搜索展开时品牌不得与操作区重叠`).toBe(false);
      if (account.workspaceLabel) {
        // 首页 Hero 也有同名 CTA；这里必须只测顶栏入口，避免把正文按钮当成
        // 顶栏工作台入口而产生假失败。
        const workspace = page.locator(".top-actions").getByRole("link", { name: account.workspaceLabel });
        if (width <= 820) await expect(workspace).toBeHidden();
        else {
          await expect(workspace).toBeVisible();
          await expect(workspace).toHaveCSS("writing-mode", "horizontal-tb");
        }
      }
      await page.locator("main").first().click({ position: { x: 5, y: 5 } });
      await expect(page.locator(".header-search-form")).toHaveCount(0, { timeout: 1_000 });
    }
  }
});

test("匿名与三角色四档移动顶栏：品牌完整、菜单同列、搜索与通知不溢出", async ({ page }) => {
  test.setTimeout(240_000);
  const states = [{ role: "anonymous" as const }, ...ROLE_ACCOUNTS];

  for (const state of states) {
    await clearBrowserAuth(page);
    if (state.role !== "anonymous") await loginWithCachedSession(page, state);

    for (const width of [320, 360, 390, 412]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/", { waitUntil: "domcontentloaded" });

      const brand = page.getByRole("link", { name: "学科智能体服务首页" });
      await expect(brand).toContainText("学科智能体服务");
      const brandBox = await brand.boundingBox();
      expectBox(brandBox, `${state.role} ${width}px 品牌`);
      expect(brandBox.x).toBeGreaterThanOrEqual(-1);
      expect(brandBox.x + brandBox.width, `${state.role} ${width}px 品牌不得被右侧裁切`).toBeLessThanOrEqual(width + 1);

      await page.getByRole("button", { name: "搜索", exact: true }).click();
      await expect(page.getByPlaceholder("搜索学科资源…")).toBeFocused();
      let geometry = await topbarGeometry(page);
      expect(geometry.scrollWidth, `${state.role} ${width}px 搜索展开不得产生横向滚动`).toBeLessThanOrEqual(width + 1);
      expect(geometry.actions!.right).toBeLessThanOrEqual(width + 1);
      expect(geometry.searchForm!.left).toBeGreaterThanOrEqual(-1);
      await page.locator("main").first().click({ position: { x: 5, y: 5 } });

      const bell = page.getByRole("button", { name: /站内通知/ });
      if (state.role === "anonymous") {
        await expect(bell).toHaveCount(0);
      } else {
        await expect(bell).toBeVisible();
        const badge = bell.locator(".notification-badge");
        if (await badge.count()) {
          const [iconBox, badgeBox] = await Promise.all([bell.locator("svg").boundingBox(), badge.boundingBox()]);
          expectBox(iconBox, `${state.role} ${width}px 铃铛图形`);
          expectBox(badgeBox, `${state.role} ${width}px 通知徽标`);
          expect(badgeBox.x, "红点必须与铃铛图形水平相交").toBeLessThan(iconBox.x + iconBox.width);
          expect(badgeBox.y + badgeBox.height, "红点必须与铃铛图形垂直相交").toBeGreaterThan(iconBox.y);
        }
        await bell.click();
        const notificationPanel = page.locator(".notification-panel");
        await expect(notificationPanel).toBeVisible();
        if (width <= 360) {
          const panelBox = await notificationPanel.boundingBox();
          expectBox(panelBox, `${state.role} ${width}px 通知面板`);
          expect(panelBox.x, "通知面板不得越过左边界").toBeGreaterThanOrEqual(-1);
          expect(panelBox.x + panelBox.width, "通知面板不得越过右边界").toBeLessThanOrEqual(width + 1);
          expect((await shellGeometry(page)).scrollWidth, "通知面板不得产生页面横向滚动").toBeLessThanOrEqual(width + 1);
        }
        await bell.click();
      }

      await page.getByRole("button", { name: "打开导航菜单" }).click();
      const mobileNav = page.getByRole("navigation", { name: "移动端导航" });
      await expect(mobileNav).toBeVisible();
      const adminWorkspace = mobileNav.getByRole("link", { name: "管理员工作台", exact: true });
      const expertWorkspace = mobileNav.getByRole("link", { name: "专家工作台", exact: true });
      if (state.role === "admin") {
        await expect(adminWorkspace).toBeVisible();
        await expect(expertWorkspace).toHaveCount(0);
      } else if (state.role === "expert") {
        await expect(expertWorkspace).toBeVisible();
        await expect(adminWorkspace).toHaveCount(0);
      } else {
        await expect(adminWorkspace).toHaveCount(0);
        await expect(expertWorkspace).toHaveCount(0);
      }

      const menuItems = mobileNav.locator(":scope > a, :scope > button");
      const boxes = await menuItems.evaluateAll((elements) => elements.map((element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, width: rect.width, height: rect.height, right: rect.right };
      }));
      expect(boxes.length).toBeGreaterThan(0);
      for (const box of boxes) {
        expect(box.left).toBeGreaterThanOrEqual(-1);
        expect(box.right).toBeLessThanOrEqual(width + 1);
        expect(box.height).toBe(44);
      }
      if (state.role !== "anonymous") {
        const personal = mobileNav.getByRole("link", { name: "个人中心" });
        const signout = mobileNav.getByRole("button", { name: "退出登录" });
        const [personalBox, signoutBox] = await Promise.all([personal.boundingBox(), signout.boundingBox()]);
        expectBox(personalBox, `${state.role} ${width}px 个人中心`);
        expectBox(signoutBox, `${state.role} ${width}px 退出登录`);
        expect(Math.abs(personalBox.width - signoutBox.width)).toBeLessThanOrEqual(1);
        expect(Math.abs(personalBox.height - signoutBox.height)).toBeLessThanOrEqual(1);
      }
      geometry = await topbarGeometry(page);
      expect(geometry.scrollWidth, `${state.role} ${width}px 菜单展开不得产生横向滚动`).toBeLessThanOrEqual(width + 1);
      await page.getByRole("button", { name: "关闭导航菜单" }).click();
    }
  }
});

test("三角色 760–840 临界宽度：品牌、菜单权限和退出对齐稳定", async ({ page }) => {
  test.setTimeout(300_000);
  for (const account of ROLE_ACCOUNTS) {
    await clearBrowserAuth(page);
    await loginWithCachedSession(page, account);
    for (const width of Array.from({ length: 11 }, (_, index) => 760 + index * 8)) {
      await page.setViewportSize({ width, height: 844 });
      await gotoStable(page, "/");
      const brand = page.getByRole("link", { name: "学科智能体服务首页" });
      await expect(brand).toBeVisible();
      const brandBox = await brand.boundingBox();
      expectBox(brandBox, `${account.role} ${width}px 品牌`);
      expect(brandBox.x).toBeGreaterThanOrEqual(-1);
      expect(brandBox.x + brandBox.width).toBeLessThanOrEqual(width + 1);
      await expect(brand).toContainText("学科智能体服务");

      const menuButton = page.getByRole("button", { name: "打开导航菜单" });
      await expect(menuButton).toBeVisible();
      await menuButton.click();
      const mobileNav = page.getByRole("navigation", { name: "移动端导航" });
      const adminWorkspace = mobileNav.getByRole("link", { name: "管理员工作台", exact: true });
      const expertWorkspace = mobileNav.getByRole("link", { name: "专家工作台", exact: true });
      if (account.role === "admin") {
        await expect(adminWorkspace).toBeVisible();
        await expect(expertWorkspace).toHaveCount(0);
      } else if (account.role === "expert") {
        await expect(expertWorkspace).toBeVisible();
        await expect(adminWorkspace).toHaveCount(0);
      } else {
        await expect(adminWorkspace).toHaveCount(0);
        await expect(expertWorkspace).toHaveCount(0);
      }
      const personal = mobileNav.getByRole("link", { name: "个人中心" });
      const signout = mobileNav.getByRole("button", { name: "退出登录" });
      const [personalBox, signoutBox] = await Promise.all([personal.boundingBox(), signout.boundingBox()]);
      expectBox(personalBox, `${account.role} ${width}px 个人中心`);
      expectBox(signoutBox, `${account.role} ${width}px 退出登录`);
      expect(Math.abs(personalBox.width - signoutBox.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(personalBox.height - signoutBox.height)).toBeLessThanOrEqual(1);
      expect((await shellGeometry(page)).scrollWidth).toBeLessThanOrEqual(width + 1);
      await page.getByRole("button", { name: "关闭导航菜单" }).click();
    }
  }
});

test("320/360 长搜索词按 Enter 后完整进入资源检索且顶栏不溢出", async ({ page }) => {
  const keyword = "量子信息与人工智能交叉学科资源长关键词";
  await clearBrowserAuth(page);
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 844 });
    await gotoStable(page, "/");
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    const input = page.getByPlaceholder("搜索学科资源…");
    await input.fill(keyword);
    expect((await shellGeometry(page)).scrollWidth, `${width}px 长搜索词不得撑宽页面`).toBeLessThanOrEqual(width + 1);
    await input.press("Enter");
    await expect(page).toHaveURL(/\/resources\?/);
    await expect.poll(() => new URL(page.url()).searchParams.get("keyword"), {
      message: `${width}px 搜索提交后必须完整保留关键词`
    }).toBe(keyword);
    await expect(page.locator(".header-search-form")).toHaveCount(0);
    expect((await shellGeometry(page)).scrollWidth, `${width}px 提交搜索后不得横向溢出`).toBeLessThanOrEqual(width + 1);
  }
});

test("九档视口：管理端移动工具栏不遮挡标题，抽屉有独立安全槽", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  await loginWithCachedSession(page, {
    username: ADMIN_USERNAME,
    password: ADMIN_PASSWORD,
    role: "admin"
  });

  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    await page.goto("/admin/experts", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "专家管理" })).toBeVisible();
    const geometry = await shellGeometry(page);
    expect(geometry.scrollWidth, `${viewport.width}px 管理端横向溢出：${geometry.offenders.join("；")}`).toBeLessThanOrEqual(geometry.viewport + 1);

    const toolbar = page.locator(".admin-mobile-toolbar");
    const top = page.locator(".admin-top");
    if (viewport.width <= 820) {
      await expect(toolbar).toBeVisible();
      const menu = toolbar.getByRole("button", { name: "打开菜单" });
      const [toolbarBox, menuBox, topBox] = await Promise.all([
        toolbar.boundingBox(),
        menu.boundingBox(),
        top.boundingBox()
      ]);
      expectBox(toolbarBox, "管理端移动工具栏");
      expectBox(menuBox, "管理端抽屉按钮");
      expectBox(topBox, "管理页标题区域");
      expect(intersects(menuBox, topBox), "抽屉按钮不得遮住页面标题或说明").toBe(false);
      expect(toolbarBox.y + toolbarBox.height).toBeLessThanOrEqual(topBox.y + 1);
      await menu.click();
      const side = page.locator(".admin-side");
      await expect(side).toBeVisible();
      await expect.poll(async () => (await side.boundingBox())?.x ?? -999, {
        message: "管理端抽屉动画结束后必须完整进入视口",
        timeout: 3_000
      }).toBeGreaterThanOrEqual(-1);
      const sideBox = await side.boundingBox();
      expectBox(sideBox, "管理端抽屉");
      expect(sideBox.x).toBeGreaterThanOrEqual(-1);
      expect(sideBox.x + sideBox.width).toBeLessThanOrEqual(viewport.width + 1);
      const close = toolbar.getByRole("button", { name: "关闭菜单" });
      const closeReceivesPointer = await close.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        const topmost = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return topmost === button || Boolean(topmost && button.contains(topmost));
      });
      expect(closeReceivesPointer, "抽屉展开后关闭按钮不得被侧栏拦截 pointer events").toBe(true);
      await close.click();
    } else {
      await expect(toolbar).toBeHidden();
      await expect(page.locator(".admin-side")).toBeVisible();
    }

    await testInfo.attach(`admin-shell-${viewport.width}.png`, {
      body: await page.screenshot({ fullPage: false }),
      contentType: "image/png"
    });
  }
});

test("专家端移动工具栏不遮挡标题，抽屉与退出操作沿用公共安全槽", async ({ page }) => {
  await loginWithCachedSession(page, {
    username: EXPERT_USERNAME,
    password: EXPERT_PASSWORD,
    role: "expert"
  });

  for (const viewport of VIEWPORTS.filter(({ width }) => width <= 820)) {
    await page.setViewportSize(viewport);
    await page.goto("/expert", { waitUntil: "domcontentloaded" });
    const toolbar = page.locator(".admin-mobile-toolbar");
    const menu = toolbar.getByRole("button", { name: "打开菜单" });
    const top = page.locator(".admin-top");
    const [toolbarBox, menuBox, topBox] = await Promise.all([toolbar.boundingBox(), menu.boundingBox(), top.boundingBox()]);
    expectBox(toolbarBox, "专家端移动工具栏");
    expectBox(menuBox, "专家端抽屉按钮");
    expectBox(topBox, "专家端标题区域");
    expect(intersects(menuBox, topBox), "专家端抽屉按钮不得遮住页面标题或说明").toBe(false);
    expect(toolbarBox.y + toolbarBox.height).toBeLessThanOrEqual(topBox.y + 1);
    await menu.click();
    const side = page.locator(".admin-side");
    const logout = page.locator(".admin-side .logout-btn");
    await expect(logout).toBeVisible();
    await expect(logout).toHaveCSS("text-align", "left");
    const [sideBox, logoutBox] = await Promise.all([side.boundingBox(), logout.boundingBox()]);
    expectBox(sideBox, "专家端移动抽屉");
    expectBox(logoutBox, "专家端退出操作");
    // 320px 下抽屉宽 85vw，扣除左右内边距与边框后的真实内容宽为 239px；
    // 退出项应填满抽屉内容区，而不是依赖脆弱的 240px 魔数。
    expect(logoutBox.width).toBeGreaterThanOrEqual(sideBox.width - 34);
    await toolbar.getByRole("button", { name: "关闭菜单" }).click();
    const geometry = await shellGeometry(page);
    expect(geometry.scrollWidth, `${viewport.width}px 专家端横向溢出：${geometry.offenders.join("；")}`).toBeLessThanOrEqual(geometry.viewport + 1);
  }
});

test("九档视口：首页页脚与真实 friendLinks.list 返回逐项一致", async ({ page }, testInfo) => {
  test.setTimeout(60_000);

  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    const pageOrigin = new URL(test.info().project.use.baseURL as string).origin;
    const apiOrigin = EXPLICIT_API_URL
      ?? (pageOrigin === "http://127.0.0.1:5173" ? "http://127.0.0.1:8787" : pageOrigin);
    const response = await page.request.get(`${apiOrigin}/trpc/friendLinks.list?input=${encodeURIComponent(JSON.stringify({ json: null }))}`);
    const expectedLinks = await friendLinksFrom(response);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const group = page.locator(".footer-friend-links");
    await group.scrollIntoViewIfNeeded();
    await expect(group).toBeVisible();
    await expect(group.locator("b")).toHaveText("友情链接");
    await expect(group).not.toContainText("友情链接加载中");
    const renderedLinks = group.getByRole("link");
    await expect(renderedLinks).toHaveCount(expectedLinks.length);
    for (const [index, expectedLink] of expectedLinks.entries()) {
      await expect(renderedLinks.nth(index)).toHaveText(expectedLink.name);
      await expect(renderedLinks.nth(index)).toHaveAttribute("href", expectedLink.url);
      await expect(renderedLinks.nth(index)).toHaveAttribute("target", "_blank");
    }
    if (expectedLinks.length === 0) {
      await expect(group).toContainText("暂无友情链接");
    }
    const geometry = await shellGeometry(page);
    expect(geometry.scrollWidth, `${viewport.width}px 页脚横向溢出：${geometry.offenders.join("；")}`).toBeLessThanOrEqual(geometry.viewport + 1);
    await testInfo.attach(`footer-friend-links-${viewport.width}.json`, {
      body: Buffer.from(JSON.stringify({ viewport, expectedLinks }, null, 2)),
      contentType: "application/json"
    });
  }
});
