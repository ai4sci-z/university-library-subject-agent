import { expect, test, type Page, type Route } from "@playwright/test";

const viewports = [
  { width: 320, height: 760 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 }
] as const;

function procedures(route: Route): string[] {
  return decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
}

const days = Array.from({ length: 30 }, (_, index) => ({
  day: `08-${String(index + 1).padStart(2, "0")}`,
  visits: 18 + index,
  questions: 6 + (index % 7),
  favorites: 3 + (index % 4)
}));

const costs = {
  CNY: { estimatedCostMicros: 120_000, callCount: 12 },
  USD: { estimatedCostMicros: 0, callCount: 0 },
  unknown: { estimatedCostMicros: 0, callCount: 0 }
};

function dataFor(procedure: string): unknown {
  if (procedure === "auth.oauthMe") return { user: null };
  if (procedure === "localAuth.currentUser") return { id: "qa-admin", name: "响应式测试管理员", role: "admin" };
  if (procedure === "analytics.summary") return {
    users: 128, resources: 460, events: 24, experts: 38, pendingResources: 7,
    database: "MySQL 8.4", status: "running"
  };
  if (procedure === "settings.getLLM") return {
    config: {
      provider: "OpenAI 兼容接口",
      modelName: "academic-assistant",
      endpoint: "https://model.example.invalid/v1",
      recallLimit: 8,
      citationStrategy: "required",
      safetyEnabled: true,
      temperature: 0.3,
      maxTokens: 4096
    },
    updatedAt: "2026-08-24T03:00:00.000Z",
    maxTokensCeiling: 8192
  };
  if (procedure === "analytics.trends") return {
    window: { from: "2026-08-01", to: "2026-08-30", days: 30, timezone: "Asia/Shanghai" },
    additions: { registeredUsers: 14, resources: 42 },
    days,
    bySubject: [
      { subject: "计算机科学", value: 92 },
      { subject: "临床医学", value: 78 },
      { subject: "材料科学", value: 65 },
      { subject: "交叉学科", value: 54 },
      { subject: "经济管理", value: 43 }
    ]
  };
  if (procedure === "analytics.overview") return {
    subjects: [
      { subject: "计算机科学与技术", value: 112, percent: 24.3 },
      { subject: "临床医学与公共卫生", value: 96, percent: 20.9 },
      { subject: "材料科学与工程", value: 84, percent: 18.3 },
      { subject: "经济与管理", value: 70, percent: 15.2 }
    ],
    subjectsTotal: 460,
    othersCategories: 5,
    othersValue: 98,
    pending: []
  };
  if (procedure === "analytics.userCenter") return {
    totalUsers: 128,
    activeUsers: 86,
    recentUsers: 14,
    pendingItems: 9,
    roles: [
      { role: "user", value: 92 },
      { role: "expert", value: 28 },
      { role: "admin", value: 8 }
    ],
    researchFields: [
      { researchField: "人工智能与知识组织", value: 38 },
      { researchField: "先进材料与智能制造", value: 31 },
      { researchField: "循证医学与公共卫生", value: 26 },
      { researchField: "数字人文与文化遗产", value: 18 }
    ],
    researchFieldsTotal: 128,
    researchFieldsOthersCategories: 3,
    researchFieldsOthersValue: 15,
    activity: { favorites: 352, registrations: 87, feedbacks: 26, consultations: 41 }
  };
  if (procedure === "analytics.llmOps") return {
    overall: {
      total: 84, success: 78, failed: 4, rejected: 2,
      avgLatencyMs: 1360, avgFirstTokenMs: 420, p95LatencyMs: 2880, p95FirstTokenMs: 960,
      metricSampleSize: 84, avgChars: 486, withKnowledge: 68, withWeb: 31, withTools: 52,
      inputTokens: 168_000, outputTokens: 52_000, reasoningTokens: 18_000,
      cacheReadTokens: 42_000, cacheMissTokens: 126_000, cacheHitRate: 25, costs
    },
    byFeature: [
      { feature: "学术问答", total: 36, avgLatencyMs: 1180 },
      { feature: "文献综述", total: 24, avgLatencyMs: 2260 },
      { feature: "资源推荐", total: 18, avgLatencyMs: 980 },
      { feature: "专家检索", total: 6, avgLatencyMs: 720 }
    ],
    byModel: [{
      model: "qa/responsive-model", total: 84, success: 78, failed: 6,
      avgLatencyMs: 1360, avgFirstTokenMs: 420, inputTokens: 168_000, outputTokens: 52_000,
      cacheReadTokens: 42_000, cacheMissTokens: 126_000, cacheHitRate: 25, costs
    }],
    breakers: [{ model: "responsive-model", open: false, consecutiveFailures: 0 }],
    byDay: days.slice(-7).map((item, index) => ({ day: item.day, total: 10 + index, failed: index % 3 === 0 ? 1 : 0 })),
    recentFailures: [{
      id: 1, createdAt: "2026-08-24T02:00:00.000Z", feature: "学术问答", model: "responsive-model",
      status: "failed", errorCategory: "upstream_timeout", failReason: "timeout"
    }],
    slowest: [{
      id: 2, createdAt: "2026-08-24T01:00:00.000Z", feature: "文献综述", model: "responsive-model",
      latencyMs: 2880, answerChars: 1260
    }],
    circuitHistory: [{
      id: 3, createdAt: "2026-08-23T08:00:00.000Z", model: "responsive-model",
      eventType: "closed", consecutiveFailures: 0, reasonCategory: "recovered"
    }],
    researchEvals: null
  };
  return null;
}

