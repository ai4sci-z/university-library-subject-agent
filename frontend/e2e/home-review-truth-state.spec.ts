import { expect, test, type Route } from "@playwright/test";

function dataFor(procedure: string, reviewResult: unknown) {
  if (procedure === "reviews.featured") return reviewResult;
  if (procedure === "auth.oauthMe") return { user: null };
  if (procedure === "localAuth.currentUser") return null;
  if (procedure === "notifications.listMine") return [];
  return { items: [] };
}

async function fulfillBatch(route: Route, reviewResult: unknown) {
  const procedures = decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
  await route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(procedures.map((procedure) => ({
      result: { data: dataFor(procedure, reviewResult) }
    })))
  });
}

test("首页评价只展示接口返回的已精选真实记录，不在空数据时伪造静态好评", async ({ page }) => {
  await page.route("**/trpc/**", (route) => fulfillBatch(route, { items: [] }));
  await page.goto("/");

  await expect(page.getByText("暂无已精选评价")).toBeVisible();
  await expect(page.locator(".review-card")).toHaveCount(0);
  await expect(page.getByText("林同学")).toHaveCount(0);
  await expect(page.getByText("陈老师")).toHaveCount(0);
  await expect(page.getByText("周同学")).toHaveCount(0);
});

test("首页评价接口故障时展示安全故障态，不把故障伪装成评价或空数据", async ({ page }) => {
  await page.route(/\/trpc\/.*reviews\.featured/, async (route) => {
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { message: "test-only unavailable" } }) });
  });
  await page.goto("/");

  await expect(page.getByRole("alert")).toContainText("用户评价暂时无法读取");
  await expect(page.getByText("暂无已精选评价")).toHaveCount(0);
  await expect(page.locator(".review-card")).toHaveCount(0);
});

test("首页评价正常接口记录渲染为可点赞卡片", async ({ page }) => {
  await page.route("**/trpc/**", (route) => fulfillBatch(route, {
    items: [{ id: 915001, userName: "真实用户", rating: 5, content: "真实已精选评价", likes: 7, createdAt: "2026-08-13T00:00:00.000Z" }]
  }));
  await page.goto("/");

  await expect(page.locator(".review-card")).toContainText("真实已精选评价");
  await expect(page.locator(".review-card")).toContainText("真实用户");
  await expect(page.getByRole("button", { name: "为这条评价点赞" })).toContainText("7");
});

