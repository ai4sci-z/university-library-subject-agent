import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Page, type Route } from "@playwright/test";

test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });
test.beforeEach(async ({ context }) => {
  await context.route((url) => !["127.0.0.1", "localhost"].includes(url.hostname), (route) => route.abort());
});

const node = (key: string, label: string) => ({ key, nodeType: key.split(":")[0], entityId: key.split(":")[1],
  label, subject: "哲学", degree: 2, weight: 1, year: null, communityId: null, hop: 1 });
const relation = { source: "subject:哲学", target: "expert:1", edgeType: "belongs_to", edgeLabel: "属于", weight: 1, confidence: 1 };
const overview = (version: number) => ({ version, ready: true, nodeCount: 20, edgeCount: 20, communityCount: 0, nodesByType: { subject: 1, expert: 19 } });
const neighborhood = (version: number) => ({ version, nodes: [node("subject:哲学", "哲学"), node("expert:1", "PRIVATE_TITLE")],
  edges: [relation], clusters: [{ key: "cluster:expert:1", parentKey: "subject:哲学", nodeType: "expert", count: 18 }], stats: { returned: 2, truncated: false } });
const evidence = (version: number) => ({ available: true, mode: "local", graphVersion: version,
  evidence: [{ kind: "edge", title: "PRIVATE_EVIDENCE_TITLE", text: "PRIVATE_EVIDENCE_BODY", sourceKeys: ["subject:哲学", "expert:1"], confidence: 1 }],
  citations: [], reason: "ok", metrics: { seedCount: 1, nodeCount: 2, edgeCount: 1, communityCount: 0, contextChars: 80 } });
const receipt = (version: number) => ({ recorded: true, semantics: "client_export_intent", contentVerified: false, graphVersion: version });
const error = (code = "INTERNAL_SERVER_ERROR") => ({ error: { message: "导出服务不可用", code: -32603, data: { code, httpStatus: code === "CONFLICT" ? 409 : 500 } } });

type Reply = { result: { data: unknown } } | ReturnType<typeof error>;
type Hook = (path: string, input: Record<string, unknown>) => Promise<Reply | undefined>;
function inputs(route: Route) {
  return JSON.parse(new URL(route.request().url()).searchParams.get("input") ?? route.request().postData() ?? "{}");
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture(page: Page, hook?: Hook) {
  const declarations: Record<string, unknown>[] = [];
  const downloads: string[] = [];
  page.on("download", (download) => downloads.push(download.suggestedFilename()));
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const paths = decodeURIComponent(url.pathname.split("/trpc/")[1]!).split(",");
    const requestInputs = inputs(route);
    const replies: Reply[] = [];
    for (const [index, path] of paths.entries()) {
      const input = requestInputs[index] ?? {};
      if (path === "graph.declareExport") declarations.push(input);
      const custom = await hook?.(path, input);
      if (custom) { replies.push(custom); continue; }
      const data = path === "graph.overview" ? overview(7)
        : path === "graph.neighborhood" ? neighborhood(7)
        : path === "graph.communities" ? { version: 7, items: [] }
        : path === "graph.ragSearch" ? evidence(7)
        : path === "graph.declareExport" ? receipt(Number(input.graphVersion))
        : path === "graph.expandCluster" ? { version: 7, nodes: [node("expert:2", "EXPANDED")], edges: [{ ...relation, target: "expert:2" }], remaining: 0 }
        : path === "graph.searchNodes" ? { items: [node("subject:文学", "文学")] }
        : path === "graph.nodeDetail" ? null
        : path === "auth.oauthMe" ? { user: null } : null;
      replies.push({ result: { data } });
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(replies) });
  });
  await page.goto("/graph?subject=哲学");
  await expect(page.getByRole("button", { name: "导出子图 JSON", exact: true })).toBeVisible();
  return { declarations, downloads };
}

