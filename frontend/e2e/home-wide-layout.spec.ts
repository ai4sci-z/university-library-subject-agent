import { expect, test, type Page, type Route } from "@playwright/test";

type Role = "guest" | "user" | "expert" | "admin";

function responseFor(procedure: string, role: Role) {
  const user = role === "guest" ? null : { id: 1, name: role === "admin" ? "管理员" : role === "expert" ? "专家用户" : "普通用户", role };
  if (procedure === "auth.oauthMe") return { user: null };
  if (procedure === "localAuth.currentUser") return user;
  if (procedure === "notifications.listMine") return { items: [], unreadTotal: role === "guest" ? 0 : 8 };
  if (procedure === "experts.myProfile") return { avatarUrl: null };
  if (procedure === "partners.list") return { items: [] };
  if (procedure === "friendLinks.list") return { items: [
    { id: 1, name: "中国高等教育文献保障系统", url: "https://www.calis.edu.cn" },
    { id: 2, name: "国家哲学社会科学文献中心", url: "https://www.ncpssd.org" }
  ] };
  if (procedure === "reviews.featured") {
    return { items: [{ id: 1, userName: "测试用户", rating: 5, content: "真实精选评价", likes: 3, createdAt: "2026-08-27T00:00:00.000Z" }] };
  }
  if (procedure === "frontier.list") return { items: [] };
  return { items: [] };
}

async function installApi(page: Page, role: Role) {
  await page.route("**/trpc/**", async (route: Route) => {
    const procedures = decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(procedures.map((procedure) => ({ result: { data: responseFor(procedure, role) } })))
    });
  });
}

async function openHome(page: Page, role: Role, width: number) {
  await page.setViewportSize({ width, height: width <= 560 ? 844 : 900 });
  await installApi(page, role);
  await page.addInitScript((inputRole: Role) => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    if (inputRole !== "guest") {
      const user = { id: "1", name: inputRole === "admin" ? "管理员" : inputRole === "expert" ? "专家用户" : "普通用户", role: inputRole };
      window.localStorage.setItem("library-subject-agent-user", JSON.stringify(user));
      window.localStorage.setItem("library-subject-agent-token", "visual-layout-token");
      window.localStorage.setItem("library-subject-agent-remember", "1");
    }
  }, role);
  await page.goto("/");
  await expect(page.locator(".topbar")).toBeVisible();
}

test("宽屏搜索框在原放大镜下方小浮层展开，不挤压不同角色的右侧操作区", async ({ page }) => {
  for (const role of ["guest", "user", "expert", "admin"] as const) {
    await openHome(page, role, 1440);
    await page.getByRole("button", { name: "搜索" }).click();
    const [topbarBox, formBox, searchBox, actionBox] = await Promise.all([
      page.locator(".topbar").boundingBox(),
      page.locator(".header-search-form").boundingBox(),
      page.locator(".header-search-trigger").boundingBox(),
      page.locator(".top-actions").boundingBox()
    ]);
    expect(topbarBox).not.toBeNull();
    expect(formBox).not.toBeNull();
    expect(searchBox).not.toBeNull();
    expect(actionBox).not.toBeNull();
    expect(formBox!.y).toBeGreaterThanOrEqual(topbarBox!.y + topbarBox!.height + 6);
    expect(formBox!.width).toBeLessThanOrEqual(293);
    expect(formBox!.x + formBox!.width).toBeLessThanOrEqual(searchBox!.x + searchBox!.width + 8);
    expect(searchBox!.x).toBeGreaterThanOrEqual(formBox!.x);
    await expect(page.locator(".header-search-trigger")).toBeVisible();
    expect(actionBox!.x + actionBox!.width).toBeLessThanOrEqual(1441);
    expect(await page.evaluate(() => document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth)).toBe(1440);
  }
});