test("评价箭头在 900px 临界值两侧只有卡片外部和内部两种几何状态", async ({ page }) => {
  await page.route("**/trpc/**", (route) => fulfillBatch(route, {
    items: [
      { id: 915021, userName: "几何测试用户一", rating: 5, content: "用于连续视口评价箭头几何回归的第一条记录", likes: 9, createdAt: "2026-08-14T00:00:00.000Z" },
      { id: 915022, userName: "几何测试用户二", rating: 4, content: "用于连续视口评价箭头几何回归的第二条记录", likes: 6, createdAt: "2026-08-13T00:00:00.000Z" }
    ]
  }));
  await page.setViewportSize({ width: 902, height: 900 });
  await page.goto("/");

  const card = page.locator(".review-card");
  const previous = page.getByRole("button", { name: "上一条用户评价" });
  const next = page.getByRole("button", { name: "下一条用户评价" });
  const viewports = [902, 901, 900, 899, 820, 760, 561, 560, 390];
  const externalMinimumGap = 8;
  const internalMinimumInset = 12;

  for (const width of viewports) {
    await page.setViewportSize({ width, height: 900 });
    await expect(card, `${width}px 卡片应可见`).toBeVisible();
    await expect(previous, `${width}px 非触屏窄浏览器仍显示上一条按钮`).toBeVisible();
    await expect(next, `${width}px 非触屏窄浏览器仍显示下一条按钮`).toBeVisible();

    const [cardBox, previousBox, nextBox, positions] = await Promise.all([
      card.boundingBox(),
      previous.boundingBox(),
      next.boundingBox(),
      page.locator(".review-carousel>.review-arrow").evaluateAll((buttons) =>
        buttons.map((button) => getComputedStyle(button).position)
      )
    ]);
    expect(cardBox, `${width}px 卡片几何`).not.toBeNull();
    expect(previousBox, `${width}px 上一条按钮几何`).not.toBeNull();
    expect(nextBox, `${width}px 下一条按钮几何`).not.toBeNull();

    const cardLeft = cardBox!.x;
    const cardRight = cardBox!.x + cardBox!.width;
    const cardTop = cardBox!.y;
    const cardBottom = cardBox!.y + cardBox!.height;
    const previousRight = previousBox!.x + previousBox!.width;
    const nextRight = nextBox!.x + nextBox!.width;
    const previousCenterY = previousBox!.y + previousBox!.height / 2;
    const nextCenterY = nextBox!.y + nextBox!.height / 2;
    const cardCenterY = cardBox!.y + cardBox!.height / 2;

    // 无论处于哪一态，任何按钮都不得跨过左右卡片边框。
    expect(previousBox!.x < cardLeft && previousRight > cardLeft, `${width}px 上一条按钮不得压左边框`).toBe(false);
    expect(previousBox!.x < cardRight && previousRight > cardRight, `${width}px 上一条按钮不得压右边框`).toBe(false);
    expect(nextBox!.x < cardLeft && nextRight > cardLeft, `${width}px 下一条按钮不得压左边框`).toBe(false);
    expect(nextBox!.x < cardRight && nextRight > cardRight, `${width}px 下一条按钮不得压右边框`).toBe(false);
    expect(Math.abs(previousCenterY - cardCenterY), `${width}px 上一条按钮垂直居中`).toBeLessThanOrEqual(1);
    expect(Math.abs(nextCenterY - cardCenterY), `${width}px 下一条按钮垂直居中`).toBeLessThanOrEqual(1);

    if (width > 900) {
      expect(positions, `${width}px 应为网格外部态`).toEqual(["static", "static"]);
      expect(previousRight, `${width}px 上一条按钮与卡片留外部间隔`).toBeLessThanOrEqual(cardLeft - externalMinimumGap);
      expect(nextBox!.x, `${width}px 下一条按钮与卡片留外部间隔`).toBeGreaterThanOrEqual(cardRight + externalMinimumGap);
    } else {
      expect(positions, `${width}px 应为绝对定位内部态`).toEqual(["absolute", "absolute"]);
      expect(previousBox!.x, `${width}px 上一条按钮保留左内边距`).toBeGreaterThanOrEqual(cardLeft + internalMinimumInset);
      expect(previousRight, `${width}px 上一条按钮完整位于卡片内`).toBeLessThanOrEqual(cardRight - internalMinimumInset);
      expect(nextBox!.x, `${width}px 下一条按钮完整位于卡片内`).toBeGreaterThanOrEqual(cardLeft + internalMinimumInset);
      expect(nextRight, `${width}px 下一条按钮保留右内边距`).toBeLessThanOrEqual(cardRight - internalMinimumInset);
      expect(previousBox!.y, `${width}px 上一条按钮完整位于卡片高度内`).toBeGreaterThanOrEqual(cardTop + internalMinimumInset);
      expect(nextBox!.y + nextBox!.height, `${width}px 下一条按钮完整位于卡片高度内`).toBeLessThanOrEqual(cardBottom - internalMinimumInset);
    }

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${width}px 不得横向溢出`).toBe(true);
  }
});

test.describe("移动端评价交互", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("560px 与 390px 触屏移动端隐藏方向按钮，390px 支持左右滑动切换", async ({ page }) => {
    await page.setViewportSize({ width: 560, height: 844 });
    await page.route("**/trpc/**", (route) => fulfillBatch(route, {
      items: [
        { id: 915011, userName: "第一位用户", rating: 5, content: "第一条移动端评价", likes: 7, createdAt: "2026-08-14T00:00:00.000Z" },
        { id: 915012, userName: "第二位用户", rating: 4, content: "第二条移动端评价", likes: 5, createdAt: "2026-08-13T00:00:00.000Z" }
      ]
    }));
    await page.goto("/");

    const card = page.locator(".review-card");
    const previous = page.getByRole("button", { name: "上一条用户评价" });
    const next = page.getByRole("button", { name: "下一条用户评价" });
    await expect(previous, "560px 触屏临界值隐藏上一条按钮").toBeHidden();
    await expect(next, "560px 触屏临界值隐藏下一条按钮").toBeHidden();

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(card).toContainText("第一条移动端评价");
    await expect(previous).toBeHidden();
    await expect(next).toBeHidden();
    const cardBox = await card.boundingBox();
    expect(cardBox).not.toBeNull();
    await card.dispatchEvent("pointerdown", {
      bubbles: true,
      pointerType: "touch",
      clientX: cardBox!.x + cardBox!.width - 40
    });
    await card.dispatchEvent("pointerup", {
      bubbles: true,
      pointerType: "touch",
      clientX: cardBox!.x + 40
    });
    await expect(card).toContainText("第二条移动端评价");
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  });
});
