import { readFile } from "node:fs/promises";
import { expect, test, type Page, type Route } from "@playwright/test";

const VERSION = 7;

const overviewReady = {
  version: VERSION,
  ready: true,
  nodesByType: { subject: 1, expert: 1, journal: 1, resource: 0, event: 0, news: 0, area: 0, institution: 0 },
  nodeCount: 3,
  edgeCount: 4,
  communityCount: 2
};
const communities = {
  version: VERSION,
  items: [
    { communityId: 1, label: "中心社区", summary: "中心学科", size: 1, importance: 1, level: 0 },
    { communityId: 2, label: "研究共同体", summary: "专家与期刊", size: 2, importance: 0.8, level: 0 }
  ]
};
const neighborhood = {
  version: VERSION,
  nodes: [
    { key: "subject:哲学", nodeType: "subject", entityId: "哲学", label: "哲学", subject: "哲学", degree: 2, weight: 2, year: null, communityId: 1, hop: 0 },
    { key: "expert:1", nodeType: "expert", entityId: "1", label: "=SUM(1,2)\"测试", subject: "哲学", degree: 2, weight: 1.5, year: null, communityId: 2, hop: 1 },
    { key: "journal:1", nodeType: "journal", entityId: "1", label: "学术,期刊", subject: "哲学", degree: 1, weight: 1, year: 2026, communityId: 2, hop: 1 }
  ],
  edges: [
    { source: "subject:哲学", target: "expert:1", edgeType: "subject_expert", edgeLabel: "学科专家", weight: 1, confidence: 1 },
    { source: "expert:1", target: "journal:1", edgeType: "publishes", edgeLabel: "投稿,\"证据\"", weight: 0.8, confidence: 0.9 }
  ],
  clusters: [],
  stats: { returned: 3, truncated: false }
};

function graphRagResult(query: string) {
  if (query.includes("zzzz")) {
    return {
      available: false,
      mode: "local",
      graphVersion: VERSION,
      evidence: [],
      citations: [],
      reason: "no_relevant_graph_evidence",
      metrics: { seedCount: 0, nodeCount: 0, edgeCount: 0, communityCount: 0, contextChars: 0 }
    };
  }
  return {
    available: true,
    mode: "local",
    graphVersion: VERSION,
    evidence: [{
      kind: "edge",
      title: "=HYPERLINK(\"https://invalid.example\")",
      text: "专家与期刊存在投稿,\"证据\"关系。",
      sourceKeys: ["expert:1", "journal:1"],
      relation: "投稿关系",
      confidence: 0.9
    }],
    citations: [{ title: "测试专家" }],
    reason: "ok",
    metrics: { seedCount: 1, nodeCount: 2, edgeCount: 1, communityCount: 0, contextChars: 42 }
  };
}

function queryFromRequest(route: Route): string {
  try {
    const raw = new URL(route.request().url()).searchParams.get("input");
    if (!raw) return "";
    const input = JSON.parse(raw) as Record<string, { json?: { query?: string } }>;
    return Object.values(input)[0]?.json?.query ?? "";
  } catch {
    return "";
  }
}

async function mockGraphApi(page: Page, ready = true) {
  let ragRequestCount = 0;
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedurePath = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length));
    const procedures = procedurePath.split(",");
    // 生产构建会把同一渲染周期的鉴权与 Graph 查询合并成一个 tRPC batch；
    // 只接受“纯 graph batch”会让 Graph 请求漏到真实生产库，造成测试假阴性。
    if (!procedures.some((procedure) => procedure.startsWith("graph."))) {
      await route.continue();
      return;
    }
    const dataFor = (procedure: string, index: number) => {
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return null;
      if (procedure === "notifications.listMine") return [];
      if (procedure === "graph.overview") return ready ? overviewReady : { ...overviewReady, version: null, ready: false, nodeCount: 0, edgeCount: 0, communityCount: 0, nodesByType: {} };
      if (procedure === "graph.communities") return ready ? communities : { version: null, items: [] };
      if (procedure === "graph.neighborhood") return ready ? neighborhood : { version: null, nodes: [], edges: [], clusters: [], stats: { returned: 0, truncated: false } };
      if (procedure === "graph.declareExport") {
        const input = JSON.parse(route.request().postData() ?? "{}")[index];
        return { recorded: true, semantics: "client_export_intent", contentVerified: false, graphVersion: input.graphVersion };
      }
      if (procedure === "graph.ragSearch") {
        ragRequestCount += 1;
        const query = queryFromRequest(route);
        return graphRagResult(query || (ragRequestCount > 1 ? "zzzz-no-evidence" : "mock-query"));
      }
      return null;
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(procedures.map((procedure, index) => ({ result: { data: dataFor(procedure, index) } })))
    });
  });
}