test("主导航收起后搜索保持原顶栏展开模式，不改成跳转资源页", async ({ page }) => {
  await openHome(page, "admin", 390);
  await expect(page.locator("#mainNav")).toBeHidden();
  await page.getByRole("button", { name: "搜索" }).click();
  const [topbarBox, formBox, searchBox] = await Promise.all([
    page.locator(".topbar").boundingBox(),
    page.locator(".header-search-form").boundingBox(),
    page.locator(".header-search-trigger").boundingBox()
  ]);
  expect(topbarBox).not.toBeNull();
  expect(formBox).not.toBeNull();
  expect(searchBox).toBeNull();
  expect(formBox!.y).toBeGreaterThanOrEqual(topbarBox!.y);
  expect(formBox!.y + formBox!.height).toBeLessThanOrEqual(topbarBox!.y + topbarBox!.height);
  await expect(page.getByPlaceholder("搜索学科资源…")).toBeFocused();
  await expect(page).toHaveURL("/");
  expect(await page.evaluate(() => document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth)).toBe(390);
});

test("热门功能资源类型索引仅在宽屏五等分铺满一行", async ({ page }) => {
  for (const width of [1970, 1440, 1280, 1181]) {
    await openHome(page, "guest", width);
    const links = page.locator(".home-resource-index a");
    const index = page.locator(".home-resource-index>div");
    await expect(links).toHaveCount(5);
    const boxes = await links.evaluateAll((nodes) => nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), right: Math.round(box.right) };
    }));
    expect(new Set(boxes.map((box) => box.y)).size).toBe(1);
    expect(Math.max(...boxes.map((box) => box.width)) - Math.min(...boxes.map((box) => box.width))).toBeLessThanOrEqual(1);
    const indexBox = await index.boundingBox();
    expect(indexBox).not.toBeNull();
    expect(Math.abs(boxes[0]!.x - Math.round(indexBox!.x))).toBeLessThanOrEqual(1);
    expect(Math.abs(boxes.at(-1)!.right - Math.round(indexBox!.x + indexBox!.width))).toBeLessThanOrEqual(1);
    expect(Math.max(...boxes.map((box) => box.right))).toBeLessThanOrEqual(width);

    const [newsBox, featureBox] = await Promise.all([
      page.locator(".home-news-card").boundingBox(),
      page.locator(".home-feature-panel").boundingBox()
    ]);
    expect(newsBox).not.toBeNull();
    expect(featureBox).not.toBeNull();
    expect(Math.abs(newsBox!.height - featureBox!.height)).toBeLessThanOrEqual(2);
    expect(await page.evaluate(() => document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth)).toBe(width);
  }
});

test("中窄屏资源索引不溢出，新闻箭头图标位于圆心", async ({ page }) => {
  for (const width of [960, 820, 390]) {
    await openHome(page, "guest", width);
    const indexStyle = await page.locator(".home-resource-index>div").evaluate((node) => {
      const style = getComputedStyle(node);
      return { display: style.display, wrap: style.flexWrap };
    });
    expect(indexStyle).toEqual({ display: "flex", wrap: "wrap" });
    const linkStyle = await page.locator(".home-resource-index a").first().evaluate((node) => {
      const style = getComputedStyle(node);
      return { background: style.backgroundColor, radius: style.borderRadius };
    });
    expect(linkStyle.background).toBe("rgb(237, 247, 255)");
    expect(linkStyle.radius).toBe("6px");
    expect(await page.evaluate(() => document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth)).toBe(width);
  }

  await openHome(page, "guest", 1280);
  for (const name of ["上一条新闻", "下一条新闻"]) {
    const arrow = page.getByRole("button", { name });
    const [buttonBox, svgBox] = await Promise.all([arrow.boundingBox(), arrow.locator("svg").boundingBox()]);
    expect(buttonBox).not.toBeNull();
    expect(svgBox).not.toBeNull();
    expect(Math.abs((buttonBox!.x + buttonBox!.width / 2) - (svgBox!.x + svgBox!.width / 2))).toBeLessThanOrEqual(1);
    expect(Math.abs((buttonBox!.y + buttonBox!.height / 2) - (svgBox!.y + svgBox!.height / 2))).toBeLessThanOrEqual(1);
  }
});

