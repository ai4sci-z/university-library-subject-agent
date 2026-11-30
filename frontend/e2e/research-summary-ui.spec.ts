import { expect, test, type Page, type Route } from "@playwright/test";

const JOB_ID = "77777777-7777-4777-8777-777777777777";
const CHUNK_NODE_ID = "88888888-8888-4888-8888-888888888888";
const SECTION_NODE_ID = "99999999-9999-4999-8999-999999999999";
const DOCUMENT_NODE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const now = "2026-08-10T08:00:00.000Z";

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

async function installSummaryUiApi(page: Page) {
  let created = false;
  const job = {
    publicId: JOB_ID, projectId: 10, corpusSourceId: 30, status: "completed", phase: "finalize", version: 2,
    startedAt: now, completedAt: now, createdAt: now, updatedAt: now
  };
  const anchor = {
    anchorKey: "f".repeat(64), chunkPublicId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    quote: "世界动作模型联合建模环境变化与动作规划。", truncated: false,
    locator: { pageStart: 2, pageEnd: 2, sectionPath: ["技术演进"] }, claimHint: "范式定义"
  };
  const chunk = {
    publicId: CHUNK_NODE_ID, level: "chunk", ordinal: 0, summaryText: "分片摘要文本。", outputHash: "1".repeat(64),
    modelAlias: "research-summary-model", sectionPath: ["技术演进"], coverage: "1.00000", createdAt: now,
    childNodePublicIds: [], anchors: [anchor]
  };
  const section = {
    publicId: SECTION_NODE_ID, level: "section", ordinal: 1, summaryText: "章节摘要文本。", outputHash: "2".repeat(64),
    modelAlias: "research-summary-model", sectionPath: ["技术演进"], coverage: "1.00000", createdAt: now,
    childNodePublicIds: [CHUNK_NODE_ID], anchors: [anchor]
  };
  const document = {
    publicId: DOCUMENT_NODE_ID, level: "document", ordinal: 2, summaryText: "文档级终稿文本。", outputHash: "3".repeat(64),
    modelAlias: "research-summary-model", sectionPath: [], coverage: "1.00000", createdAt: now,
    childNodePublicIds: [SECTION_NODE_ID], anchors: [anchor]
  };

  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900001", name: "摘要测试用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "summary-ui-token");
  });
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedures = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length)).split(",");
    const data = procedures.map((procedure, index) => {
      const input = procedureInput(route, index);
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return { id: 900001, name: "摘要测试用户", role: "user" };
      if (procedure === "researchProjects.byId") return { id: 10, title: "摘要 UI 项目", description: "仅用于界面契约", status: "active", role: "owner", version: 1 };
      if (procedure === "researchSources.list") return { items: [] };
      if (procedure === "researchCorpora.list") return { items: [{ id: 20, name: "核心文献集", status: "active" }] };
      if (procedure === "researchCorpora.ingestions.list") return { items: [] };
      if (procedure === "researchCorpora.sources.list") return { items: [{
        id: 30, publicId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", corpusId: 20, sourceId: 1, snapshotId: 1,
        objectId: 1, editionLabel: null, ordinal: 0, status: "ready", version: 1, revokedAt: null,
        createdAt: now, updatedAt: now, originalFilename: "World-Action-Model.md", mediaType: "text/markdown",
        byteSize: 4096, objectRevokedAt: null, objectDeletedAt: null
      }] };
      if (procedure === "researchManuscripts.list") return { items: [] };
      if (procedure === "researchSummaries.list") return {
        items: created ? [job] : [],
        processing: { enabled: true, confirmationRequired: true, modelAlias: "research-summary-model" }
      };
      if (procedure === "researchSummaries.create") {
        expect(input.confirmExternalProcessing).toBe(true);
        expect(input.corpusSourceId).toBe(30);
        created = true;
        return { item: job, idempotent: false, reused: false };
      }
      if (procedure === "researchSummaries.byId") return { item: job, summary: { nodes: [chunk, section, document], documents: [document] } };
      return null;
    });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(data.map((item) => ({ result: { data: item } })))
    });
  });
}

test("mock UI 逐次确认正文外发并展示可审计的三层摘要树", async ({ page }) => {
  await installSummaryUiApi(page);
  await page.goto("/research/10");

  const panel = page.getByRole("region", { name: "长文献语料库" });
  const summaries = panel.getByRole("region", { name: "分层文献摘要" });
  await expect(summaries).toContainText("当前模型：research-summary-model · 每次发送均需确认");
  await summaries.getByRole("button", { name: "摘要：World-Action-Model.md" }).click();

  const confirmation = page.getByRole("alertdialog", { name: "允许外部模型处理文献正文" });
  await expect(confirmation).toContainText("World-Action-Model.md");
  await expect(confirmation).toContainText("research-summary-model");
  await confirmation.getByRole("button", { name: "允许本次发送并建立摘要" }).click();

  const tree = summaries.getByLabel("摘要树");
  await expect(tree).toContainText("文档级终稿文本");
  await expect(tree).toContainText("章节摘要文本");
  await expect(tree).toContainText("分片摘要文本");
  await expect(tree).toContainText("output sha256:3333333333333333");
  await tree.getByText("逐字证据锚点（1）").first().click();
  await expect(tree).toContainText("世界动作模型联合建模环境变化与动作规划。");
  await expect(tree).toContainText("第 2 页");
});
