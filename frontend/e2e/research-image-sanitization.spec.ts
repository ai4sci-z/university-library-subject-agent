import { expect, test } from "@playwright/test";
import { loginWithCachedSession } from "./helpers/auth";

const username = process.env.PUBLIC_USER_USERNAME ?? "121212";
const password = process.env.PUBLIC_USER_PASSWORD ?? "121212";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

test("真实科研图片离线清洗、授权预览、撤销失效与项目归档", async ({ page }) => {
  test.setTimeout(90_000);
  const marker = `科研图片离线验收-${Date.now()}`;
  await loginWithCachedSession(page, { username, password, role: "user" });
  await page.goto("/research");
  await page.getByLabel("项目名称").fill(marker);
  await page.getByRole("button", { name: "创建项目" }).click();

  const panel = page.getByRole("region", { name: "科研图片与模型观察" });
  const upload = panel.getByRole("form", { name: "上传科研图片" });
  await upload.getByLabel("PNG、JPEG 或 WebP").setInputFiles({
    name: "offline-sanitization.png",
    mimeType: "image/png",
    buffer: PNG,
  });
  await upload.getByLabel("我确认拥有保存和处理该图片的权利。").check();
  await upload.getByRole("button", { name: "上传并安全清洗" }).click();
  await expect(panel.getByRole("status")).toContainText("原始上传未保存", { timeout: 30_000 });
  await expect(panel.getByRole("img", { name: /经安全清洗的科研图片/ })).toBeVisible();
  await expect(panel).toContainText("尚未产生模型观察");

  await panel.getByRole("button", { name: "撤销图片" }).click();
  await page.getByRole("alertdialog", { name: "撤销科研图片" })
    .getByRole("button", { name: "确认撤销并清除" }).click();
  await expect(panel.getByRole("status")).toContainText("Blob 与模型观察正文已立即");
  await expect(panel.getByRole("img", { name: /经安全清洗的科研图片/ })).toHaveCount(0);

  await page.getByRole("button", { name: "归档项目" }).click();
  await expect(page.getByRole("heading", { name: "论文项目工作台" })).toBeVisible();
  await page.getByLabel("显示已归档项目").check();
  const archived = page.locator("article", { hasText: marker });
  await expect(archived).toContainText("已归档");
  await archived.getByRole("link", { name: "进入项目" }).click();
  await expect(page.getByRole("button", { name: "恢复项目" })).toBeVisible();
});