async function installAdminFixture(page: Page) {
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "qa-admin", name: "响应式测试管理员", role: "admin" }));
    sessionStorage.setItem("library-subject-agent-token", "test-only-admin-session");
  });
  await page.route("**/trpc/**", async (route) => {
    const results = procedures(route).map((procedure) => ({ result: { data: dataFor(procedure) } }));
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(results) });
  });
}

async function expectNoDocumentOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const root = document.scrollingElement ?? document.documentElement;
    return root.scrollWidth - root.clientWidth;
  })).toBeLessThanOrEqual(1);
}

async function expectSingleColumnPanels(page: Page, gridName: "dashboard" | "charts") {
  const grid = page.locator(`[data-admin-responsive-grid="${gridName}"]`).first();
  await expect(grid).toBeVisible();
  const panels = grid.locator(":scope > [data-admin-chart-panel]");
  await expect(panels).toHaveCount(2);
  const boxes = await panels.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().toJSON()));
  expect(boxes[1]!.top).toBeGreaterThanOrEqual(boxes[0]!.bottom - 1);
  expect(Math.abs(boxes[0]!.width - boxes[1]!.width)).toBeLessThanOrEqual(1);
}

async function expectStableChartWidths(page: Page, viewportWidth: number) {
  const charts = page.locator("[data-admin-chart-viewport]");
  await expect(charts).toHaveCount(2);
  for (const box of await charts.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().toJSON()))) {
    expect(box.width).toBeGreaterThanOrEqual(Math.min(600, viewportWidth - 110));
  }
}

