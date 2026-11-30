import { expect, test, type Page, type Route } from "@playwright/test";

function procedures(route: Route): string[] {
  return decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
}

function tRPC(data: unknown) {
  return { result: { data } };
}

async function installExpertSession(page: Page) {
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "77", name: "测试专家", role: "expert" }));
    sessionStorage.setItem("library-subject-agent-token", "fixture-token");
  });
  await page.route("**/trpc/**", async (route) => {
    const body = procedures(route).map((procedure) => {
      if (procedure === "auth.oauthMe") return tRPC({ user: null });
      if (procedure === "localAuth.currentUser") return tRPC({ id: 77, name: "测试专家", role: "expert" });
      if (procedure === "localAuth.profile") return tRPC({
        user: { id: 77, name: "测试专家", role: "expert" },
        profile: { school: "错误的普通用户学校", major: "错误的普通用户专业", year: "博二", identity: "student" }
      });
      if (procedure === "experts.myProfile") return tRPC({
        id: 21,
        name: "测试专家",
        title: "副教授",
        institution: "测试大学",
        subject: "交叉学科",
        bio: "专家简介",
        email: "expert@example.edu.cn",
        phone: "13800000000",
        office: "图书馆 301",
        researchAreas: ["知识组织"],
        avatarUrl: "https://avatar.test/expert.png"
      });
      if (procedure.endsWith("listMine")) return tRPC({ items: [] });
      return tRPC({ items: [] });
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.route("https://avatar.test/expert.png", async (route) => route.fulfill({
    status: 200,
    contentType: "image/png",
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")
  }));
}

async function expectExpertEditor(page: Page) {
  const dialog = page.getByRole("dialog", { name: "编辑专家资料" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("职称")).toHaveValue("副教授");
  await expect(dialog.getByLabel("邮箱")).toHaveValue("expert@example.edu.cn");
  await expect(dialog.getByLabel("上传头像")).toBeVisible();
  await expect(dialog.getByLabel("年级")).toHaveCount(0);
  await expect(dialog.getByLabel("身份")).toHaveCount(0);
}

test("专家个人中心按角色复用专家资料编辑器，不渲染学生身份或年级", async ({ page }) => {
  await installExpertSession(page);
  await page.goto("/profile");

  await expect(page.getByText("副教授 · 测试大学", { exact: true })).toBeVisible();
  await expect(page.getByText("邮箱").first()).toBeVisible();
  await expect(page.getByText("expert@example.edu.cn", { exact: true })).toBeVisible();
  await expect(page.getByText("博二", { exact: true })).toHaveCount(0);
  await expect(page.getByText("学生", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("expert-profile-editor")).toHaveCount(0);

  await page.getByRole("button", { name: "编辑信息" }).click();
  await expectExpertEditor(page);
});

test("专家工作台与个人中心使用同一个编辑器和头像规则", async ({ page }) => {
  await installExpertSession(page);
  await page.goto("/expert/profile");

  await expect(page.getByTestId("expert-avatar")).toHaveAttribute("data-avatar-state", "image");
  await expect(page.getByTestId("expert-profile-editor")).toHaveCount(0);
  await page.getByRole("button", { name: "编辑专家资料" }).click();
  await expectExpertEditor(page);
});