async function downloadText(page: Page, buttonName: string) {
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: buttonName }).click();
  const download = await pending;
  const path = await download.path();
  expect(path).toBeTruthy();
  return { filename: download.suggestedFilename(), text: await readFile(path!, "utf8") };
}

async function expectNoPublicGraphImplementationLabels(page: Page) {
  const content = await page.locator("main").innerText();
  expect(content).not.toMatch(/active\s*(?:图谱|版本)|图谱版本\s*v\d+|(?:Local|Global)\s+Search\s*·\s*v\d+/i);
}

test("桌面首屏以主图为核心，低频工具位于主图之后且不暴露内部版本", async ({ page }, testInfo) => {
  await mockGraphApi(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/graph?subject=哲学");

  const canvas = page.getByRole("img", { name: /知识图谱画布/ });
  await expect(canvas).toBeVisible();
  const canvasBox = await canvas.boundingBox();
  expect(canvasBox).not.toBeNull();
  expect(canvasBox!.y, "主图应在首屏上半区开始").toBeLessThan(360);
  expect(canvasBox!.width, "主图应获得桌面内容区的大部分宽度").toBeGreaterThan(820);
  expect(canvasBox!.height, "主图应成为首屏最大的可视区域").toBeGreaterThan(500);

  const canvasBottom = canvasBox!.y + canvasBox!.height;
  for (const panel of [
    page.getByLabel("图谱筛选"),
    page.getByLabel("关联证据检索"),
    page.getByLabel("图谱视图与证据导出")
  ]) {
    const box = await panel.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y, "筛选、证据检索和保存导出应排在主图之后").toBeGreaterThanOrEqual(canvasBottom - 1);
  }
  expect(await page.evaluate(() => {
    const canvas = document.querySelector(".graph-canvas-wrap");
    const filters = document.querySelector(".graph-controls");
    const evidence = document.querySelector(".graph-rag-panel");
    const workspace = document.querySelector(".graph-portability-panel");
    if (!canvas || !filters || !evidence || !workspace) return false;
    const follows = (first: Element, second: Element) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
    return follows(canvas, filters) && follows(filters, evidence) && follows(evidence, workspace);
  }), "DOM 顺序也必须与画布→筛选→证据→保存导出的视觉顺序一致").toBe(true);
  await expectNoPublicGraphImplementationLabels(page);
  await page.screenshot({ path: testInfo.outputPath("graph-desktop-primary-canvas.png"), fullPage: true });
});

test("390px 主图优先且所有移动端工具无横向溢出", async ({ page }, testInfo) => {
  await mockGraphApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/graph?subject=哲学");

  const canvas = page.getByRole("img", { name: /知识图谱画布/ });
  await expect(canvas).toBeVisible();
  const canvasBox = await canvas.boundingBox();
  expect(canvasBox).not.toBeNull();
  expect(canvasBox!.y, "移动端不应先堆叠低频工具再显示主图").toBeLessThan(390);
  expect(canvasBox!.height, "移动端主图要保留可探索的纵向空间").toBeGreaterThanOrEqual(400);

  const canvasBottom = canvasBox!.y + canvasBox!.height;
  for (const panel of [
    page.getByLabel("图谱筛选"),
    page.getByLabel("关联证据检索"),
    page.getByLabel("图谱视图与证据导出")
  ]) {
    const box = await panel.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(canvasBottom - 1);
  }

  const geometry = await page.evaluate(() => {
    const viewport = document.documentElement.clientWidth;
    const overflow = [...document.querySelectorAll<HTMLElement>("main *")]
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter(({ rect }) => rect.width > viewport + 1 || rect.right > viewport + 1 || rect.left < -1)
      .map(({ element, rect }) => ({
        tag: element.tagName,
        className: String(element.className).slice(0, 100),
        width: Math.round(rect.width),
        left: Math.round(rect.left),
        right: Math.round(rect.right)
      }));
    const smallControls = [...document.querySelectorAll<HTMLElement>(".graph-workbench button, .graph-workbench input:not([type='checkbox'])")]
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter(({ element, rect }) => !element.hasAttribute("disabled") && rect.width > 0 && rect.height > 0 && rect.height < 44)
      .map(({ element, rect }) => ({ label: element.getAttribute("aria-label") || element.textContent?.trim() || element.tagName, height: Math.round(rect.height) }));
    return { viewport, scrollWidth: document.documentElement.scrollWidth, overflow, smallControls };
  });
  expect(geometry.scrollWidth).toBe(geometry.viewport);
  expect(geometry.overflow).toEqual([]);
  expect(geometry.smallControls).toEqual([]);
  await expectNoPublicGraphImplementationLabels(page);
  await page.screenshot({ path: testInfo.outputPath("graph-mobile-primary-canvas.png"), fullPage: true });
});

