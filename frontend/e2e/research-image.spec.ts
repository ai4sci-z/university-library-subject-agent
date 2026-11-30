import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { loginWithCachedSession } from "./helpers/auth";

const username = process.env.PUBLIC_USER_USERNAME ?? "121212";
const password = process.env.PUBLIC_USER_PASSWORD ?? "121212";
// Created in-house for this repository: high-contrast, static 1200×520 monochrome PNG containing
// “科研图片 OCR 验收 / RESEARCH OCR CANARY / 安全样本 SAFE-2026-08-10”. No third-party asset.
// SHA-256 locks the exact bytes so an accidental blank/opaque replacement cannot make the live OCR canary meaningless.
const OCR_CANARY_PNG_SHA256 = "6dc8317c3da915f36a6a6edae4f240f7e6a1f86b3beb2382722615b6d2d0b887";
const PNG = Buffer.from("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", "base64");
if (createHash("sha256").update(PNG).digest("hex") !== OCR_CANARY_PNG_SHA256) {
  throw new Error("research image OCR canary fixture digest mismatch");
}

test("真实科研图片清洗、授权读取、OCR 外发确认、观察定位与撤销失效闭环", async ({ page }) => {
  test.setTimeout(240_000);
  const marker = `科研图片验收-${Date.now()}`;
  await loginWithCachedSession(page, { username, password, role: "user" });
  await page.goto("/research");
  await page.getByLabel("项目名称").fill(marker);
  await page.getByRole("button", { name: "创建项目" }).click();
  const panel = page.getByRole("region", { name: "科研图片与模型观察" });
  const upload = panel.getByRole("form", { name: "上传科研图片" });
  await upload.getByLabel("PNG、JPEG 或 WebP").setInputFiles({ name: "acceptance.png", mimeType: "image/png", buffer: PNG });
  await upload.getByLabel("我确认拥有保存和处理该图片的权利。").check();
  await upload.getByRole("button", { name: "上传并安全清洗" }).click();
  await expect(panel.getByRole("status")).toContainText("原始上传未保存", { timeout: 30_000 });
  await expect(panel.getByRole("img", { name: /经安全清洗的科研图片/ })).toBeVisible();
  await panel.getByLabel("观察能力").selectOption("ocr");
  await panel.getByRole("button", { name: "确认后启动观察" }).click();
  const dialog = page.getByRole("alertdialog", { name: "允许外部模型处理本次清洗图片" });
  await expect(dialog).toContainText("仅本次有效");
  await dialog.getByRole("button", { name: "允许本次发送并启动" }).click();
  const completedRun = panel.locator("article", { hasText: "OCR 文字观察" }).first();
  await expect(completedRun).toContainText("已完成", { timeout: 180_000 });
  await expect(completedRun.getByText("模型观察（未核实）", { exact: false }).first()).toBeVisible();
  await panel.getByRole("button", { name: "撤销图片" }).click();
  await page.getByRole("alertdialog", { name: "撤销科研图片" }).getByRole("button", { name: "确认撤销并清除" }).click();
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
