import { expect, test, type Page, type Route } from "@playwright/test";

function procedures(route: Route): string[] {
  return decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
}

async function installCurrencyLedger(page: Page) {
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "qa-admin", name: "测试管理员", role: "admin" }));
    sessionStorage.setItem("library-subject-agent-token", "test-only-admin-session");
  });
  await page.route("**/trpc/**", async (route) => {
    const results = procedures(route).map((procedure) => {
      let data: unknown = null;
      if (procedure === "auth.oauthMe") data = { user: null };
      else if (procedure === "localAuth.currentUser") data = { id: "qa-admin", name: "测试管理员", role: "admin" };
      else if (procedure === "analytics.llmOps") data = {
        overall: {
          total: 6, success: 6, failed: 0, rejected: 0, avgLatencyMs: 100, avgFirstTokenMs: 20,
          p95LatencyMs: 120, p95FirstTokenMs: 25, metricSampleSize: 6, avgChars: 20,
          withKnowledge: 0, withWeb: 0, withTools: 0, inputTokens: 600, outputTokens: 300,
          reasoningTokens: 0, cacheReadTokens: 0, cacheMissTokens: 600, cacheHitRate: 0,
          costs: {
            CNY: { estimatedCostMicros: 1_250_000, callCount: 2 },
            USD: { estimatedCostMicros: 2_500_000, callCount: 2 },
            unknown: { estimatedCostMicros: 3_000_000, callCount: 2 }
          }
        },
        byFeature: [],
        byModel: [
          {
            model: "美元计费模型", total: 2, success: 2, failed: 0, avgLatencyMs: 100, avgFirstTokenMs: 20,
            inputTokens: 200, outputTokens: 100, cacheReadTokens: 0, cacheMissTokens: 200, cacheHitRate: 0,
            costs: {
              CNY: { estimatedCostMicros: 0, callCount: 0 },
              USD: { estimatedCostMicros: 2_500_000, callCount: 2 },
              unknown: { estimatedCostMicros: 0, callCount: 0 }
            }
          },
          {
            model: "历史模型", total: 2, success: 2, failed: 0, avgLatencyMs: 80, avgFirstTokenMs: 15,
            inputTokens: 200, outputTokens: 100, cacheReadTokens: 0, cacheMissTokens: 200, cacheHitRate: 0,
            costs: {
              CNY: { estimatedCostMicros: 0, callCount: 0 },
              USD: { estimatedCostMicros: 0, callCount: 0 },
              unknown: { estimatedCostMicros: 3_000_000, callCount: 2 }
            }
          }
        ],
        breakers: [], circuitHistory: [], byDay: [], recentFailures: [], slowest: [], researchEvals: null
      };
      return { result: { data } };
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(results) });
  });
}

test("LLM 运维成本按人民币、美元分别展示且旧记录不冒充人民币", async ({ page }) => {
  await installCurrencyLedger(page);
  await page.goto("/admin/llm-ops");

  const overallCost = page.locator(".ops-cards article").filter({ hasText: "估算成本" });
  await expect(overallCost).toContainText("¥1.2500");
  await expect(overallCost).toContainText("$2.5000");
  await expect(overallCost).toContainText("2 次记录价格或币种未知，无法估算且未并入");
  await expect(overallCost).not.toContainText("¥6.7500");

  const usdModelRow = page.getByRole("row", { name: /美元计费模型/ });
  await expect(usdModelRow).toContainText("¥—");
  await expect(usdModelRow).toContainText("$2.5000");
  await expect(usdModelRow).not.toContainText("¥2.5000");

  const legacyRow = page.getByRole("row", { name: /历史模型/ });
  await expect(legacyRow).toContainText("¥— · $—");
  await expect(legacyRow).toContainText("价格或币种未知（2 次），无法估算");
  await expect(legacyRow).not.toContainText("¥0.0000");
  await expect(legacyRow).not.toContainText("$0.0000");
  await expect(legacyRow).not.toContainText("¥3.0000");
});
