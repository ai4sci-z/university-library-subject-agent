import { expect, test } from "@playwright/test";

function tRPC(data: unknown) {
  return JSON.stringify([{ result: { data } }]);
}

async function installRole(page: import("@playwright/test").Page, role: "admin" | "expert", options?: {
  expertProfile?: () => unknown;
}) {
  await page.addInitScript(({ nextRole }) => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "990001", name: "状态测试", role: nextRole }));
    sessionStorage.setItem("library-subject-agent-token", "fixture-token");
  }, { nextRole: role });
  await page.route("**/trpc/**", async (route) => {
    const procedures = decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
    if (procedures.includes("experts.myProfile") && options?.expertProfile) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(procedures.map((procedure) => ({ result: { data: procedure === "experts.myProfile"
          ? options.expertProfile!()
          : procedure === "auth.oauthMe"
            ? { user: null }
            : procedure === "localAuth.currentUser"
              ? { id: 990001, name: "状态测试", role }
              : { items: [] } } })))
      });
    }
    if (procedures.every((procedure) => procedure === "auth.oauthMe" || procedure === "localAuth.currentUser")) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(procedures.map((procedure) => ({ result: { data: procedure === "auth.oauthMe"
          ? { user: null }
          : { id: 990001, name: "状态测试", role } } })))
      });
    }
    return route.continue();
  });
}

test("LLM 配置表单不在后台轮询覆盖管理员尚未保存的输入", async ({ page }) => {
  await installRole(page, "admin");
  let configVersion = 0;
  await page.route("**/trpc/settings.getLLM**", async (route) => {
    configVersion += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: tRPC({
        config: {
          provider: "OpenAI 兼容接口",
          modelName: configVersion === 1 ? "server-v1" : "server-v2",
          endpoint: "https://api.test.invalid/v1",
          recallLimit: 8,
          citationStrategy: "required",
          safetyEnabled: true,
          temperature: 0.3,
          maxTokens: 4096
        },
        updatedAt: "2026-08-12T00:00:00.000Z",
        maxTokensCeiling: 4096
      })
    });
  });
  await page.goto("/admin/llm");
  const model = page.getByLabel("模型名称");
  await expect(model).toHaveValue("server-v1");
  await model.fill("管理员未保存的模型");
  await page.waitForTimeout(1_200);
  expect(configVersion, "配置表单不应像监控页一样后台轮询").toBe(1);
  await expect(model).toHaveValue("管理员未保存的模型");
  await expect(page.getByRole("button", { name: "保存配置" })).toBeEnabled();
});

test("专家资料表单不在后台轮询覆盖专家尚未保存的输入", async ({ page }) => {
  let profileVersion = 0;
  await installRole(page, "expert", { expertProfile: () => {
    profileVersion += 1;
    return {
      id: 9001,
      name: "状态测试",
      title: profileVersion === 1 ? "教授" : "研究员",
      institution: "测试大学",
      bio: "简介",
      email: "expert@example.edu.cn",
      phone: null,
      office: null,
      researchAreas: ["数据治理"],
      avatarUrl: null
    };
  } });
  await page.goto("/expert/profile");
  await page.getByRole("button", { name: "编辑专家资料" }).click();
  const title = page.getByLabel("职称");
  await expect(title).toHaveValue("教授");
  await title.fill("专家未保存的职称");
  await page.reload();
  // 刷新属于明确放弃当前页面内存；新页面应读取服务端新值，而非伪称草稿被保存。
  await page.getByRole("button", { name: "编辑专家资料" }).click();
  await expect(title).toHaveValue("研究员");
  await title.fill("第二次未保存输入");
  await page.waitForTimeout(1_200);
  expect(profileVersion, "专家资料表单不应后台轮询").toBe(2);
  await expect(title).toHaveValue("第二次未保存输入");
  await expect(page.getByRole("button", { name: "保存专家资料" })).toBeEnabled();
});
