import { expect, test } from "@playwright/test";

test("桌面期刊列表恢复甲方双列横向卡片", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/journals?subject=哲学", { waitUntil: "domcontentloaded" });
  const cards = page.locator(".journal-list > article");
  await expect(cards.first()).toBeVisible();
  expect(await cards.count()).toBeGreaterThanOrEqual(4);

  const boxes = await Promise.all([0, 1, 2, 3].map((index) => cards.nth(index).boundingBox()));
  boxes.forEach((box) => expect(box).not.toBeNull());
  expect(Math.abs(boxes[0]!.y - boxes[1]!.y)).toBeLessThanOrEqual(2);
  expect(boxes[2]!.y).toBeGreaterThan(boxes[0]!.y + boxes[0]!.height - 2);
  expect(boxes[0]!.width).toBeGreaterThan(500);
  expect(boxes[0]!.height).toBeLessThan(260);

  const firstCard = cards.nth(0);
  const logo = await firstCard.locator(".journal-logo").boundingBox();
  const detail = await firstCard.locator(".outline-btn").boundingBox();
  const chips = firstCard.locator(".journal-tags .chip");
  expect(logo?.width).toBeCloseTo(58, 0);
  expect(detail?.height).toBeLessThan(44);
  expect(await chips.count()).toBe(3);
  for (let index = 0; index < 3; index += 1) {
    const chip = await chips.nth(index).boundingBox();
    expect(chip?.height).toBeLessThan(40);
  }
});

test("手机期刊列表单列且没有横向溢出", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/journals?subject=哲学", { waitUntil: "domcontentloaded" });
  const cards = page.locator(".journal-list > article");
  await expect(cards.first()).toBeVisible();
  const geometry = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    scrollWidth: document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth,
    columns: getComputedStyle(document.querySelector(".journal-list")!).gridTemplateColumns
  }));
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.viewport + 1);
  expect(geometry.columns.trim().split(/\s+/)).toHaveLength(1);
});
