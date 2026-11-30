import { readFile } from "node:fs/promises";
import { expect, test, type Page, type Route } from "@playwright/test";

const stylesheetUrl = new URL("../src/styles/static-prototype.css", import.meta.url);
const summaryJobId = "77777777-7777-4777-8777-777777777777";
const chunkNodeId = "88888888-8888-4888-8888-888888888888";
const sectionNodeId = "99999999-9999-4999-8999-999999999999";
const documentNodeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const fixtureNow = "2026-08-27T04:00:00.000Z";

async function renderSummaryTree(page: import("@playwright/test").Page, width: number) {
  const css = await readFile(stylesheetUrl, "utf8");
  await page.setViewportSize({ width, height: 844 });
  await page.setContent(`
    <style>${css}</style>
    <main id="app">
      <section class="container page-content py-10" data-route-shell>
        <section class="research-summary-panel mt-5 rounded-xl border border-indigo-100 bg-indigo-50/40 p-4" aria-labelledby="research-summary-title">
          <div class="mt-4 grid gap-4 xl:grid-cols-[250px_minmax(0,1fr)]">
            <div class="min-w-0 rounded-xl border border-slate-200 bg-white p-4" aria-live="polite">
              <ol class="research-summary-tree mt-4 list-none space-y-3 pl-0" aria-label="摘要树">
                <li class="research-summary-node rounded-xl border border-indigo-200 bg-indigo-50/50 p-3">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <b class="text-xs text-indigo-800">文档级终稿</b>
                    <span class="text-[11px] text-slate-500">覆盖 100% · deepseek-v4-flash</span>
                  </div>
                  <p class="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-700">该材料是项目入口说明，为不同角色提供对应文档指引，并说明内容不重复维护。</p>
                  <code class="block overflow-hidden text-ellipsis whitespace-nowrap rounded bg-slate-50 px-2 py-1 text-[10px] text-slate-400">output sha256:f7b223bffc28872c...</code>
                  <details class="mt-2" open><summary class="cursor-pointer text-xs text-indigo-700">逐字证据锚点（2）</summary></details>
                  <ol class="research-summary-children mt-3 grid list-none gap-2 pl-0 md:grid-cols-2">
                    <li class="research-summary-node rounded-xl border border-slate-200 bg-white p-3">
                      <b class="text-xs text-indigo-800">章节摘要 · 项目入口说明</b>
                      <p class="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-700">该材料是项目入口说明，为不同角色提供对应文档指引，并说明内容不重复维护。</p>
                      <code class="block overflow-hidden text-ellipsis whitespace-nowrap rounded bg-slate-50 px-2 py-1 text-[10px] text-slate-400">output sha256:8fe94529fe421778...</code>
                      <ol class="research-summary-children mt-3 grid list-none gap-2 pl-0">
                        <li class="research-summary-node rounded-xl border border-slate-200 bg-white p-3">
                          <b class="text-xs text-indigo-800">分片摘要 · 项目入口说明</b>
                          <p class="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-700">该材料是项目入口说明，为不同角色（首次了解、开发、非技术启动、交付上线）提供对应文档指引，并说明内容不重复维护。</p>
                          <code class="block overflow-hidden text-ellipsis whitespace-nowrap rounded bg-slate-50 px-2 py-1 text-[10px] text-slate-400">output sha256:4abc33284bf407e4...</code>
                        </li>
                      </ol>
                    </li>
                  </ol>
                </li>
              </ol>
            </div>
          </div>
        </section>
      </section>
    </main>
    <script>document.body.dataset.route = "research";</script>
  `);
}

async function overflowingElements(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const viewport = document.documentElement.clientWidth;
    return Array.from(document.querySelectorAll(".research-summary-panel, .research-summary-panel *"))
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return { tag: element.tagName, cls: String((element as HTMLElement).className).slice(0, 80), left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width) };
      })
      .filter((item) => item.right > viewport + 1 || item.left < -1 || item.width > viewport + 1);
  });
}

