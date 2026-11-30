import { expect, test, type Page, type Route } from "@playwright/test";

function procedures(route: Route): string[] {
  return decodeURIComponent(new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
}

async function installSession(page: Page, role: "admin" | "expert") {
  await page.addInitScript((activeRole) => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: `qa-${activeRole}`, name: "响应式测试账号", role: activeRole }));
    sessionStorage.setItem("library-subject-agent-token", `test-only-${activeRole}-session`);
  }, role);
}

async function installFixtures(page: Page, dataFor: (procedure: string) => unknown) {
  await page.route("**/trpc/**", async (route) => {
    const results = procedures(route).map((procedure) => ({ result: { data: dataFor(procedure) } }));
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(results) });
  });
}

async function expectNoLocalOverflow(page: Page, selector: string) {
  await expect.poll(() => page.locator(selector).evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
}

async function captureResponsiveEvidence(page: Page, name: string) {
  if (process.env.CAPTURE_RESPONSIVE === "1") {
    await page.screenshot({ path: `test-results/${name}.png`, fullPage: true });
  }
}

test("问答运行监控在 320px 内完整换行而不裁切说明", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await installSession(page, "admin");
  await installFixtures(page, (procedure) => {
    if (procedure === "auth.oauthMe") return { user: null };
    if (procedure === "localAuth.currentUser") return { id: "qa-admin", name: "响应式测试账号", role: "admin" };
    if (procedure === "analytics.llmOps") return {
      overall: {
        total: 300, success: 256, failed: 15, rejected: 29,
        avgLatencyMs: 1380, avgFirstTokenMs: 460, p95LatencyMs: 3260, p95FirstTokenMs: 980,
        metricSampleSize: 271, avgChars: 520, withKnowledge: 188, withWeb: 96, withTools: 132,
        inputTokens: 168000, outputTokens: 52000, reasoningTokens: 18000,
        cacheReadTokens: 42000, cacheMissTokens: 126000, cacheHitRate: 25,
        costs: {
          CNY: { estimatedCostMicros: 120000, callCount: 12 },
          USD: { estimatedCostMicros: 0, callCount: 0 },
          unknown: { estimatedCostMicros: 0, callCount: 29 }
        }
      },
      byFeature: [], byModel: [], breakers: [], byDay: [], recentFailures: [], slowest: [], circuitHistory: [], researchEvals: null
    };
    return null;
  });

  await page.goto("/admin/llm-ops");
  await expect(page.getByRole("heading", { name: "问答运行监控" })).toBeVisible();
  const costCard = page.locator(".ops-cards article", { hasText: "估算成本" });
  await expect(costCard).toBeVisible();
  await expect(costCard.locator("small")).toHaveCSS("white-space", "normal");
  await expectNoLocalOverflow(page, ".admin-main");
  await expectNoLocalOverflow(page, ".ops-cards");
  await expectNoLocalOverflow(page, ".ops-cards article:has-text('估算成本')");
  await captureResponsiveEvidence(page, "llm-ops-320");
});

test("学术成果管理在 320/390/768px 使用可访问的字段卡且长文本不裁切", async ({ page }) => {
  await installSession(page, "admin");
  await installFixtures(page, (procedure) => {
    if (procedure === "auth.oauthMe") return { user: null };
    if (procedure === "localAuth.currentUser") return { id: "qa-admin", name: "响应式测试账号", role: "admin" };
    if (procedure === "publications.list") return {
      items: [{
        id: 7, userId: 16,
        title: "跨学科图书馆知识服务模型与长文本证据链可解释性研究",
        subject: "管理学", publicationType: "论文", submitterName: "普通用户",
        submitterUsername: "reader_with_an_unbroken_identifier_2026_very_long",
        authors: "UnbrokenAuthorIdentifierForResponsiveRegression2026",
        journal: "高校图书馆工作与数字人文联合专刊",
        doi: "10.1234/responsive.2026.with.a.very.long.unbroken.suffix", status: "pending", publishedResourceId: null
      }],
      page: 1, pageSize: 30, total: 1
    };
    return null;
  });

  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: width === 768 ? 900 : 844 });
    await page.goto("/admin/publications");
    await expect(page.getByRole("heading", { name: "学术成果管理" })).toBeVisible();
    const table = page.locator(".admin-publications-table");
    const row = table.locator("tbody tr");
    await expect(table.locator("thead")).not.toHaveCSS("display", "none");
    await expect(table.locator("th[scope=col]")).toHaveCount(7);
    await expect(row).toBeVisible();
    await expect(row.locator('td[data-label="成果名称"]')).toContainText("跨学科图书馆知识服务模型");
    await expect(row.locator('td[data-label="提交账号"]')).toContainText("reader_with_an_unbroken_identifier");
    const buttons = row.locator('td[data-label="操作"] button');
    await expect(buttons).toHaveCount(2);
    for (let index = 0; index < await buttons.count(); index += 1) {
      expect((await buttons.nth(index).boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    await expectNoLocalOverflow(page, ".admin-main");
    await expectNoLocalOverflow(page, ".admin-publications-panel");
    await expectNoLocalOverflow(page, ".admin-publications-table");
    await captureResponsiveEvidence(page, `publications-${width}`);
  }
});

