import { expect, test, type Page, type Route } from "@playwright/test";

type Role = "user" | "expert" | "admin";

function procedures(route: Route): string[] {
  return decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
}

function tRPC(data: unknown) {
  return { result: { data } };
}

async function installProfileSession(page: Page, role: Role) {
  const names: Record<Role, string> = { user: "测试用户", expert: "测试专家", admin: "测试管理员" };
  const user = { id: role === "user" ? 71 : role === "expert" ? 72 : 73, name: names[role], role };
  await page.addInitScript((sessionUser) => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify(sessionUser));
    sessionStorage.setItem("library-subject-agent-token", "fixture-token");
  }, user);
  await page.route("**/trpc/**", async (route) => {
    const body = procedures(route).map((procedure) => {
      if (procedure === "auth.oauthMe") return tRPC({ user: null });
      if (procedure === "localAuth.currentUser") return tRPC(user);
      if (procedure === "localAuth.profile") return tRPC({
        user,
        profile: { school: "测试大学", major: "图书馆学", identity: "student" }
      });
      if (procedure === "experts.myProfile") return tRPC({
        id: 22,
        name: user.name,
        title: "副教授",
        institution: "测试大学",
        subject: "交叉学科",
        bio: "专家简介",
        email: "expert@example.edu.cn",
        phone: "13800000000",
        office: "图书馆 301",
        researchAreas: ["知识组织"],
        avatarUrl: null
      });
      if (procedure.endsWith("listMine")) return tRPC({ items: [] });
      return tRPC({ items: [] });
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
}

async function expectCenteredText(page: Page, selector: { role: "link" | "button"; name: string }) {
  const control = page.getByRole(selector.role, { name: selector.name, exact: true });
  await expect(control).toBeVisible();
  const geometry = await control.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      display: style.display,
      alignItems: style.alignItems,
      justifyContent: style.justifyContent,
      height: box.height,
      centerDelta: Math.abs((text.top + text.height / 2) - (box.top + box.height / 2))
    };
  });
  expect(geometry.display).toBe("flex");
  expect(geometry.alignItems).toBe("center");
  expect(geometry.justifyContent).toBe("center");
  expect(geometry.height).toBeGreaterThanOrEqual(43.9);
  expect(geometry.centerDelta).toBeLessThanOrEqual(1);
}

for (const role of ["user", "expert", "admin"] as const) {
  test(`${role} 移动端个人中心的论文项目与编辑信息文字垂直居中`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installProfileSession(page, role);
    await page.goto("/profile");

    await expectCenteredText(page, { role: "link", name: "论文项目" });
    await expectCenteredText(page, { role: "button", name: "编辑信息" });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  });
}