test("Hero 注册入口与玻璃层视觉稳定，点击进入用户注册页", async ({ page }) => {
  await openHome(page, "guest", 1440);
  const prompt = page.locator(".hero-register-prompt");
  await expect(prompt).toContainText("还没有帐号？");
  const register = page.getByRole("link", { name: "点击开始注册" });
  await expect(register).toHaveAttribute("href", "/register");
  const glassStyle = await page.locator(".hero-glass").evaluate((node) => {
    const style = getComputedStyle(node);
    return { background: style.backgroundImage, backdropFilter: style.backdropFilter, opacity: style.opacity };
  });
  expect(glassStyle.background).not.toBe("none");
  expect(glassStyle.backdropFilter).toContain("blur");
  expect(glassStyle.opacity).toBe("1");
  await register.click();
  await expect(page).toHaveURL(/\/register$/);
});

test("Footer 宽屏一行六列，包含关于我们与隐私政策且版权不暴露技术实现", async ({ page }) => {
  await openHome(page, "guest", 1440);
  const columns = page.locator(".footer-inner>div");
  await expect(columns).toHaveCount(6);
  const boxes = await columns.evaluateAll((nodes) => nodes.map((node) => {
    const box = node.getBoundingClientRect();
    return { y: Math.round(box.y), width: Math.round(box.width) };
  }));
  expect(new Set(boxes.map((box) => box.y)).size).toBe(1);
  boxes.forEach((box) => expect(box.width).toBeGreaterThan(100));
  await expect(page.locator(".footer")).toContainText("关于我们");
  await expect(page.locator(".footer")).toContainText("隐私政策");
  await expect(page.locator(".footer")).toContainText("lib-service@university.edu.cn");
  await expect(page.locator(".copyright")).not.toContainText(/React|前端/);

  await page.goto("/about");
  await page.getByRole("link", { name: "合作伙伴", exact: true }).click();
  await expect(page).toHaveURL(/\/#partners$/);
  const partners = page.locator("#partners");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect(partners.getByRole("heading", { name: "合作伙伴" })).toBeInViewport();
  await expect.poll(async () => (await partners.boundingBox())?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(450);
  const partnersBox = await partners.boundingBox();
  expect(partnersBox).not.toBeNull();
  expect(partnersBox!.y).toBeGreaterThanOrEqual(65);
});

test("评价区桌面高度收紧，网页窄屏方向按钮位于卡片内部", async ({ page }) => {
  await openHome(page, "guest", 1440);
  const sectionBox = await page.locator(".review-section").boundingBox();
  const cardBox = await page.locator(".review-card").boundingBox();
  expect(sectionBox).not.toBeNull();
  expect(cardBox).not.toBeNull();
  expect(sectionBox!.height).toBeLessThan(470);
  expect(cardBox!.height).toBeLessThan(290);

  await openHome(page, "guest", 390);
  const narrowCard = page.locator(".review-card");
  const previous = page.getByRole("button", { name: "上一条用户评价" });
  const next = page.getByRole("button", { name: "下一条用户评价" });
  const [narrowCardBox, previousBox, nextBox] = await Promise.all([narrowCard.boundingBox(), previous.boundingBox(), next.boundingBox()]);
  [narrowCardBox, previousBox, nextBox].forEach((box) => expect(box).not.toBeNull());
  expect(previousBox!.x).toBeGreaterThanOrEqual(narrowCardBox!.x - 1);
  expect(nextBox!.x + nextBox!.width).toBeLessThanOrEqual(narrowCardBox!.x + narrowCardBox!.width + 1);
  expect(previousBox!.y + previousBox!.height / 2).toBeGreaterThan(narrowCardBox!.y);
  expect(previousBox!.y + previousBox!.height / 2).toBeLessThan(narrowCardBox!.y + narrowCardBox!.height);
  expect(await page.evaluate(() => document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth)).toBe(390);
});