async function download(page: Page, name: string) {
  await expect(page.getByRole("button", { name, exact: true })).toBeEnabled();
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name, exact: true }).click();
  const artifact = await pending;
  return readFile((await artifact.path())!);
}

test("anonymous four-format exports declare only bounded metadata; SHA256 matches each downloaded file", async ({ page }) => {
  const { declarations } = await fixture(page);
  const files = [await download(page, "导出子图 JSON"), await download(page, "导出关系 CSV")];
  await page.getByPlaceholder(/哲学领域/).fill("PRIVATE_QUERY");
  await page.getByRole("button", { name: "检索证据", exact: true }).click();
  files.push(await download(page, "导出证据 JSON"), await download(page, "导出证据 CSV"));
  expect(declarations).toHaveLength(4);
  expect(declarations.map((input) => [input.kind, input.format])).toEqual([
    ["visible-subgraph", "json"], ["visible-relations", "csv"], ["search-evidence", "json"], ["search-evidence", "csv"]
  ]);
  for (const [index, input] of declarations.entries()) {
    expect(Object.keys(input).sort()).toEqual(["digestUnavailable", "edgeCount", "evidenceCount", "format", "graphVersion", "kind", "nodeCount", "sha256"]);
    expect(input.sha256).toBe(createHash("sha256").update(files[index]!).digest("hex"));
    expect(input.digestUnavailable).toBe(false);
    expect(input.graphVersion).toBe(7);
    expect(JSON.stringify(input)).not.toContain("PRIVATE");
  }
});

test("HTTP without Web Crypto still declares missing digest before downloading", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, "crypto", { configurable: true, value: {} }));
  const { declarations } = await fixture(page);
  await download(page, "导出子图 JSON");
  expect(declarations).toHaveLength(1);
  expect(declarations[0]).toMatchObject({ sha256: null, digestUnavailable: true });
});

for (const code of ["INTERNAL_SERVER_ERROR", "CONFLICT"]) {
  test(`audit ${code} prevents download and supports explicit reload/retry`, async ({ page }) => {
    let reject = true;
    const { downloads, declarations } = await fixture(page, async (path) => path === "graph.declareExport" && reject ? error(code) : undefined);
    await page.getByRole("button", { name: "导出子图 JSON", exact: true }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    expect(downloads).toHaveLength(0);
    reject = false;
    await page.getByRole("button", { name: "重新加载", exact: true }).click();
    await download(page, "导出子图 JSON");
    expect(declarations).toHaveLength(2);
    expect(downloads).toHaveLength(1);
  });
}

test("overview/subgraph version mismatch disables all exports until coherent reload", async ({ page }) => {
  let version = 7;
  const { declarations } = await fixture(page, async (path) => path === "graph.overview" ? { result: { data: overview(version) } }
    : path === "graph.neighborhood" ? { result: { data: neighborhood(8) } } : undefined);
  await expect(page.getByRole("alert")).toContainText("图谱版本不一致");
  await expect(page.getByRole("button", { name: "导出子图 JSON", exact: true })).toBeDisabled();
  version = 8;
  await page.getByRole("button", { name: "重新加载", exact: true }).click();
  const bytes = await download(page, "导出子图 JSON");
  expect(JSON.parse(bytes.toString()).graphVersion).toBe(8);
  expect(declarations[0]!.graphVersion).toBe(8);
});

test("center switch while audit is pending cancels download and prevents double declaration", async ({ page }) => {
  const gate = deferred();
  const { declarations, downloads } = await fixture(page, async (path) => {
    if (path === "graph.declareExport") { await gate.promise; return { result: { data: receipt(7) } }; }
  });
  const button = page.getByRole("button", { name: "导出子图 JSON", exact: true });
  await button.click();
  await expect(button).toBeDisabled();
  await expect.poll(() => declarations.length).toBe(1);
  await page.getByPlaceholder("搜索实体：专家 / 期刊 / 方向…").fill("文学");
  await page.locator(".graph-search-results button").click();
  gate.resolve();
  await expect(page.getByRole("status")).toContainText("本次未下载");
  expect(downloads).toHaveLength(0);
});

test("expansion with wrong version is rejected and cannot be exported", async ({ page }) => {
  const gate = deferred();
  let requested = false;
  const { declarations } = await fixture(page, async (path) => {
    if (path === "graph.expandCluster") {
      requested = true; await gate.promise;
      return { result: { data: { version: 8, nodes: [node("expert:99", "STALE_EXPANSION")], edges: [], remaining: 0 } } };
    }
  });
  await page.locator(".graph-cluster").first().click();
  await expect.poll(() => requested).toBe(true);
  await expect(page.getByRole("button", { name: "导出子图 JSON", exact: true })).toBeDisabled();
  gate.resolve();
  await expect(page.getByRole("alert")).toContainText("图谱已变化");
  expect(declarations).toHaveLength(0);
  await expect(page.locator(".graph-node").filter({ hasText: "STALE_EXPANSION" })).toHaveCount(0);
});

test("evidence from a new graph version requires reload instead of silently exporting an old view", async ({ page }) => {
  const { declarations, downloads } = await fixture(page, async (path) => path === "graph.ragSearch" ? { result: { data: evidence(8) } } : undefined);
  await page.getByPlaceholder(/哲学领域/).fill("PRIVATE_QUERY");
  await page.getByRole("button", { name: "检索证据", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "图谱版本已变化" })).toBeVisible();
  await expect(page.getByRole("button", { name: "重新加载", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "导出证据 JSON", exact: true })).toBeDisabled();
  expect(declarations).toHaveLength(0);
  expect(downloads).toHaveLength(0);
});