test("命名视图保存后刷新恢复、可删除，并导出当前可见子图 JSON/关系 CSV", async ({ page }) => {
  await mockGraphApi(page);
  await page.goto("/graph?subject=哲学");

  const workspace = page.getByLabel("图谱视图与证据导出");
  await expect(workspace.getByRole("button", { name: "保存当前视图" })).toBeEnabled();
  await page.getByRole("button", { name: "3 跳" }).click();
  await page.locator('.graph-field input[type="range"]').fill("2");
  await page.locator(".graph-types label").filter({ hasText: "活动" }).getByRole("checkbox").uncheck();
  await page.getByRole("button", { name: "按类型" }).click();
  await page.getByRole("button", { name: "全局" }).click();
  await page.locator('.graph-community-list button[data-community-id="1"]').click();

  const viewName = '=SUM(1,2),"视图"';
  await workspace.getByLabel("视图名称").fill(viewName);
  await workspace.getByRole("button", { name: "保存当前视图" }).click();
  await expect(workspace.getByRole("status")).toContainText(`已保存本机视图「${viewName}」`);
  await expect(page).toHaveURL(/view=/);

  const graphJson = await downloadText(page, "导出子图 JSON");
  expect(graphJson.filename).toBe("knowledge-graph-visible-subgraph.json");
  const graphPayload = JSON.parse(graphJson.text) as {
    kind: string;
    graphVersion: number;
    savedViewName: string;
    view: { center: { type: string; id: string }; depth: number; minDegree: number; colorMode: string; ragMode: string; activeTypes: string[]; hiddenCommunities: number[] };
    counts: { nodes: number; edges: number };
    nodes: Array<{ position: { x: number; y: number } | null }>;
  };
  expect(graphPayload.kind).toBe("visible-subgraph");
  expect(graphPayload.graphVersion).toBe(VERSION);
  expect(graphPayload.savedViewName).toBe(viewName);
  expect(graphPayload.view).toMatchObject({ center: { type: "subject", id: "哲学" }, depth: 3, minDegree: 2, colorMode: "type", ragMode: "global", hiddenCommunities: [1] });
  expect(graphPayload.view.activeTypes).not.toContain("event");
  expect(graphPayload.counts).toEqual({ nodes: 3, edges: 2 });
  expect(graphPayload.nodes.every((node) => node.position !== null)).toBe(true);

  const relationCsv = await downloadText(page, "导出关系 CSV");
  expect(relationCsv.filename).toBe("knowledge-graph-visible-relations.csv");
  expect(relationCsv.text.startsWith("\uFEFF")).toBe(true);
  expect(relationCsv.text).toContain('"view_name","source_key","source_label"');
  expect(relationCsv.text).toContain('"\'=SUM(1,2),""视图"""');
  expect(relationCsv.text).toContain('"\'=SUM(1,2)""测试"');
  expect(relationCsv.text).toContain('"投稿,""证据"""');

  await page.reload();
  await expect(workspace.getByRole("status")).toContainText(`已从本机恢复视图「${viewName}」`);
  await expect(page.getByRole("button", { name: "3 跳" })).toHaveClass(/active/);
  await expect(page.locator('.graph-field input[type="range"]')).toHaveValue("2");
  await expect(page.locator(".graph-types label").filter({ hasText: "活动" }).getByRole("checkbox")).not.toBeChecked();
  await expect(page.getByRole("button", { name: "按类型" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "全局" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('.graph-community-list button[data-community-id="1"]')).toHaveAttribute("aria-pressed", "false");

  await page.getByRole("button", { name: "1 跳" }).click();
  await page.getByRole("button", { name: "按社区" }).click();
  await expect(workspace.locator(".graph-saved-view-list article")).toContainText("已修改");
  const dirtyGraphJson = await downloadText(page, "导出子图 JSON");
  expect((JSON.parse(dirtyGraphJson.text) as { savedViewName: string | null }).savedViewName).toBeNull();
  await workspace.getByRole("button", { name: `加载视图：${viewName}` }).click();
  await expect(workspace.getByRole("status")).toContainText(`已加载本机视图「${viewName}」`);
  await expect(page.getByRole("button", { name: "3 跳" })).toHaveClass(/active/);
  await expect(page.getByRole("button", { name: "按类型" })).toHaveAttribute("aria-pressed", "true");

  await workspace.getByRole("button", { name: `删除视图：${viewName}` }).click();
  await expect(workspace).toContainText("尚未保存视图");
  await expect(workspace.getByRole("status")).toContainText(`已从本机删除视图「${viewName}」`);
  await expect(page).not.toHaveURL(/view=/);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("library-subject-agent-graph-views-v1") ?? "[]").length)).toBe(0);
});

