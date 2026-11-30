import { expect, test, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { createSourceAcceptanceFixture, sourceDatabaseEnabled } from "../../backend/tests/fixtures/source-acceptance";

const BASE = "http://127.0.0.1:5190";
const API = "http://127.0.0.1:8790";
test.skip(!sourceDatabaseEnabled() || process.env.E2E_BASE_URL !== BASE,
  "主线程独占排期后设置 RUN_SOURCE_DB_ACCEPTANCE=1、3307/subject_agent_test DATABASE_URL 和 E2E_BASE_URL=http://127.0.0.1:5190");
test.describe.configure({ retries: 0 });
test.use({ baseURL: BASE, trace: "off", video: "off", actionTimeout: 10_000, navigationTimeout: 10_000, serviceWorkers: "block" });

async function configureContext(context: BrowserContext) {
  context.setDefaultTimeout(10_000);
  context.setDefaultNavigationTimeout(10_000);
  // Network boundary only: no API responses are mocked and no public host can be contacted.
  await context.route("**/*", async (route) => {
    const origin = new URL(route.request().url()).origin;
    if (origin === BASE || origin === API) await route.continue(); else await route.abort();
  });
}

async function capture(page: Page, testInfo: TestInfo, name: string, fullPage = true) {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage, animations: "disabled", timeout: 10_000 });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

async function saveJson(testInfo: TestInfo, name: string, value: unknown) {
  const path = testInfo.outputPath(`${name}.json`);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await testInfo.attach(name, { path, contentType: "application/json" });
}

async function checkGraphSource(page: Page, resourceId: number, testInfo: TestInfo, name: string, touch = false) {
  await page.goto(`/graph?center=resource:${resourceId}`);
  if (touch) {
    expect(await page.evaluate(() => ({ width: window.innerWidth, touch: navigator.maxTouchPoints > 0 })))
      .toEqual({ width: 320, touch: true });
  }
  const node = page.getByRole("button", { name: /来源测试资源，资源/ });
  if (touch) await node.tap(); else await node.click();
  const evidence = page.getByLabel("关系来源依据");
  await expect(evidence).toHaveCount(2);
  await expect(evidence.filter({ hasText: `resources.${resourceId}.subject` })).toContainText("数据库字段（db_field）");
  await expect(evidence.filter({ hasText: `resources.${resourceId}.author` })).toContainText("字段匹配推断（field_match）");
  await expect(evidence.getByRole("link", { name: "查看来源：《来源测试资源》" })).toHaveCount(2);
  await evidence.first().scrollIntoViewIfNeeded();
  const viewport = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    touch: navigator.maxTouchPoints > 0
  }));
  const relationEvidence = await evidence.evaluateAll((elements) => elements.map((element) => ({
    text: element.textContent?.replace(/\s+/g, " ").trim() ?? "",
    evidenceId: element.querySelector("code")?.textContent?.trim() ?? null,
    links: Array.from(element.querySelectorAll("a")).map((link) => ({
      text: link.textContent?.trim() ?? "",
      href: (link as HTMLAnchorElement).getAttribute("href")
    }))
  })));
  // Full-page capture resets touch emulation in the current Chromium; preserve real touch for the link tap.
  await capture(page, testInfo, name, !touch);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const overflow = await evidence.evaluateAll((elements) => elements.flatMap((element, index) => {
    const bounds = element.getBoundingClientRect();
    const problems: string[] = [];
    if (bounds.left < -1 || bounds.right > window.innerWidth + 1 || element.scrollWidth > element.clientWidth + 1) {
      problems.push(`evidence ${index}: container overflow`);
    }
    for (const child of element.querySelectorAll("code, a")) {
      if (Array.from(child.getClientRects()).some((rect) => rect.left < bounds.left - 1 || rect.right > bounds.right + 1)) {
        problems.push(`evidence ${index}: ${child.tagName} overflow`);
      }
    }
    return problems;
  }));
  expect(overflow).toEqual([]);
  // Wait for the detail page's write before teardown can delete the fixture account.
  const browsed = page.waitForResponse((response) => response.url().includes("/trpc/")
    && decodeURIComponent(new URL(response.url()).pathname).includes("browse.record")
    && response.request().method() === "POST");
  await Promise.all([
    browsed.then((response) => expect(response.ok()).toBe(true)),
    touch ? evidence.getByRole("link", { name: "查看来源：《来源测试资源》" }).first().tap()
      : evidence.getByRole("link", { name: "查看来源：《来源测试资源》" }).first().click()
  ]);
  await expect(page).toHaveURL(`${BASE}/resources/db-resource-${resourceId}`);
  await expect(page.getByRole("heading", { name: "来源测试资源", exact: true })).toBeVisible();
  return { name, viewport, relationEvidence, detailUrl: page.url() };
}

