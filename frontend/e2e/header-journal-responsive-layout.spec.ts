import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

const stylesheetUrl = new URL("../src/styles/static-prototype.css", import.meta.url);
const headerSourceUrl = new URL("../src/components/layout/Header.tsx", import.meta.url);
const journalsSourceUrl = new URL("../src/pages/Journals.tsx", import.meta.url);

const navigation = ["首页", "学科资源", "智能问答", "期刊导航", "学术活动", "前沿动态", "知识图谱", "专家学者", "帮助"];

async function renderHeader(page: Page, role: "admin" | "expert", width: number, searchOpen = false) {
  const css = await readFile(stylesheetUrl, "utf8");
  const full = role === "admin" ? "管理员工作台" : "专家工作台";
  const short = role === "admin" ? "管理台" : "专家台";
  await page.setViewportSize({ width, height: 844 });
  await page.setContent(`
    <style>${css}</style>
    <header class="topbar${searchOpen ? " search-open" : ""}">
      <a class="logo"><span>✦</span><b>学科智能体服务</b></a>
      <nav id="mainNav">${navigation.map((item) => `<a>${item}</a>`).join("")}</nav>
      <div class="top-actions">
        <div class="header-search-shell">
          <button class="icon-btn header-search-trigger" type="button" aria-label="搜索" aria-expanded="${searchOpen}">⌕</button>
          ${searchOpen ? `<form class="header-search-form">
            <input placeholder="搜索学科资源…" class="h-9 w-44 rounded-full border border-slate-200 bg-slate-50 px-3.5 text-xs outline-none transition focus:border-sky-300 focus:bg-white">
            <button class="icon-btn header-search-submit" type="submit" aria-label="执行搜索">⌕</button>
          </form>` : ""}
        </div>
        <a class="admin-entry" aria-label="进入${full}">
          <span class="workspace-entry-full">${full}</span>
          <span class="workspace-entry-short" aria-hidden="true">${short}</span>
        </a>
        <div class="relative flex items-center self-center" data-notifications><button class="icon-btn" aria-label="站内通知"><span class="notification-anchor"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor"><path d="M18 8.4a6 6 0 1 0-12 0c0 6-2.4 7.2-2.4 7.2h16.8S18 14.4 18 8.4Z"/></svg><i class="notification-badge">8</i></span></button></div>
        <a class="avatar" aria-label="个人中心">测</a>
        <button class="mobile-menu-button" aria-label="打开导航菜单">☰</button>
      </div>
      <nav class="mobile-nav" aria-label="移动端导航">
        ${navigation.map((item) => `<a>${item}</a>`).join("")}
        <a>${full}</a><a>个人中心</a><button type="button" class="mobile-signout">退出登录</button>
      </nav>
    </header>
  `);
}

test("1280 窄桌面工作台入口使用横向短标签且不挤出顶栏", async ({ page }) => {
  const source = await readFile(headerSourceUrl, "utf8");
  expect(source).toContain('aria-label="进入管理员工作台"');
  expect(source).toContain('aria-label="进入专家工作台"');

  for (const role of ["admin", "expert"] as const) {
    await renderHeader(page, role, 1280);
    const entry = page.locator(".top-actions>.admin-entry");
    await expect(entry).toBeVisible();
    await expect(entry.locator(".workspace-entry-short")).toBeVisible();
    await expect(entry.locator(".workspace-entry-full")).toBeHidden();
    await expect(entry).toHaveCSS("white-space", "nowrap");
    await expect(entry).toHaveCSS("writing-mode", "horizontal-tb");
    const geometry = await entry.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const parent = element.closest(".topbar")!.getBoundingClientRect();
      return { width: rect.width, height: rect.height, left: rect.left, right: rect.right, parentLeft: parent.left, parentRight: parent.right };
    });
    expect(geometry.width).toBeGreaterThan(geometry.height);
    expect(geometry.left).toBeGreaterThanOrEqual(geometry.parentLeft);
    expect(geometry.right).toBeLessThanOrEqual(geometry.parentRight + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
  }
});