test("late cluster response from the old center is discarded even when its version still matches", async ({ page }) => {
  const gate = deferred();
  let requested = false;
  await fixture(page, async (path) => {
    if (path === "graph.expandCluster") {
      requested = true; await gate.promise;
      return { result: { data: { version: 7, nodes: [node("expert:99", "STALE_EXPANSION")], edges: [], remaining: 0 } } };
    }
  });
  await page.locator(".graph-cluster").first().click();
  await expect.poll(() => requested).toBe(true);
  await page.getByPlaceholder("搜索实体：专家 / 期刊 / 方向…").fill("文学");
  await page.locator(".graph-search-results button").click();
  const response = page.waitForResponse((reply) => reply.url().includes("graph.expandCluster"));
  gate.resolve(); await response;
  const bytes = await download(page, "导出子图 JSON");
  expect(bytes.toString()).not.toContain("STALE_EXPANSION");
});

for (const failedProcedure of ["graph.overview", "graph.neighborhood"]) {
  test(`background ${failedProcedure} refresh and failure disable cached graph exports and reads`, async ({ page }) => {
    await page.clock.install();
    const gate = deferred();
    let fail = false;
    let refreshing = false;
    const { declarations, downloads } = await fixture(page, async (path) => {
      if (path === failedProcedure && fail) { refreshing = true; await gate.promise; return error(); }
    });
    await expect(page.getByRole("button", { name: "导出子图 JSON", exact: true })).toBeEnabled();
    await page.getByPlaceholder(/哲学领域/).fill("PRIVATE_QUERY");
    await page.getByRole("button", { name: "检索证据", exact: true }).click();
    await expect(page.getByRole("button", { name: "导出证据 JSON", exact: true })).toBeEnabled();
    fail = true;
    await page.clock.fastForward(61_000);
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await expect.poll(() => refreshing).toBe(true);
    await expect(page.getByRole("button", { name: "导出子图 JSON", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "检索证据", exact: true })).toBeDisabled();
    await expect(page.locator(".graph-cluster").first()).toHaveAttribute("aria-disabled", "true");
    gate.resolve();
    // Queries use the application's retry policy; advance only fixture timers, never wall-clock sleeps.
    for (let attempt = 0; attempt < 5; attempt++) { await page.clock.runFor(8_000); }
    await expect(page.locator(".graph-state").filter({ hasText: /加载失败/ })).toBeVisible();
    for (const name of ["导出子图 JSON", "导出关系 CSV", "导出证据 JSON", "导出证据 CSV"]) {
      await expect(page.getByRole("button", { name, exact: true })).toBeDisabled();
    }
    expect(declarations).toHaveLength(0);
    expect(downloads).toHaveLength(0);
  });
}