for (const viewport of viewports) {
  test.describe(`${viewport.width}px 管理端响应式面板`, () => {
    test.use({ viewport });

    test("六个页面无横向溢出且核心面板保持可读布局", async ({ page }) => {
      test.setTimeout(60_000);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await installAdminFixture(page);

      await page.goto("/admin");
      await expect(page.getByRole("heading", { name: "数据概览" })).toBeVisible();
      await expectSingleColumnPanels(page, "dashboard");
      await expect(page.locator(".admin-resource-distribution-panel .admin-distribution li").first()).toBeVisible();
      await expectNoDocumentOverflow(page);

      await page.goto("/admin/analytics");
      await expect(page.getByRole("heading", { name: "数据分析" })).toBeVisible();
      await expectSingleColumnPanels(page, "charts");
      await expectStableChartWidths(page, viewport.width);
      await expect(page.locator(".recharts-legend-wrapper").getByText("浏览记录", { exact: true })).toBeVisible();
      await expect(page.getByText("智能问答", { exact: true })).toBeVisible();
      await expect(page.getByText("收藏", { exact: true })).toBeVisible();
      await expectNoDocumentOverflow(page);

      await page.goto("/admin/llm-ops");
      await expect(page.getByRole("heading", { name: "问答运行监控" })).toBeVisible();
      await expectSingleColumnPanels(page, "charts");
      await expectStableChartWidths(page, viewport.width);
      await expect(page.getByText("提问量", { exact: true })).toBeVisible();
      await expect(page.getByText("失败次数", { exact: true })).toBeVisible();
      await expect(page.locator('[data-admin-responsive-grid="information"]')).toBeVisible();
      await expectNoDocumentOverflow(page);

      await page.goto("/admin/roles");
      await expect(page.getByRole("heading", { name: "角色与权限说明" })).toBeVisible();
      const roleAction = page.getByRole("link", { name: "前往用户管理调整角色" });
      await expect(roleAction).toBeVisible();
      await expect(roleAction).toHaveCSS("min-height", "44px");
      await expectNoDocumentOverflow(page);

      await page.goto("/admin/user-center");
      await expect(page.getByRole("heading", { name: "用户个人中心管理" })).toBeVisible();
      await expectSingleColumnPanels(page, "dashboard");
      const activityGrid = page.locator('[data-admin-responsive-grid="activity"]');
      await expect(activityGrid).toBeVisible();
      await expect(activityGrid).toHaveClass(/activity-grid/);
      await expect(activityGrid.locator("article").first()).toHaveCSS("background-color", "rgb(243, 248, 252)");
      const activityColumns = await activityGrid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length);
      expect(activityColumns).toBe(viewport.width <= 560 ? 1 : 2);
      await expectNoDocumentOverflow(page);

      await page.goto("/admin/llm");
      await expect(page.getByRole("heading", { name: "LLM 配置" })).toBeVisible();
      const safetySetting = page.getByRole("combobox", { name: "内容安全检查", exact: true });
      await expect(safetySetting).toBeVisible();
      await expect(safetySetting).toHaveValue("enabled");
      await expect(safetySetting.locator("option")).toHaveText(["启用", "关闭"]);
      const llmActions = page.locator("[data-admin-llm-actions]");
      await expect(llmActions).toBeVisible();
      await expect(llmActions.getByRole("button", { name: "保存配置" })).toBeVisible();
      await expect(llmActions.getByRole("button", { name: "测试连接" })).toBeVisible();
      await expect(llmActions).toContainText("测试使用当前表单值");
      await expect(llmActions).toContainText("已加载线上配置");
      await expect(llmActions).toContainText("最后保存于");
      if (viewport.width <= 560) {
        const actionButtons = page.locator(".admin-llm-action-buttons > button");
        const actionBoxes = await actionButtons.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().toJSON()));
        expect(Math.abs(actionBoxes[0]!.top - actionBoxes[1]!.top)).toBeLessThanOrEqual(1);
        expect(Math.abs(actionBoxes[0]!.width - actionBoxes[1]!.width)).toBeLessThanOrEqual(1);
        expect(actionBoxes[0]!.height).toBeGreaterThanOrEqual(44);
        expect(actionBoxes[1]!.height).toBeGreaterThanOrEqual(44);
        await expect(page.locator("[data-admin-info-grid]")).toHaveCSS("grid-template-columns", /px$/);
        const statusItems = page.locator(".admin-llm-status-item");
        const statusBoxes = await statusItems.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().toJSON()));
        expect(statusBoxes[1]!.top).toBeGreaterThanOrEqual(statusBoxes[0]!.bottom - 1);
        expect(statusBoxes[2]!.top).toBeGreaterThanOrEqual(statusBoxes[1]!.bottom - 1);
      }
      await expectNoDocumentOverflow(page);
    });
  });
}
