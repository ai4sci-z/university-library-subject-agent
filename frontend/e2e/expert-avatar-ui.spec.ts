import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

const validAvatarUrl = "https://expert-avatar.test/valid.svg";
const brokenAvatarUrl = "https://expert-avatar.test/broken.svg";

const experts = [{
  id: 101,
  name: "照片专家",
  title: "教授 · 博士生导师",
  institution: "用于验证窄屏头像不被旁侧超长专家信息压缩的测试大学图书馆",
  subject: "交叉学科",
  bio: "照片分支测试专家。",
  researchAreas: ["知识组织", "数字人文"],
  avatarUrl: validAvatarUrl,
  influenceScore: 88,
  publicationsCount: 12,
  projectsCount: 3,
  consultationCount: 1,
  residencyStatus: "public_unclaimed",
  consultationAvailable: false
}, {
  id: 102,
  name: "无图专家",
  title: "研究员",
  institution: "测试大学",
  subject: "交叉学科",
  bio: "无照片分支测试专家。",
  researchAreas: ["学术评价"],
  avatarUrl: null,
  influenceScore: 72,
  publicationsCount: null,
  projectsCount: null,
  consultationCount: 0,
  residencyStatus: "public_unclaimed",
  consultationAvailable: false
}, {
  id: 103,
  name: "故障专家",
  title: "副教授",
  institution: "测试学院",
  subject: "交叉学科",
  bio: "图片加载失败分支测试专家。",
  researchAreas: ["开放科学"],
  avatarUrl: brokenAvatarUrl,
  influenceScore: 65,
  publicationsCount: 4,
  projectsCount: 1,
  consultationCount: 0,
  residencyStatus: "public_unclaimed",
  consultationAvailable: false
}] as const;

function procedures(route: Route): string[] {
  return decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
}

async function installExpertFixtures(page: Page, detailId: () => number = () => 101) {
  await page.route("https://expert-avatar.test/**", async (route) => {
    if (route.request().url() === validAvatarUrl) {
      await route.fulfill({
        status: 200,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#1677bd"/><circle cx="60" cy="35" r="18" fill="#fff"/></svg>'
      });
      return;
    }
    await route.fulfill({ status: 404, contentType: "text/plain", body: "missing" });
  });
  await page.route("**/trpc/**", async (route) => {
    const results = procedures(route).map((procedure) => {
      let data: unknown = null;
      if (procedure === "auth.oauthMe") data = { user: null };
      else if (procedure === "localAuth.currentUser") data = null;
      else if (procedure === "experts.list") data = { items: experts, page: 1, pageSize: 12, total: experts.length };
      else if (procedure === "experts.byId") {
        data = experts.find((item) => item.id === detailId()) ?? null;
      }
      return { result: { data } };
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(results) });
  });
}

async function expectFixedCircle(avatar: Locator) {
  await expect(avatar).toBeVisible();
  const box = await avatar.boundingBox();
  expect(box).not.toBeNull();
  expect(Math.abs(box!.width - box!.height)).toBeLessThanOrEqual(0.5);
  const style = await avatar.evaluate((node) => {
    const computed = getComputedStyle(node);
    return {
      aspectRatio: computed.aspectRatio,
      borderRadius: computed.borderRadius,
      flexGrow: computed.flexGrow,
      flexShrink: computed.flexShrink
    };
  });
  expect(style.aspectRatio).toBe("1 / 1");
  expect(style.borderRadius).toBe("50%");
  expect(style.flexGrow).toBe("0");
  expect(style.flexShrink).toBe("0");
}

test("专家列表优先显示照片，无照片或加载失败回退姓名首字且窄屏保持正圆", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installExpertFixtures(page);
  await page.goto("/experts?subject=交叉学科");

  const photoCard = page.locator(".expert-card", { hasText: "照片专家" });
  const photoAvatar = photoCard.getByTestId("expert-avatar");
  await expect(photoAvatar).toHaveAttribute("data-avatar-state", "image");
  const photo = photoAvatar.getByRole("img", { name: "照片专家的头像" });
  await expect(photo).toBeVisible();
  await expect.poll(() => photo.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
  await expect(photo).toHaveCSS("object-fit", "cover");
  await expectFixedCircle(photoAvatar);

  const missingAvatar = page.locator(".expert-card", { hasText: "无图专家" }).getByTestId("expert-avatar");
  await expect(missingAvatar).toHaveAttribute("data-avatar-state", "fallback");
  await expect(missingAvatar).toHaveText("无");
  await expectFixedCircle(missingAvatar);

  const brokenAvatar = page.locator(".expert-card", { hasText: "故障专家" }).getByTestId("expert-avatar");
  await expect(brokenAvatar).toHaveAttribute("data-avatar-state", "fallback");
  await expect(brokenAvatar).toHaveText("故");
  await expect(brokenAvatar.getByRole("img")).toHaveCount(0);
  await expectFixedCircle(brokenAvatar);

  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("专家详情复用同一头像规则并保留接口 avatarUrl", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  let detailId = 101;
  await installExpertFixtures(page, () => detailId);

  await page.goto("/experts/db-expert-101");
  const photoAvatar = page.getByTestId("expert-avatar");
  await expect(photoAvatar.getByRole("img", { name: "照片专家的头像" })).toBeVisible();
  await expect(photoAvatar).toHaveAttribute("data-avatar-state", "image");
  await expectFixedCircle(photoAvatar);

  detailId = 103;
  await page.goto("/experts/db-expert-103");
  const brokenAvatar = page.getByTestId("expert-avatar");
  await expect(brokenAvatar).toHaveAttribute("data-avatar-state", "fallback");
  await expect(brokenAvatar).toHaveText("故");
  await expectFixedCircle(brokenAvatar);
});