test("专家咨询在 390px 显示服务端状态、排序和清晰的对话结构", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installSession(page, "expert");
  const waiting = {
    sessionId: "expert-8-user-31", userLabel: "李同学", status: "awaiting_reply", latestAt: "2026-08-24T11:00:00.000Z",
    messages: [{ id: 4, sessionId: "expert-8-user-31", role: "user", content: "请帮我判断研究问题是否聚焦。", createdAt: "2026-08-24T11:00:00.000Z", userId: 31, userName: "李同学" }]
  };
  const answered = {
    sessionId: "expert-8-user-30", userLabel: "陈同学", status: "answered", latestAt: "2026-08-24T10:00:00.000Z",
    messages: [
      { id: 2, sessionId: "expert-8-user-30", role: "user", content: "如何组织文献综述？", createdAt: "2026-08-24T09:00:00.000Z", userId: 30, userName: "陈同学" },
      { id: 3, sessionId: "expert-8-user-30", role: "expert", content: "建议先按研究主题建立证据矩阵。", createdAt: "2026-08-24T10:00:00.000Z", userId: 30, userName: "陈同学" }
    ]
  };
  await installFixtures(page, (procedure) => {
    if (procedure === "auth.oauthMe") return { user: null };
    if (procedure === "localAuth.currentUser") return { id: "qa-expert", name: "响应式测试账号", role: "expert" };
    if (procedure === "consultations.listAssigned") return { items: [...waiting.messages, ...answered.messages], sessions: [waiting, answered] };
    return null;
  });

  await page.goto("/expert/consultations");
  await expect(page.getByRole("heading", { name: "咨询管理" })).toBeVisible();
  await expect(page.getByText("2", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("1", { exact: true }).first()).toBeVisible();
  const threads = page.locator(".consultation-thread");
  await expect(threads).toHaveCount(2);
  await expect(threads.first()).toContainText("李同学");
  await expect(threads.first()).toContainText("待回复");
  await expect(threads.nth(1)).toContainText("已回复");
  await expect(threads.nth(1)).toContainText("我的回复");
  const replyButton = threads.first().getByRole("button", { name: "回复" });
  const box = await replyButton.boundingBox();
  expect(box?.height).toBeGreaterThanOrEqual(44);
  await expectNoLocalOverflow(page, ".admin-main");
  await expectNoLocalOverflow(page, ".consultation-worklist");
  await captureResponsiveEvidence(page, "expert-consultations-390");
  await replyButton.click();
  await expect(page.getByRole("dialog", { name: "回复 李同学" })).toBeVisible();
});

test("专家咨询在旧后端回退中保留用户名和消息作者语义", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installSession(page, "admin");
  const sessionId = "expert-8-user-42";
  await installFixtures(page, (procedure) => {
    if (procedure === "auth.oauthMe") return { user: null };
    if (procedure === "localAuth.currentUser") return { id: "qa-admin", name: "响应式测试账号", role: "admin" };
    if (procedure === "consultations.listAssigned") return { items: [
      { id: 3, sessionId, role: "expert", content: "这是专家给出的回复。", createdAt: "2026-08-24T10:00:00.000Z", userId: 42, userName: "   " },
      { id: 2, sessionId, role: "assistant", content: "这是系统兼容消息。", createdAt: "2026-08-24T09:30:00.000Z", userId: 42, userName: "   " },
      { id: 1, sessionId, role: "user", content: "这是用户提问。", createdAt: "2026-08-24T09:00:00.000Z", userId: 42, userName: "   " }
    ] };
    return null;
  });

  await page.goto("/expert/consultations");
  const thread = page.locator(".consultation-thread");
  await expect(thread).toContainText("用户 42");
  await expect(thread).toContainText("专家回复");
  await expect(thread).toContainText("系统消息");
  await expect(thread).not.toContainText("我的回复");
  await expectNoLocalOverflow(page, ".consultation-worklist");
});

test("专家工作台快捷入口在 390px 单列横排且占满内容宽度", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installSession(page, "expert");
  await installFixtures(page, (procedure) => {
    if (procedure === "auth.oauthMe") return { user: null };
    if (procedure === "localAuth.currentUser") return { id: "qa-expert", name: "响应式测试账号", role: "expert" };
    if (procedure === "experts.myProfile") return { verified: true, institution: "北京大学" };
    if (procedure === "consultations.listAssigned") return { items: [], sessions: [] };
    return null;
  });

  await page.goto("/expert");
  await expect(page.getByRole("heading", { name: "专家工作台" })).toBeVisible();
  const grid = page.locator('.expert-quick-links [data-admin-responsive-grid="activity"]');
  const links = grid.locator(":scope > a");
  await expect(links).toHaveCount(4);
  const boxes = await links.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().toJSON()));
  for (let index = 1; index < boxes.length; index += 1) {
    expect(boxes[index]!.top).toBeGreaterThanOrEqual(boxes[index - 1]!.bottom - 1);
    expect(Math.abs(boxes[index]!.width - boxes[0]!.width)).toBeLessThanOrEqual(1);
  }
  await expect(links.first().locator("span")).toHaveCSS("writing-mode", "horizontal-tb");
  await expect(links.first()).toContainText("咨询管理");
  await expect(links.first()).toContainText("回复用户问题");
  await expectNoLocalOverflow(page, ".admin-main");
  await expectNoLocalOverflow(page, ".expert-quick-links");
  await captureResponsiveEvidence(page, "expert-dashboard-390");
});
