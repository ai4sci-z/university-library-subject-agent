import { expect, test, type Page, type Route } from "@playwright/test";

const NOW = "2026-08-11T08:00:00.000Z";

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

function manuscript(id: number, title: string, content: string) {
  const revisionId = id * 10;
  return {
    id, projectId: 10, title, status: "active", currentRevisionId: revisionId,
    version: 1, archivedAt: null, createdAt: NOW, updatedAt: NOW,
    currentRevision: {
      id: revisionId, projectId: 10, manuscriptId: id, parentRevisionId: null,
      revisionNo: 1, contentHash: String(id).padStart(64, "0"), idempotencyKey: `revision-${id}`,
      changeSummary: "初始版本", createdBy: 900001, createdAt: NOW
    },
    sections: [{
      id: revisionId + 1, projectId: 10, manuscriptId: id, revisionId,
      sectionKey: `section-${id}`, heading: "引言", level: 1, sortOrder: 0,
      content, contentHash: String(id + 1).padStart(64, "0")
    }]
  };
}

async function installApi(page: Page) {
  let archiveCount = 0;
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900001", name: "草稿保护测试用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "draft-navigation-token");
    // 把唯一的 1200ms 自动保存防抖延长，稳定复现“尚未发出保存请求便切换/归档”。
    const nativeSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) =>
      nativeSetTimeout(handler, timeout === 1200 ? 60_000 : timeout, ...args)) as typeof window.setTimeout;
  });

  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedures = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length)).split(",");
    const data = procedures.map((procedure, index) => {
      const input = procedureInput(route, index);
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return { id: 900001, name: "草稿保护测试用户", role: "user" };
      if (procedure === "researchProjects.byId") return { id: 10, title: "草稿保护项目", description: "", status: "active", role: "owner", version: 1 };
      if (procedure === "researchProjects.archive") {
        expect(input).toEqual({ projectId: 10, version: 1 });
        archiveCount += 1;
        return { id: 10, status: "archived", version: 2 };
      }
      if (procedure === "researchProjects.list") return { items: [] };
      if (procedure === "researchSources.list" || procedure === "researchCorpora.list" || procedure === "researchCodeArtifacts.list") return { items: [] };
      if (procedure === "researchImages.list") return { items: [], processing: { enabled: false } };
      if (procedure === "researchManuscripts.list") return { items: [
        { id: 50, title: "第一份文稿", status: "active", currentRevisionId: 500, version: 1 },
        { id: 60, title: "第二份文稿", status: "active", currentRevisionId: 600, version: 1 }
      ] };
      if (procedure === "researchManuscripts.byId") return Number(input.manuscriptId) === 60
        ? manuscript(60, "第二份文稿", "第二份确认正文。")
        : manuscript(50, "第一份文稿", "第一份确认正文。");
      if (procedure === "researchManuscripts.history") return { items: [] };
      if (procedure === "researchClaims.list" || procedure === "researchProposals.list") return { items: [] };
      if (procedure === "researchDrafts.get") return { draft: null, sections: [], currentRevisionId: Number(input.manuscriptId) * 10, stale: false };
      if (procedure === "researchWordArtifacts.listJobs" || procedure === "researchWordArtifacts.listVersions") return { items: [] };
      return null;
    });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(data.map((item) => ({ result: { data: item } })))
    });
  });
  return { archiveCount: () => archiveCount };
}

test("未保存草稿在切换文稿和归档项目前均需先确认", async ({ page }) => {
  const api = await installApi(page);
  await page.goto("/research/10");
  const manuscriptSelect = page.getByLabel("当前文稿");
  await expect(manuscriptSelect).toHaveValue("50");
  const firstBody = page.getByLabel("正文").first();
  await expect(firstBody).toHaveValue("第一份确认正文。");

  await firstBody.fill("第一份尚未保存的页面编辑。");
  await expect(page.getByLabel("自动保存状态")).toContainText("最新编辑尚未保存");
  await manuscriptSelect.selectOption("60");
  const switchDialog = page.getByRole("alertdialog", { name: "切换文稿会放弃未保存编辑" });
  await expect(switchDialog).toBeVisible();
  await switchDialog.getByRole("button", { name: "留在当前文稿" }).click();
  await expect(manuscriptSelect).toHaveValue("50");
  await expect(firstBody).toHaveValue("第一份尚未保存的页面编辑。");

  await manuscriptSelect.selectOption("60");
  await switchDialog.getByRole("button", { name: "切换并放弃本地编辑" }).click();
  await expect(manuscriptSelect).toHaveValue("60");
  const secondBody = page.getByLabel("正文").first();
  await expect(secondBody).toHaveValue("第二份确认正文。");

  await secondBody.fill("第二份尚未保存、归档前必须确认的编辑。");
  await page.getByRole("button", { name: "归档项目" }).click();
  const archiveDialog = page.getByRole("alertdialog", { name: "归档项目并放弃未保存编辑" });
  await expect(archiveDialog).toBeVisible();
  await archiveDialog.getByRole("button", { name: "取消，继续编辑" }).click();
  expect(api.archiveCount()).toBe(0);
  await expect(page).toHaveURL(/\/research\/10$/u);
  await expect(secondBody).toHaveValue("第二份尚未保存、归档前必须确认的编辑。");

  await page.getByRole("button", { name: "归档项目" }).click();
  await archiveDialog.getByRole("button", { name: "确认归档并离开" }).click();
  await expect.poll(api.archiveCount).toBe(1);
  await expect(page).toHaveURL(/\/research$/u);
});
