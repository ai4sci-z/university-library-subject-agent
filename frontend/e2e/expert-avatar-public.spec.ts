import { expect, test, type Locator } from "@playwright/test";

const BASE = (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
test.skip(!BASE, "未设置 PUBLIC_BASE_URL，留待部署后执行零 mock 公网专家头像回归");

async function expectPublicAvatar(avatar: Locator, expectedInitial: string) {
  await expect(avatar).toBeVisible();
  const box = await avatar.boundingBox();
  expect(box).not.toBeNull();
  expect(Math.abs(box!.width - box!.height)).toBeLessThanOrEqual(0.5);
  const state = await avatar.getAttribute("data-avatar-state");
  expect(["image", "fallback"]).toContain(state);
  const style = await avatar.evaluate((node) => {
    const computed = getComputedStyle(node);
    return { aspectRatio: computed.aspectRatio, flexGrow: computed.flexGrow, flexShrink: computed.flexShrink };
  });
  expect(style).toEqual({ aspectRatio: "1 / 1", flexGrow: "0", flexShrink: "0" });
  if (state === "image") {
    const image = avatar.locator("img");
    await expect(image).toHaveCount(1);
    await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
    await expect(image).toHaveCSS("object-fit", "cover");
  } else {
    await expect(avatar).toHaveText(expectedInitial);
    await expect(avatar.locator("img")).toHaveCount(0);
  }
}

test("零 mock 公网专家列表和详情头像保持正圆并提供可靠回退", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/experts`);
  const cards = page.locator(".expert-card");
  await expect(cards.first()).toBeVisible();
  const count = await cards.count();
  expect(count).toBeGreaterThan(0);
  for (let index = 0; index < count; index += 1) {
    const card = cards.nth(index);
    const name = (await card.locator("h3").innerText()).trim();
    await expectPublicAvatar(card.getByTestId("expert-avatar"), Array.from(name)[0] ?? "专");
  }
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await cards.first().getByRole("link", { name: "查看专家详情" }).click();
  const detailName = (await page.locator(".expert-card h3").innerText()).trim();
  await expectPublicAvatar(page.getByTestId("expert-avatar"), Array.from(detailName)[0] ?? "专");
});