test("390 移动端工作台入口收进菜单且退出项同列对齐", async ({ page }) => {
  for (const role of ["admin", "expert"] as const) {
    await renderHeader(page, role, 390);
    const topEntry = page.locator(".top-actions>.admin-entry");
    await expect(topEntry).toBeHidden();
    await expect(topEntry).toHaveCSS("writing-mode", "horizontal-tb");
    await expect(page.locator("#mainNav")).toBeHidden();
    await expect(page.locator(".mobile-menu-button")).toBeVisible();
    const expected = role === "admin" ? "管理员工作台" : "专家工作台";
    const mobileEntry = page.locator(".mobile-nav a", { hasText: expected });
    await expect(mobileEntry).toBeVisible();
    await expect(mobileEntry).toHaveCSS("writing-mode", "horizontal-tb");
    const geometry = await mobileEntry.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { width: rect.width, height: rect.height, right: rect.right };
    });
    expect(geometry.width).toBeGreaterThan(geometry.height);
    expect(geometry.right).toBeLessThanOrEqual(391);
    const personal = page.locator(".mobile-nav a", { hasText: "个人中心" });
    const signout = page.locator(".mobile-nav>.mobile-signout");
    const [personalBox, signoutBox] = await Promise.all([personal.boundingBox(), signout.boundingBox()]);
    expect(personalBox).not.toBeNull();
    expect(signoutBox).not.toBeNull();
    expect(Math.abs(personalBox!.width - signoutBox!.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(personalBox!.height - signoutBox!.height)).toBeLessThanOrEqual(1);
    await expect(signout).toHaveCSS("text-align", "center");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  }
});

test("宽屏搜索表单在放大镜下方，窄屏保持顶栏内展开且不同角色不溢出", async ({ page }) => {
  const source = await readFile(headerSourceUrl, "utf8");
  expect(source).toContain("header-search-shell");

  for (const role of ["admin", "expert"] as const) {
    for (const width of [1280, 1181, 1180, 1100, 820, 412, 390, 360, 320]) {
      await renderHeader(page, role, width, true);
      const trigger = page.locator(".header-search-trigger");
      const input = page.getByPlaceholder("搜索学科资源…");
      await input.focus();
      await expect(input).toBeFocused();
      const entry = page.locator(".top-actions>.admin-entry");
      if (width <= 820) await expect(entry).toBeHidden();
      else await expect(entry).toBeVisible();
      const bell = page.getByRole("button", { name: "站内通知" });
      const badge = bell.locator(".notification-badge");
      const [bellBox, badgeBox] = await Promise.all([bell.boundingBox(), badge.boundingBox()]);
      expect(bellBox).not.toBeNull();
      expect(badgeBox).not.toBeNull();
      expect(badgeBox!.y).toBeLessThan(bellBox!.y + bellBox!.height / 2);
      expect(await badge.evaluate((element) => element.offsetParent === element.closest(".notification-anchor"))).toBe(true);
      const iconBox = await bell.locator("svg").boundingBox();
      expect(iconBox).not.toBeNull();
      expect(badgeBox!.x + badgeBox!.width / 2).toBeGreaterThan(iconBox!.x + iconBox!.width / 2);
      expect(badgeBox!.x).toBeLessThan(iconBox!.x + iconBox!.width);
      expect(badgeBox!.y + badgeBox!.height).toBeGreaterThan(iconBox!.y);
      const form = page.locator(".header-search-form");
      const submit = page.getByRole("button", { name: "执行搜索" });
      const [topbarBox, shellBox, triggerBox, formBox, inputBox, submitBox] = await Promise.all([
        page.locator(".topbar").boundingBox(),
        page.locator(".header-search-shell").boundingBox(),
        trigger.boundingBox(),
        form.boundingBox(),
        input.boundingBox(),
        submit.boundingBox()
      ]);
      [topbarBox, shellBox, formBox, inputBox, submitBox].forEach((box) => expect(box).not.toBeNull());
      if (width > 1180) {
        await expect(trigger).toBeVisible();
        expect(triggerBox).not.toBeNull();
        expect(formBox!.y).toBeGreaterThanOrEqual(topbarBox!.y + topbarBox!.height);
        expect(formBox!.width).toBeLessThanOrEqual(293);
        expect(formBox!.x).toBeLessThanOrEqual(triggerBox!.x);
        expect(Math.abs((formBox!.x + formBox!.width) - (shellBox!.x + shellBox!.width))).toBeLessThanOrEqual(7);
      } else {
        await expect(trigger).toBeHidden();
        expect(formBox!.y).toBeGreaterThanOrEqual(topbarBox!.y - 1);
        expect(formBox!.y + formBox!.height).toBeLessThanOrEqual(topbarBox!.y + topbarBox!.height + 1);
      }
      expect(submitBox!.x + submitBox!.width).toBeLessThanOrEqual(formBox!.x + formBox!.width + 1);
      expect(inputBox!.x + inputBox!.width).toBeLessThanOrEqual(submitBox!.x + 1);
      await expect(input).toHaveCSS("box-shadow", "none");
      const geometry = await page.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        scrollWidth: document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth,
        actionRight: document.querySelector(".top-actions")!.getBoundingClientRect().right
      }));
      expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.viewport + 1);
      expect(geometry.actionRight).toBeLessThanOrEqual(geometry.viewport + 1);
    }
  }
});

