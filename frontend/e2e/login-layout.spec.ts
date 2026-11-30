import { expect, test } from "@playwright/test";

for (const viewport of [
  { name: "桌面", width: 1280, height: 800 },
  { name: "手机", width: 390, height: 844 }
]) {
  test(`${viewport.name}登录页复选框等大且辅助行紧凑`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto("/login?role=user", { waitUntil: "domcontentloaded" });

    const rows = page.locator(".auth-card .auth-options");
    const remember = rows.nth(0).locator('input[type="checkbox"]');
    const agreement = rows.nth(1).locator('input[type="checkbox"]');
    await expect(rows).toHaveCount(2);
    await expect(remember).toBeVisible();
    await expect(agreement).toBeVisible();

    const [rememberBox, agreementBox, firstRow, secondRow] = await Promise.all([
      remember.boundingBox(),
      agreement.boundingBox(),
      rows.nth(0).boundingBox(),
      rows.nth(1).boundingBox()
    ]);
    expect(rememberBox).not.toBeNull();
    expect(agreementBox).not.toBeNull();
    expect(firstRow).not.toBeNull();
    expect(secondRow).not.toBeNull();
    expect(agreementBox!.width).toBeCloseTo(rememberBox!.width, 0);
    expect(agreementBox!.height).toBeCloseTo(rememberBox!.height, 0);
    expect(agreementBox!.width).toBeLessThanOrEqual(14.5);
    expect(agreementBox!.height).toBeLessThanOrEqual(14.5);

    const rowGap = secondRow!.y - (firstRow!.y + firstRow!.height);
    expect(rowGap).toBeGreaterThanOrEqual(0);
    expect(rowGap).toBeLessThanOrEqual(3);
  });
}