async function login(page: Page, account: { username: string; password: string }, target: string) {
  await page.goto(`${BASE}/login?role=user&returnTo=${encodeURIComponent(target)}`);
  await page.getByLabel("用户名", { exact: true }).fill(account.username);
  await page.getByPlaceholder("输入密码", { exact: true }).fill(account.password);
  await page.locator(".auth-agreement input").check();
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(`${BASE}${target}`);
}

// Real MySQL + Hono/tRPC + UI; fixture answers test persisted protocol behavior, not model quality.
test("SW11/21 来源详情、两轮历史刷新、撤回与跨账号拒绝（真实API，无模型调用）", async ({ page, browser }, testInfo) => {
  test.setTimeout(120_000);
  const fixture = await createSourceAcceptanceFixture();
  const contexts: BrowserContext[] = [page.context()];
  try {
    const { eq } = await import("drizzle-orm");
    await configureContext(page.context());
    const otherContext = await browser.newContext({ baseURL: BASE, serviceWorkers: "block" });
    contexts.push(otherContext);
    await configureContext(otherContext);
    await expect.poll(async () => {
      const response = await page.request.get(`${API}/trpc/graph.overview`, { timeout: 10_000, maxRedirects: 0 });
      const body = await response.json();
      return body.result?.data?.version;
    }, { timeout: 20_000 }).toBe(fixture.version);
    await login(page, fixture.accounts[0]!, "/chat");
    await expect(page.locator(".chat-message.assistant")).toHaveCount(2);
    await expect(page.getByText("生成式回答需要人工核验，请对照来源确认。", { exact: true })).toHaveCount(2);
    const path = `/chat/sources/${fixture.citationId}`;
    await expect(page.locator(`a[href="${path}"]`)).toHaveCount(2);
    await page.evaluate(() => window.sessionStorage.removeItem("library-subject-agent-chat"));
    await page.reload();
    await expect(page.locator(`a[href="${path}"]`)).toHaveCount(2);
    await capture(page, testInfo, "sources-restored-history");
    await page.locator(`a[href="${path}"]`).first().click();
    await expect(page.getByRole("heading", { name: fixture.title })).toBeVisible();
    await expect(page.locator("blockquote")).toHaveText(fixture.content);
    await expect(page.locator('main a[href*="private-must-not-escape"]')).toHaveCount(0);
    await page.reload();
    await expect(page.locator("blockquote")).toHaveText(fixture.content);
    await capture(page, testInfo, "sources-verified-detail");

    const other = await otherContext.newPage();
    await login(other, fixture.accounts[1]!, path);
    await expect(other.getByRole("alert")).toHaveText("来源已撤回、无权访问或已失效。");
    await expect(other.getByText(fixture.content, { exact: true })).toHaveCount(0);
    await capture(other, testInfo, "sources-cross-account-denied");

    const graphViews = [];
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      graphViews.push(await checkGraphSource(page, fixture.resourceId, testInfo, `sources-graph-${viewport.width}`));
    }

    // Keep credentials in memory; reuse the same session to avoid single-device login invalidation.
    const session = await page.evaluate(() => Object.fromEntries(
      ["library-subject-agent-user", "library-subject-agent-token"].flatMap((key) => {
        const value = window.sessionStorage.getItem(key);
        return value === null ? [] : [[key, value]];
      })
    ));
    const mobileContext = await browser.newContext({
      baseURL: BASE, viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true,
      storageState: await page.context().storageState(), serviceWorkers: "block"
    });
    contexts.push(mobileContext);
    await configureContext(mobileContext);
    await mobileContext.addInitScript(({ origin, session }) => {
      if (window.location.origin === origin) {
        for (const [key, value] of Object.entries(session)) window.sessionStorage.setItem(key, value);
      }
    }, { origin: BASE, session });
    const mobile = await mobileContext.newPage();
    graphViews.push(await checkGraphSource(mobile, fixture.resourceId, testInfo, "sources-graph-320-touch", true));
    expect(await mobile.evaluate(() => ({ width: window.innerWidth, touch: navigator.maxTouchPoints > 0 })))
      .toEqual({ width: 320, touch: true });
    const materializedNodes = await fixture.db.select({
      id: fixture.schema.graphNodes.id,
      nodeType: fixture.schema.graphNodes.nodeType,
      entityId: fixture.schema.graphNodes.entityId,
      label: fixture.schema.graphNodes.label
    }).from(fixture.schema.graphNodes).where(eq(fixture.schema.graphNodes.graphVersion, fixture.version));
    const materializedEdges = await fixture.db.select({
      id: fixture.schema.graphEdges.id,
      srcId: fixture.schema.graphEdges.srcId,
      dstId: fixture.schema.graphEdges.dstId,
      edgeType: fixture.schema.graphEdges.edgeType,
      evidenceType: fixture.schema.graphEdges.evidenceType,
      evidenceId: fixture.schema.graphEdges.evidenceId,
      confidence: fixture.schema.graphEdges.confidence,
      directed: fixture.schema.graphEdges.directed
    }).from(fixture.schema.graphEdges).where(eq(fixture.schema.graphEdges.graphVersion, fixture.version));
    await fixture.db.update(fixture.schema.knowledgeDocuments).set({ ingestStatus: "pending" }).where(eq(fixture.schema.knowledgeDocuments.id, fixture.documentId));
    await page.goto(path);
    await expect(page.getByRole("alert")).toHaveText("来源已撤回、无权访问或已失效。");
    await expect(page.locator("blockquote")).toHaveCount(0);
    await capture(page, testInfo, "sources-withdrawn-denied");
    await fixture.db.update(fixture.schema.resources).set({ status: "archived" }).where(eq(fixture.schema.resources.id, fixture.resourceId));
    await page.goto(`/resources/db-resource-${fixture.resourceId}`);
    await expect(page.getByText("资源不存在", { exact: true })).toBeVisible();
    await capture(page, testInfo, "sources-resource-withdrawn");
    await page.goto(`/graph?center=resource:${fixture.resourceId}`);
    const withdrawnCanvas = page.getByRole("img", { name: /知识图谱画布，当前显示 0 个节点，0 条关系/ });
    await expect(withdrawnCanvas).toBeVisible();
    const withdrawnResourceNodes = page.getByRole("button", { name: /来源测试资源，资源/ });
    await expect(withdrawnResourceNodes).toHaveCount(0);
    await capture(page, testInfo, "sources-graph-resource-withdrawn");
    await saveJson(testInfo, "sw11-live-source-evidence", {
      schemaVersion: "sw11-live-source-evidence-v1",
      scope: "isolated-local-mysql-api-browser",
      externalRequestsBlocked: true,
      modelCalls: false,
      graphVersion: fixture.version,
      representativeSource: {
        resourceId: fixture.resourceId,
        expertId: fixture.expertId,
        subject: "哲学",
        resourceLabel: "来源测试资源",
        expertLabel: "来源测试专家",
        sourceFields: { subject: "哲学", author: "来源测试专家" }
      },
      graphViews,
      materializedGraph: {
        nodes: materializedNodes,
        edges: materializedEdges
      },
      withdrawal: {
        resourceStatus: "archived",
        resourceDetailState: "资源不存在",
        graphCanvasLabel: await withdrawnCanvas.getAttribute("aria-label"),
        matchingResourceNodes: await withdrawnResourceNodes.count()
      }
    });
  } finally {
    const failures: unknown[] = [];
    try {
      for (const context of contexts.reverse()) {
        try { await context.close(); } catch (error) { failures.push(error); }
      }
    } finally {
      try { await fixture.cleanup(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "Source acceptance teardown failed");
  }
});