test("动态缩放 760–1320px：导航状态没有临界空档，铃铛徽标始终贴合图形", async ({ page }) => {
  await renderHeader(page, "admin", 1320);
  const widths = [
    1181,
    1180,
    ...Array.from({ length: 71 }, (_, index) => 1320 - index * 8),
    ...Array.from({ length: 71 }, (_, index) => 760 + index * 8)
  ];

  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    const desktopNav = page.locator("#mainNav");
    const menuButton = page.getByRole("button", { name: "打开导航菜单" });
    if (width <= 1180) {
      await expect(desktopNav, `${width}px 应切换为紧凑菜单`).toBeHidden();
      await expect(menuButton, `${width}px 菜单按钮应可见`).toBeVisible();
    } else {
      await expect(desktopNav, `${width}px 应保留桌面导航`).toBeVisible();
      await expect(menuButton, `${width}px 不应重复显示菜单按钮`).toBeHidden();
    }

    const entry = page.locator(".top-actions>.admin-entry");
    const bell = page.getByRole("button", { name: "站内通知" });
    const badge = bell.locator(".notification-badge");
    const [entryBox, bellBox, iconBox, badgeBox] = await Promise.all([
      entry.boundingBox(),
      bell.boundingBox(),
      bell.locator("svg").boundingBox(),
      badge.boundingBox()
    ]);
    [bellBox, iconBox, badgeBox].forEach((box) => expect(box, `${width}px 几何元素不可测`).not.toBeNull());
    if (width <= 820) expect(entryBox, `${width}px 顶栏工作台入口应收进移动菜单`).toBeNull();
    else {
      expect(entryBox, `${width}px 顶栏工作台入口应可测`).not.toBeNull();
      expect(entryBox!.x).toBeGreaterThanOrEqual(-1);
      expect(entryBox!.x + entryBox!.width).toBeLessThanOrEqual(width + 1);
    }
    expect(bellBox!.x + bellBox!.width).toBeLessThanOrEqual(width + 1);
    expect(badgeBox!.x, `${width}px 红点与铃铛图形水平分离`).toBeLessThan(iconBox!.x + iconBox!.width);
    expect(badgeBox!.y + badgeBox!.height, `${width}px 红点与铃铛图形垂直分离`).toBeGreaterThan(iconBox!.y);

    const geometry = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scrollWidth: document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth,
      topbarLeft: document.querySelector(".topbar")!.getBoundingClientRect().left,
      topbarRight: document.querySelector(".topbar")!.getBoundingClientRect().right,
      actionsRight: document.querySelector(".top-actions")!.getBoundingClientRect().right
    }));
    expect(geometry.scrollWidth, `${width}px 出现页面级横向溢出`).toBeLessThanOrEqual(geometry.viewport + 1);
    expect(geometry.topbarLeft).toBeGreaterThanOrEqual(-1);
    expect(geometry.topbarRight).toBeLessThanOrEqual(width + 1);
    expect(geometry.actionsRight).toBeLessThanOrEqual(width + 1);
  }
});

test("期刊核心收录徽标在 1280 与 390 都固定在整张卡片右上角", async ({ page }) => {
  const source = await readFile(journalsSourceUrl, "utf8");
  expect(source).toContain('className="journal-heading"');
  expect(source).toContain("核心收录");
  const css = await readFile(stylesheetUrl, "utf8");

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.setContent(`
      <style>${css}</style>
      <main class="container page-content">
        <div class="journal-list">
          <article>
            <div class="journal-logo">管</div>
            <div class="journal-main">
              <div class="journal-heading">
                <h3>中国高校图书馆学科服务与知识组织研究国际学术期刊（超长刊名回归样本）</h3>
                <span>核心收录</span>
              </div>
              <small>英文名称：Journal of Academic Library Subject Services</small>
            </div>
            <a class="outline-btn">查看详情</a>
          </article>
        </div>
      </main>
    `);
    const card = page.locator(".journal-list article");
    const heading = page.locator(".journal-heading");
    const title = heading.locator("h3");
    const badge = heading.locator("span");
    const geometry = await Promise.all([card, heading, title, badge].map((locator) => locator.boundingBox()));
    geometry.forEach((box) => expect(box).not.toBeNull());
    const [cardBox, headingBox, titleBox, badgeBox] = geometry as NonNullable<(typeof geometry)[number]>[];
    const inset = width <= 640 ? 16 : 18;
    expect(Math.abs((cardBox.x + cardBox.width - inset) - (badgeBox.x + badgeBox.width))).toBeLessThanOrEqual(1);
    expect(Math.abs((cardBox.y + inset) - badgeBox.y)).toBeLessThanOrEqual(1);
    expect(badgeBox.x).toBeGreaterThan(titleBox.x);
    expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(badgeBox.x + 1);
    expect(headingBox.x + headingBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1);
    expect(await badge.evaluate((element) => (element as HTMLElement).scrollWidth <= (element as HTMLElement).clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});
