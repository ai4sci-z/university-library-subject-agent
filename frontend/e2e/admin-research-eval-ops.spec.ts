import { expect, test, type Page, type Route } from "@playwright/test";

function procedures(route: Route): string[] {
  return decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
}

async function installAdminEvalOps(page: Page) {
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
          total: 0, success: 0, failed: 0, rejected: 0, avgLatencyMs: 0, avgFirstTokenMs: 0,
          p95LatencyMs: 0, p95FirstTokenMs: 0, metricSampleSize: 0, avgChars: 0,
          withKnowledge: 0, withWeb: 0, withTools: 0, inputTokens: 0, outputTokens: 0,
          reasoningTokens: 0, cacheReadTokens: 0, cacheMissTokens: 0, cacheHitRate: 0,
          costs: {
            CNY: { estimatedCostMicros: 0, callCount: 0 },
            USD: { estimatedCostMicros: 0, callCount: 0 },
            unknown: { estimatedCostMicros: 0, callCount: 0 }
          }
        },
        byFeature: [], byModel: [], breakers: [], circuitHistory: [], byDay: [], recentFailures: [], slowest: [],
        researchEvals: {
          windowDays: 30,
          disclaimer: "仅汇总服务端评测账本，不代表专家金标、真实外部 Judge 或模型质量已验收。",
          runs: { total: 3, queued: 0, running: 0, completed: 2, failed: 0, cancelled: 0, stale: 1, completionRate: 66.7 },
          cases: {
            total: 6, passed: 5, failed: 0, error: 0, cancelled: 0, stale: 1,
            traceVerified: 5, judgePairVerified: 1, passRate: 83.3, traceCoverageRate: 83.3,
            latencySampleSize: 6, p50LatencyMs: 12, p90LatencyMs: 40, p95LatencyMs: 55
          },
          usage: { candidateCalls: 1, judgeCalls: 2, inputTokens: 0, outputTokens: 0, costMicros: 0, activeWallTimeMs: 67 },
          traceScopes: { agentBinding: 1, productLineage: 1 },
          judgePairs: { total: 1, pending: 0, agreed: 1, conflict: 0, error: 0, stale: 0 },
          datasets: [
            { datasetVersion: "research-agent-seed-s1.v0.2.0", maturity: "seed", total: 2, completed: 1, failed: 1 },
            { datasetVersion: "research-eval-judge-ledger-canary.v1", maturity: "canary", total: 1, completed: 1, failed: 0 }
          ],
          metrics: [{
            evaluatorType: "rule", metricName: "constraint_retention", definitionHash: "a".repeat(64),
            direction: "gte", threshold: 1, averageValue: 0.833333, total: 6, passed: 5, passRate: 83.3,
            prompt: "NEVER_RENDER_EVAL_PROMPT", answer: "NEVER_RENDER_EVAL_ANSWER", internalId: 991
          }],
          projectId: 991,
          runPublicId: "NEVER_RENDER_RUN_PUBLIC_ID",
          receiptHash: "NEVER_RENDER_RECEIPT_HASH"
        }
      };
      return { result: { data } };
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(results) });
  });
}

test("问答零调用时仍展示真实科研评测聚合且不暴露运行敏感字段", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installAdminEvalOps(page);
  await page.goto("/admin/llm-ops");

  await expect(page.getByText("近 7 天还没有师生使用智能问答")).toBeVisible();
  const evalPanel = page.getByRole("region", { name: "科研评测运行账本（近 30 天）" });
  await expect(evalPanel).toContainText("不代表专家金标、真实外部 Judge 或模型质量已验收");
  await expect(evalPanel).toContainText("66.7%");
  await expect(evalPanel).toContainText("完整产品血缘 1 · Agent 绑定 1");
  await expect(evalPanel).toContainText("P50 12 毫秒 · P90 40 毫秒 · 样本 6");
  await expect(page.getByRole("cell", { name: "research-agent-seed-s1.v0.2.0" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "constraint_retention" })).toBeVisible();
  for (const sentinel of [
    "NEVER_RENDER_EVAL_PROMPT", "NEVER_RENDER_EVAL_ANSWER", "NEVER_RENDER_RUN_PUBLIC_ID", "NEVER_RENDER_RECEIPT_HASH", "991"
  ]) await expect(page.getByText(sentinel, { exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
