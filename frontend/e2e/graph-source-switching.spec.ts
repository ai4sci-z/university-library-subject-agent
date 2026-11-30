import { expect, test } from "@playwright/test";
import { mockGraphApi } from "./helpers/mock-graph-api";

test.use({ actionTimeout: 10_000, navigationTimeout: 10_000 });

// Delayed local protocol fixture covers the UI race only, not source authorization or model quality.
test("切换节点后迟到的关系依据不得进入新节点面板", async ({ page }, testInfo) => {
  await mockGraphApi(page);
  let release: (() => void) | undefined;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  let requested = false;
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const names = decodeURIComponent(url.pathname.split("/trpc/")[1] ?? "").split(",");
    if (!names.some((name) => name === "graph.edgeEvidence")) return route.fallback();
    const input = JSON.parse(url.searchParams.get("input") ?? "{}");
    requested = true;
    await delayed;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(names.map((name, index) => {
      if (name !== "graph.edgeEvidence") return { result: { data: name === "graph.nodeDetail" ? { summary: null, neighborsByType: {} } : null } };
      const args = input[String(index)];
      const first = args.sourceType === "subject" || args.targetType === "subject";
      return { result: { data: { items: [{ edgeType: first ? "subject_expert" : "publishes", evidenceId: first ? "experts.1.subject" : "resources.2.author", evidenceType: first ? "db_field" : "field_match", evidenceText: first ? "迟到的旧节点依据" : "新节点依据", confidence: 0.9, sourceTitle: "测试来源", detailUrl: "/resources/db-resource-2" }] } } };
    })) });
  });
  try {
    await page.goto("/graph?subject=哲学");
    await page.getByRole("button", { name: /哲学，学科/ }).click();
    await expect.poll(() => requested).toBe(true);
    await page.getByRole("button", { name: /学术期刊，期刊/ }).click();
    release!();
    await expect(page.locator(".graph-detail-card h3")).toHaveText("学术期刊");
    await expect(page.getByLabel("关系来源依据")).toContainText("新节点依据");
    await expect(page.locator(".graph-detail-panel")).not.toContainText("迟到的旧节点依据");
    const path = testInfo.outputPath("graph-source-switching.png");
    await page.screenshot({ path, fullPage: true, animations: "disabled", timeout: 10_000 });
    await testInfo.attach("graph-source-switching", { path, contentType: "image/png" });
  } finally {
    release!();
    await page.unrouteAll({ behavior: "wait" });
  }
});
