import { expect, test, type Route } from "@playwright/test";

const event = {
  id: 88101,
  title: "2026 智慧农业与种质资源学术论坛",
  eventType: "forum",
  subject: "农学",
  location: "武汉 · 高校报告厅",
  startsAt: "2026-10-13T01:00:00.000Z",
  endsAt: null,
  capacity: 200,
  registrationCount: 0,
  isUpcoming: true,
  status: "published",
  description: "围绕智慧农业与种质资源设置主题报告、圆桌交流和研究方法分享。"
};

function procedures(route: Route): string[] {
  return decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
}

async function installFixtures(route: Route) {
  const results = procedures(route).map((procedure) => {
    if (procedure === "events.list") return { items: [event], page: 1, pageSize: 10, total: 1 };
    if (procedure === "auth.oauthMe") return { user: null };
    if (procedure === "localAuth.currentUser") return null;
    return null;
  });
  await route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(results.map((data) => ({ result: { data } })))
  });
}

test("390px 学术活动卡按封面、内容和详情操作纵向排列", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/trpc/**", installFixtures);
  await page.goto("/events");

  const card = page.locator(".event-list article", { hasText: event.title });
  const image = card.locator(".event-image");
  const main = card.locator(".event-main");
  const detail = card.getByRole("link", { name: "查看详情" });
  const [cardBox, imageBox, mainBox, detailBox] = await Promise.all([
    card.boundingBox(), image.boundingBox(), main.boundingBox(), detail.boundingBox()
  ]);
  [cardBox, imageBox, mainBox, detailBox].forEach((box) => expect(box).not.toBeNull());
  expect(imageBox!.y + imageBox!.height).toBeLessThanOrEqual(mainBox!.y + 1);
  expect(mainBox!.y + mainBox!.height).toBeLessThanOrEqual(detailBox!.y + 1);
  expect(Math.abs(imageBox!.x - mainBox!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(mainBox!.x - detailBox!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(mainBox!.width - detailBox!.width)).toBeLessThanOrEqual(1);
  expect(detailBox!.height).toBeGreaterThanOrEqual(44);

  const metadata = card.locator(".event-meta span");
  await expect(metadata).toHaveCount(3);
  for (let index = 0; index < 3; index += 1) {
    const box = await metadata.nth(index).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeLessThanOrEqual(24);
    expect(box!.x + box!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width - 15);
  }
  await expect(card.getByText(event.description, { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});
