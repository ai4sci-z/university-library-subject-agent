import { expect, test } from "@playwright/test";
import { mockGraphApi } from "./helpers/mock-graph-api";

test("知识图谱按社区着色、折叠并支持键盘查看节点", async ({ page }) => {
  await mockGraphApi(page);
  await page.goto("/graph?subject=哲学");

  await expect(page.getByRole("heading", { name: "知识图谱工作台" })).toBeVisible();
  const communityControl = page.getByLabel("社区视图控制");
  await expect(communityControl).toBeVisible();
  await expect(communityControl).toContainText(/\d+ 个社区/);

  const canvas = page.getByRole("img", { name: /知识图谱画布/ });
  await expect(canvas).toHaveAttribute("aria-label", /按社区着色/);
  await expect(page.getByRole("button", { name: "按社区" })).toHaveAttribute("aria-pressed", "true");

  const nodes = page.locator(".graph-node[data-community-id]:not([data-community-id='unassigned'])");
  await expect(nodes.first()).toBeVisible();
  const communityId = await nodes.evaluateAll((items) => {
    const counts = new Map<string, number>();
    for (const item of items) {
      const id = item.getAttribute("data-community-id");
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  });
  expect(communityId).not.toBe("");
  const before = await page.locator(`.graph-node[data-community-id='${communityId}']`).count();
  const communityButton = page.locator(`.graph-community-list button[data-community-id='${communityId}']`);
  await expect(communityButton).toHaveAttribute("aria-pressed", "true");
  await communityButton.click();
  await expect(communityButton).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => page.locator(`.graph-node[data-community-id='${communityId}']`).count()).toBeLessThan(before);
  await expect(page.getByRole("button", { name: "显示全部社区" })).toBeVisible();

  await page.getByRole("button", { name: "显示全部社区" }).click();
  await expect.poll(() => page.locator(`.graph-node[data-community-id='${communityId}']`).count()).toBe(before);

  await page.getByRole("button", { name: "按类型" }).click();
  await expect(canvas).toHaveAttribute("aria-label", /按实体类型着色/);
  await expect(page.getByRole("button", { name: "按类型" })).toHaveAttribute("aria-pressed", "true");

  const keyboardNode = page.locator(".graph-node[role='button']").first();
  await keyboardNode.focus();
  await keyboardNode.press("Enter");
  await expect(page.locator(".graph-detail-card h3")).toBeVisible();
  await expect(page.locator(".graph-detail-community")).toBeVisible();
});