function procedureInput(route: Route, index: number): Record<string, unknown> {
  try {
    const request = route.request();
    const raw = request.method() === "GET" ? new URL(request.url()).searchParams.get("input") : request.postData();
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    let value: unknown = parsed[String(index)] ?? parsed;
    for (let depth = 0; depth < 3; depth += 1) {
      if (!value || typeof value !== "object" || !("json" in value)) break;
      value = (value as { json?: unknown }).json;
    }
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function installResearchRouteApi(page: Page) {
  let created = false;
  const job = {
    publicId: summaryJobId,
    projectId: 10,
    corpusSourceId: 30,
    status: "completed",
    phase: "finalize",
    version: 2,
    startedAt: fixtureNow,
    completedAt: fixtureNow,
    createdAt: fixtureNow,
    updatedAt: fixtureNow
  };
  const anchor = {
    anchorKey: "f".repeat(64),
    chunkPublicId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    quote: "世界动作模型联合建模环境变化与动作规划。",
    truncated: false,
    locator: { pageStart: 2, pageEnd: 2, sectionPath: ["技术演进"] },
    claimHint: "范式定义"
  };
  const chunk = {
    publicId: chunkNodeId,
    level: "chunk",
    ordinal: 0,
    summaryText: "分片摘要文本。",
    outputHash: "1".repeat(64),
    modelAlias: "research-summary-model",
    sectionPath: ["技术演进"],
    coverage: "1.00000",
    createdAt: fixtureNow,
    childNodePublicIds: [],
    anchors: [anchor]
  };
  const section = {
    publicId: sectionNodeId,
    level: "section",
    ordinal: 1,
    summaryText: "章节摘要文本。",
    outputHash: "2".repeat(64),
    modelAlias: "research-summary-model",
    sectionPath: ["技术演进"],
    coverage: "1.00000",
    createdAt: fixtureNow,
    childNodePublicIds: [chunkNodeId],
    anchors: [anchor]
  };
  const document = {
    publicId: documentNodeId,
    level: "document",
    ordinal: 2,
    summaryText: "文档级终稿文本。",
    outputHash: "3".repeat(64),
    modelAlias: "research-summary-model",
    sectionPath: [],
    coverage: "1.00000",
    createdAt: fixtureNow,
    childNodePublicIds: [sectionNodeId],
    anchors: [anchor]
  };

  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900001", name: "摘要移动端测试用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "summary-mobile-ui-token");
  });
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedures = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length)).split(",");
    const data = procedures.map((procedure, index) => {
      const input = procedureInput(route, index);
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return { id: 900001, name: "摘要移动端测试用户", role: "user" };
      if (procedure === "researchProjects.byId") return { id: 10, title: "摘要移动端项目", description: "真实路由触屏布局验收", status: "active", role: "owner", version: 1 };
      if (procedure === "researchSources.list") return { items: [] };
      if (procedure === "researchCorpora.list") return { items: [{ id: 20, name: "核心文献集", status: "active" }] };
      if (procedure === "researchCorpora.ingestions.list") return { items: [] };
      if (procedure === "researchCorpora.sources.list") return { items: [{
        id: 30,
        publicId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        corpusId: 20,
        sourceId: 1,
        snapshotId: 1,
        objectId: 1,
        editionLabel: null,
        ordinal: 0,
        status: "ready",
        version: 1,
        revokedAt: null,
        createdAt: fixtureNow,
        updatedAt: fixtureNow,
        originalFilename: "World-Action-Model.md",
        mediaType: "text/markdown",
        byteSize: 4096,
        objectRevokedAt: null,
        objectDeletedAt: null
      }] };
      if (procedure === "researchManuscripts.list") return { items: [] };
      if (procedure === "researchSummaries.list") return {
        items: created ? [job] : [],
        processing: { enabled: true, confirmationRequired: true, modelAlias: "research-summary-model" }
      };
      if (procedure === "researchSummaries.create") {
        expect(input).toMatchObject({ projectId: 10, corpusSourceId: 30, confirmExternalProcessing: true });
        created = true;
        return { item: job, idempotent: false, reused: false };
      }
      if (procedure === "researchSummaries.byId") {
        return { item: job, summary: { nodes: [chunk, section, document], documents: [document] } };
      }
      return null;
    });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(data.map((item) => ({ result: { data: item } })))
    });
  });
}

async function expectNoSummaryOverflow(page: Page, width: number) {
  await expect.poll(() => page.evaluate(() => ({
    innerWidth: window.innerWidth,
    clientWidth: document.documentElement.clientWidth,
    visualWidth: window.visualViewport?.width ?? null,
    scrollWidth: Math.max(
      document.documentElement.scrollWidth,
      document.body.scrollWidth
    )
  }))).toEqual({ innerWidth: width, clientWidth: width, visualWidth: width, scrollWidth: width });
  expect(await overflowingElements(page), `${width}px 摘要面板及子元素均应位于视口内`).toEqual([]);
}

test("研究摘要树在网页窄屏与移动端触屏均不横向溢出", async ({ page }) => {
  for (const width of [760, 390]) {
    await renderSummaryTree(page, width);
    await expect.poll(() => page.evaluate(() => document.scrollingElement?.scrollWidth ?? document.documentElement.scrollWidth)).toBe(width);
    expect(await overflowingElements(page), `${width}px 摘要树元素均应位于视口内`).toEqual([]);
  }
});

test.describe("真实研究路由触屏回归", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2
  });

  test("320/390/412/560px 可建立摘要、展开证据锚点且无横向溢出", async ({ page }) => {
    await installResearchRouteApi(page);
    await page.goto("/research/10");

    expect(await page.evaluate(() => navigator.maxTouchPoints)).toBeGreaterThan(0);
    await expect(page).toHaveURL(/\/research\/10$/);
    await expect(page.getByRole("heading", { name: "摘要移动端项目" })).toBeVisible();

    const corpus = page.getByRole("region", { name: "长文献语料库" });
    const summaries = corpus.getByRole("region", { name: "分层文献摘要" });
    await summaries.getByRole("button", { name: "摘要：World-Action-Model.md" }).click();
    await page.getByRole("alertdialog", { name: "允许外部模型处理文献正文" })
      .getByRole("button", { name: "允许本次发送并建立摘要" }).click();

    const tree = summaries.getByLabel("摘要树");
    await expect(tree).toContainText("文档级终稿文本");
    await expect(tree).toContainText("章节摘要文本");
    await expect(tree).toContainText("分片摘要文本");

    const evidenceToggle = tree.getByText("逐字证据锚点（1）").first();
    const evidenceQuote = tree.getByText("“世界动作模型联合建模环境变化与动作规划。”").first();
    await expect(evidenceQuote).toBeHidden();
    await evidenceToggle.click();
    await expect(evidenceQuote).toBeVisible();
    for (const width of [390, 320, 412, 560]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(evidenceQuote).toBeVisible();
      await expectNoSummaryOverflow(page, width);
    }
  });
});
