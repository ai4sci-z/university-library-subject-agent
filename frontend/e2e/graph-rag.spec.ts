import { expect, test } from "@playwright/test";
import { mockGraphApi } from "./helpers/mock-graph-api";

test("关联证据检索可按全局模式返回证据并定位实体", async ({ page }) => {
  await mockGraphApi(page);
  await page.goto("/graph?subject=哲学");

  const panel = page.getByLabel("关联证据检索");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("检索可追溯的关联证据");

  await panel.getByPlaceholder(/哲学领域/).fill("哲学领域的整体格局与主要方向是什么？");
  await panel.getByRole("button", { name: "全局" }).click();
  await expect(panel.getByRole("button", { name: "全局" })).toHaveAttribute("aria-pressed", "true");
  await panel.getByRole("button", { name: "检索证据" }).click();

  await expect(panel.getByText(/已找到 \d+ 条图谱证据/)).toBeVisible();
  await expect(panel.getByText(/全局格局 · \d+ 实体/)).toBeVisible();
  await expect(panel.locator(".graph-rag-evidence-list article").first()).toBeVisible();
  await expect(panel.getByText(/引用实体：/)).toBeVisible();
  await expect(panel.getByText(/来源实体：/).first()).toBeVisible();

  const locate = panel.getByRole("button", { name: "在图中定位" }).first();
  await expect(locate).toBeVisible();
  await locate.click();
  await expect(page).toHaveURL(/\/graph\?center=/);
});

test("关联证据局部模式返回关系证据且无命中时不拼接内容", async ({ page }) => {
  test.setTimeout(45_000);
  await mockGraphApi(page);
  await page.goto("/graph?subject=哲学");
  const panel = page.getByLabel("关联证据检索");

  await panel.getByPlaceholder(/哲学领域/).fill("哲学有哪些关联实体？");
  await panel.getByRole("button", { name: "局部" }).click();
  await panel.getByRole("button", { name: "检索证据" }).click();
  await expect(panel.getByText(/局部关联 · \d+ 实体/)).toBeVisible();
  await expect(panel.locator(".graph-rag-evidence-list article").first()).toBeVisible();

  await panel.getByPlaceholder(/哲学领域/).fill("zzzznonexistententity");
  await panel.getByRole("button", { name: "检索证据" }).click();
  await expect(panel.getByRole("button", { name: "检索证据" })).toBeEnabled({ timeout: 15_000 });
  await expect(panel.getByText("没有找到相关图谱证据")).toBeVisible();
  await expect(panel.getByText(/系统不会用相似名称拼接答案/)).toBeVisible();
  await expect(panel.locator(".graph-rag-evidence-list article")).toHaveCount(0);
});
