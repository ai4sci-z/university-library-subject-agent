import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const username = process.env.PUBLIC_USER_USERNAME ?? "121212";
const password = process.env.PUBLIC_USER_PASSWORD ?? "121212";

test("真实 Python 代码 Artifact 创建、不可变修订、重载恢复与静态验证闭环", async ({ page }) => {
  test.setTimeout(120_000);
  const marker = `代码产物验收-${Date.now()}`;
  await loginWithCachedSession(page, { username, password, role: "user" });
  await page.goto("/research");
  await page.getByLabel("项目名称").fill(marker);
  await page.getByRole("button", { name: "创建项目" }).click();
  const panel = page.getByRole("region", { name: "Python 代码文本产物" });
  await expect(panel).toContainText("未执行 · 不可声称可运行");
  await panel.getByLabel("产物标题").fill(`${marker}-Python`);
  await panel.getByRole("button", { name: "静态验证并创建产物" }).click();
  await expect(panel.getByRole("status")).toContainText("首个不可变修订");
  await expect(panel.getByRole("region", { name: "当前静态验证报告" })).toContainText("executionPerformed=false · executableClaimAllowed=false");
  await panel.getByLabel("Python 代码").fill("def summarize():\n    return {'status': 'revised'}\n");
  await panel.getByLabel("修订说明").fill("真实验收第二版");
  await panel.getByRole("button", { name: "静态验证并保存新修订" }).click();
  await expect(panel.getByRole("status")).toContainText("不可变修订 v2");
  await page.reload();
  const restored = page.getByRole("region", { name: "Python 代码文本产物" });
  await expect(restored).toContainText("v2 · artifact v2");
  await expect(restored.getByRole("region", { name: "当前静态验证报告" })).toContainText("未发现需要提示的静态风险");
  await page.getByRole("button", { name: "归档项目" }).click();
  await expect(page.getByRole("heading", { name: "论文项目工作台" })).toBeVisible();
  await page.getByLabel("显示已归档项目").check();
  const archived = page.locator("article", { hasText: marker });
  await expect(archived).toContainText("已归档");
  await archived.getByRole("link", { name: "进入项目" }).click();
  await expect(page.getByRole("button", { name: "恢复项目" })).toBeVisible();
});