test("accepted expansion is cleared on parameter refresh and late evidence is discarded on center switch", async ({ page }) => {
  const gate = deferred();
  let ragRequested = false;
  await fixture(page, async (path) => {
    if (path === "graph.ragSearch") { ragRequested = true; await gate.promise; return { result: { data: evidence(7) } }; }
  });
  await page.locator(".graph-cluster").first().click();
  await expect(page.locator(".graph-node").filter({ hasText: "EXPANDED" })).toHaveCount(1);
  await page.getByRole("button", { name: "1 跳", exact: true }).click();
  await expect(page.locator(".graph-node").filter({ hasText: "EXPANDED" })).toHaveCount(0);
  await page.getByPlaceholder(/哲学领域/).fill("PRIVATE_QUERY");
  await page.getByRole("button", { name: "检索证据", exact: true }).click();
  await expect.poll(() => ragRequested).toBe(true);
  await page.getByPlaceholder("搜索实体：专家 / 期刊 / 方向…").fill("文学");
  await page.locator(".graph-search-results button").click();
  const response = page.waitForResponse((reply) => reply.url().includes("graph.ragSearch"));
  gate.resolve(); await response;
  await expect(page.getByRole("button", { name: "导出证据 JSON", exact: true })).toBeDisabled();
  await expect(page.getByText("PRIVATE_EVIDENCE_TITLE", { exact: true })).toHaveCount(0);
});

test("retrieval mode and display filters preserve fetched expansion and selection", async ({ page }) => {
  await fixture(page);
  await page.locator(".graph-cluster").first().click();
  const expanded = page.locator(".graph-node").filter({ hasText: "EXPANDED" });
  await expect(expanded).toHaveCount(1);
  await expanded.click();
  await expect(page.locator(".graph-detail-card h3")).toHaveText("EXPANDED");
  await page.getByRole("button", { name: "全局", exact: true }).click();
  await expect(expanded).toHaveCount(1);
  await expect(page.locator(".graph-detail-card h3")).toHaveText("EXPANDED");
  await page.getByRole("checkbox", { name: "专家" }).uncheck();
  await expect(expanded).toHaveCount(0);
  await page.getByRole("checkbox", { name: "专家" }).check();
  await expect(expanded).toHaveCount(1);
  const bytes = await download(page, "导出子图 JSON");
  expect(JSON.parse(bytes.toString()).nodes.some((item: { key: string }) => item.key === "expert:2")).toBe(true);
});

test("global evidence exports stay available with an empty visible neighborhood", async ({ page }) => {
  const { declarations } = await fixture(page, async (path) => path === "graph.neighborhood"
    ? { result: { data: { ...neighborhood(7), nodes: [], edges: [], clusters: [] } } } : undefined);
  await page.getByRole("button", { name: "全局", exact: true }).click();
  await page.getByPlaceholder(/哲学领域/).fill("PRIVATE_QUERY");
  await page.getByRole("button", { name: "检索证据", exact: true }).click();
  await expect(page.getByRole("button", { name: "导出子图 JSON", exact: true })).toBeDisabled();
  await download(page, "导出证据 JSON");
  await download(page, "导出证据 CSV");
  expect(declarations.map((input) => input.kind)).toEqual(["search-evidence", "search-evidence"]);
  await expect(page.getByText("本次检索没有命中证据，证据导出已禁用，不会生成空文件。", { exact: true })).toHaveCount(0);
});