test("关联证据 JSON/CSV 只导出当前命中结果并阻止公式注入", async ({ page }) => {
  await mockGraphApi(page);
  await page.goto("/graph?subject=哲学");
  const panel = page.getByLabel("关联证据检索");
  const workspace = page.getByLabel("图谱视图与证据导出");
  const query = '=SUM(1,2),"研究"';

  await panel.getByPlaceholder(/哲学领域/).fill(query);
  await panel.getByRole("button", { name: "局部" }).click();
  await panel.getByRole("button", { name: "检索证据" }).click();
  await expect(panel.getByText("已找到 1 条图谱证据")).toBeVisible();
  await expect(workspace.getByRole("button", { name: "导出证据 JSON" })).toBeEnabled();

  const evidenceJson = await downloadText(page, "导出证据 JSON");
  expect(evidenceJson.filename).toBe("knowledge-graph-search-evidence.json");
  const evidencePayload = JSON.parse(evidenceJson.text) as { kind: string; graphVersion: number; query: string; evidence: Array<{ title: string }> };
  expect(evidencePayload).toMatchObject({ kind: "graphrag-evidence", graphVersion: VERSION, query });
  expect(evidencePayload.evidence).toHaveLength(1);
  expect(evidencePayload.evidence[0]?.title).toContain("=HYPERLINK");

  const evidenceCsv = await downloadText(page, "导出证据 CSV");
  expect(evidenceCsv.filename).toBe("knowledge-graph-search-evidence.csv");
  expect(evidenceCsv.text.startsWith("\uFEFF")).toBe(true);
  expect(evidenceCsv.text).toContain('"\'=SUM(1,2),""研究"""');
  expect(evidenceCsv.text).toContain('"\'=HYPERLINK(""https://invalid.example"")"');
  expect(evidenceCsv.text).toContain('"专家与期刊存在投稿,""证据""关系。"');

  await panel.getByPlaceholder(/哲学领域/).fill("zzzz-no-evidence");
  await panel.getByRole("button", { name: "检索证据" }).click();
  await expect(panel.getByText("没有找到相关图谱证据")).toBeVisible();
  await expect(workspace.getByRole("button", { name: "导出证据 JSON" })).toBeDisabled();
  await expect(workspace.getByRole("button", { name: "导出证据 CSV" })).toBeDisabled();
  await expect(workspace).toContainText("本次检索没有命中证据，证据导出已禁用，不会生成空文件");
});

test("图谱数据未就绪时所有相关操作禁用且移动端无横向溢出", async ({ page }, testInfo) => {
  await mockGraphApi(page, false);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/graph?subject=哲学");
  const workspace = page.getByLabel("图谱视图与证据导出");

  await expect(page.getByText(/知识关系数据暂未就绪/)).toBeVisible();
  await expect(workspace.getByLabel("视图名称")).toBeDisabled();
  await expect(workspace.getByRole("button", { name: "保存当前视图" })).toBeDisabled();
  await expect(workspace.getByRole("button", { name: "导出子图 JSON" })).toBeDisabled();
  await expect(workspace.getByRole("button", { name: "导出关系 CSV" })).toBeDisabled();
  await expect(workspace.getByRole("button", { name: "导出证据 JSON" })).toBeDisabled();
  await expect(workspace.getByRole("button", { name: "导出证据 CSV" })).toBeDisabled();
  await expect(workspace).toContainText("当前没有可用的图谱数据，视图保存与子图导出已禁用");
  await expect(page.getByRole("button", { name: "检索证据", exact: true })).toBeDisabled();
  expect(await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }))).toEqual({ width: 390, viewport: 390 });
  for (const button of await workspace.locator("button").all()) {
    const box = await button.boundingBox();
    if (box) expect(box.height).toBeGreaterThanOrEqual(44);
  }
  await page.screenshot({ path: testInfo.outputPath("graph-portability-mobile.png"), fullPage: true });
});
