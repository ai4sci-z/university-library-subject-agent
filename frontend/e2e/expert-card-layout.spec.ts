import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test";

function tRPC(data: unknown) { return { result: { data } }; }

async function installExperts(page: Page, count: number) {
  const rows = Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    name: `专家${index + 1}`,
    title: "教授 · 博士生导师",
    institution: "测试大学图书馆",
    subject: "理学",
    bio: null,
    researchAreas: ["量子信息", "复杂系统"],
    avatarUrl: null,
    influenceScore: 77,
    publicationsCount: 3,
    projectsCount: 2,
    consultationCount: 0,
    residencyStatus: index % 3 === 0 ? "bound" : index % 3 === 1 ? "claimed_pending_review" : "public_unclaimed",
    consultationAvailable: index % 3 === 0
  }));
  await page.route("**/trpc/**", async (route: Route) => {
    const names = decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
    const body = names.map((name) => tRPC(name === "experts.list" ? { items: rows, page: 1, pageSize: 12, total: rows.length }
      : name === "auth.oauthMe" ? { user: null } : null));
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  await page.screenshot({ path: testInfo.outputPath(name), fullPage: true });
}

test("桌面专家卡片自适应排布且单项不拉伸，信息层级和状态清晰", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installExperts(page, 8);
  await page.goto("/experts?subject=理学");
  const cards = page.locator(".expert-card");
  await expect(cards).toHaveCount(8);
  const positions = await cards.evaluateAll((nodes) => nodes.map((node) => {
    const box = node.getBoundingClientRect();
    return { x: Math.round(box.x), y: Math.round(box.y) };
  }));
  expect(new Set(positions.map(({ x }) => x)).size).toBeGreaterThan(1);
  expect(new Set(positions.map(({ y }) => y)).size).toBeLessThan(positions.length);

  const card = cards.first();
  const hierarchy = await card.evaluate((node) => {
    const cardStyle = getComputedStyle(node);
    const titleStyle = getComputedStyle(node.querySelector(".expert-identity h3")!);
    const subtitleStyle = getComputedStyle(node.querySelector(".expert-identity p")!);
    const statusStyle = getComputedStyle(node.querySelector(".expert-residency")!);
    const researchStyle = getComputedStyle(node.querySelector(".research")!);
    return {
      cardDisplay: cardStyle.display,
      cardDirection: cardStyle.flexDirection,
      titleSize: Number.parseFloat(titleStyle.fontSize),
      subtitleSize: Number.parseFloat(subtitleStyle.fontSize),
      statusRadius: Number.parseFloat(statusStyle.borderRadius),
      statusPadding: Number.parseFloat(statusStyle.paddingInlineStart),
      researchDisplay: researchStyle.display,
      researchBackground: researchStyle.backgroundImage
    };
  });
  expect(hierarchy.cardDisplay).toBe("flex");
  expect(hierarchy.cardDirection).toBe("column");
  expect(hierarchy.titleSize).toBeGreaterThan(hierarchy.subtitleSize);
  expect(hierarchy.statusRadius).toBeGreaterThan(0);
  expect(hierarchy.statusPadding).toBeGreaterThan(0);
  expect(["flex", "grid"]).toContain(hierarchy.researchDisplay);
  expect(hierarchy.researchBackground).not.toBe("none");

  const restingShadow = await card.evaluate((node) => getComputedStyle(node).boxShadow);
  await card.hover();
  await expect.poll(() => card.evaluate((node) => getComputedStyle(node).boxShadow)).not.toBe(restingShadow);
  await expect(card.locator(".expert-residency-bound")).toContainText("可在平台联系");
  await expect(card.locator(".research")).toContainText("量子信息、复杂系统");
  await expect(card.getByRole("link", { name: "查看专家详情" })).toBeVisible();
  await capture(page, testInfo, "experts-desktop-cards.png");

  await installExperts(page, 1);
  await page.reload();
  await expect(cards).toHaveCount(1);
  const grid = page.locator(".expert-grid");
  const [cardBox, gridBox] = await Promise.all([cards.boundingBox(), grid.boundingBox()]);
  expect(cardBox).not.toBeNull();
  expect(gridBox).not.toBeNull();
  expect(cardBox!.width / gridBox!.width).toBeLessThan(0.5);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("390 窄屏专家卡片自然单列且头像、标签和操作均不溢出", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installExperts(page, 3);
  await page.goto("/experts?subject=理学");
  const cards = page.locator(".expert-card");
  await expect(cards).toHaveCount(3);
  const boxes = await cards.evaluateAll((nodes) => nodes.map((node) => {
    const box = node.getBoundingClientRect();
    return { x: Math.round(box.x), y: Math.round(box.y), width: box.width };
  }));
  expect(new Set(boxes.map(({ x }) => x)).size).toBe(1);
  expect(boxes.every((box, index) => index === 0 || box.y > boxes[index - 1].y)).toBe(true);

  const [cardBox, gridBox, avatarBox] = await Promise.all([
    cards.first().boundingBox(),
    page.locator(".expert-grid").boundingBox(),
    cards.first().getByTestId("expert-avatar").boundingBox()
  ]);
  expect(cardBox).not.toBeNull();
  expect(gridBox).not.toBeNull();
  expect(avatarBox).not.toBeNull();
  expect(cardBox!.width / gridBox!.width).toBeGreaterThan(0.9);
  expect(Math.abs(avatarBox!.width - avatarBox!.height)).toBeLessThan(1);
  await expect(cards.first().locator(".expert-residency-bound")).toBeVisible();
  await expect(cards.nth(1).locator(".expert-residency-claimed_pending_review")).toBeVisible();
  await expect(cards.nth(2).locator(".expert-residency-public_unclaimed")).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await capture(page, testInfo, "experts-mobile-cards.png");
});
