import { expect, test, type Page, type Route } from "@playwright/test";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const NOW = "2026-08-10T09:00:00.000Z";
const FAILED_JOB = "11111111-1111-4111-8111-111111111111";
const RUNNING_JOB = "22222222-2222-4222-8222-222222222222";
const IMPORT_JOB = "33333333-3333-4333-8333-333333333333";
const EXPORT_JOB = "44444444-4444-4444-8444-444444444444";
const VERSION_ID = "55555555-5555-4555-8555-555555555555";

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

const provenance = {
  generatorVersion: "ooxml-academic-v1",
  presetVersion: "academic-manuscript-v1",
  schemaVersion: "research-word-export-v1",
  equationPolicy: "escaped-text-placeholder-v1",
  toolchainVersion: "libreoffice-gate-v1"
};

function wordJob(input: {
  publicId: string;
  direction: "export" | "import";
  status: string;
  phase: string;
  version: number;
  outputProposalId?: number | null;
  failure?: { code: string; message: string } | null;
}) {
  return {
    publicId: input.publicId,
    projectId: 10,
    manuscriptId: 50,
    revisionId: 70,
    direction: input.direction,
    status: input.status,
    phase: input.phase,
    version: input.version,
    provenance,
    gates: input.status === "completed" ? { package: "passed", reopen: "passed", render: "passed" } : null,
    outputProposalId: input.outputProposalId ?? null,
    failure: input.failure ?? null,
    startedAt: NOW,
    completedAt: input.status === "completed" || input.status === "failed" || input.status === "cancelled" ? NOW : null,
    createdAt: NOW,
    updatedAt: NOW
  };
}

async function installWordUiApi(page: Page) {
  let imported = false;
  let exportCreated = false;
  let downloadAuthorized = false;
  let failed = wordJob({
    publicId: FAILED_JOB,
    direction: "export",
    status: "failed",
    phase: "render",
    version: 3,
    failure: { code: "render_font_missing", message: "Word 处理失败，未发布任何产物版本" }
  });
  let running = wordJob({ publicId: RUNNING_JOB, direction: "export", status: "running", phase: "reopen", version: 2 });

  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900001", name: "Word 测试用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "word-ui-token");
  });

  await page.route("**/api/research-word/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/research-word/import") {
      expect(request.method()).toBe("POST");
      expect(url.searchParams.get("projectId")).toBe("10");
      expect(url.searchParams.get("manuscriptId")).toBe("50");
      expect(url.searchParams.get("revisionId")).toBe("70");
      expect(request.headers()["content-type"]).toBe(DOCX_MIME);
      expect(request.headers()["x-license-confirmed"]).toBe("true");
      expect(request.headers().authorization).toBe("Bearer word-ui-token");
      expect(decodeURIComponent(request.headers()["x-file-name"] ?? "")).toBe("reviewed.docx");
      imported = true;
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          item: wordJob({ publicId: IMPORT_JOB, direction: "import", status: "queued", phase: "prepare", version: 1 }),
          idempotent: false,
          reused: false
        })
      });
      return;
    }
    if (url.pathname.includes(`/versions/${VERSION_ID}/download`)) {
      expect(request.method()).toBe("GET");
      expect(url.searchParams.get("projectId")).toBe("10");
      expect(request.headers().authorization).toBe("Bearer word-ui-token");
      downloadAuthorized = true;
      await route.fulfill({
        status: 200,
        headers: { "content-type": DOCX_MIME, "content-disposition": "attachment; filename=paper-v1.docx" },
        body: Buffer.from("PK mock authorized DOCX")
      });
      return;
    }
    await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ message: "not found" }) });
  });

  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedures = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length)).split(",");
    const data = procedures.map((procedure, index) => {
      const input = procedureInput(route, index);
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return { id: 900001, name: "Word 测试用户", role: "user" };
      if (procedure === "researchProjects.byId") return { id: 10, title: "Word 往返项目", description: "只验证前端产品契约", status: "active", role: "owner", version: 1 };
      if (procedure === "researchSources.list") return { items: [] };
      if (procedure === "researchCorpora.list") return { items: [] };
      if (procedure === "researchManuscripts.list") return { items: [{ id: 50, projectId: 10, title: "证据约束论文", status: "active", currentRevisionId: 70, version: 4, archivedAt: null, createdAt: NOW, updatedAt: NOW }] };
      if (procedure === "researchManuscripts.byId") return {
        id: 50, projectId: 10, title: "证据约束论文", status: "active", currentRevisionId: 70,
        version: 4, archivedAt: null, createdAt: NOW, updatedAt: NOW,
        currentRevision: {
          id: 70, projectId: 10, manuscriptId: 50, parentRevisionId: 69, revisionNo: 3,
          contentHash: "a".repeat(64), idempotencyKey: "revision-key", changeSummary: "人工确认版本",
          createdBy: 900001, createdAt: NOW
        },
        sections: [{
          id: 80, projectId: 10, manuscriptId: 50, revisionId: 70, sectionKey: "introduction",
          heading: "引言", level: 1, sortOrder: 0, content: "当前确认正文。", contentHash: "b".repeat(64)
        }]
      };
      if (procedure === "researchManuscripts.history") return { items: [{ id: 70, revisionNo: 3, contentHash: "a".repeat(64), changeSummary: "人工确认版本" }] };
      if (procedure === "researchClaims.list") return { items: [] };
      if (procedure === "researchDrafts.get") return { draft: null, sections: [], currentRevisionId: 70, stale: false };
      if (procedure === "researchProposals.list") return { items: imported ? [{
        id: 901, projectId: 10, manuscriptId: 50, baseRevisionId: 70, sourceRevisionId: 70,
        proposalKind: "word_import", status: "pending", version: 1, contentHash: "c".repeat(64),
        title: "从 reviewed.docx 导入", summary: "等待人工确认", stale: false, createdAt: NOW
      }] : [] };
      if (procedure === "researchProposals.byId") return {
        proposal: {
          id: 901, projectId: 10, manuscriptId: 50, baseRevisionId: 70, sourceRevisionId: 70,
          proposalKind: "word_import", status: "pending", version: 1, contentHash: "c".repeat(64),
          title: "从 reviewed.docx 导入", summary: "等待人工确认", createdAt: NOW
        },
        proposedSections: [],
        stale: false,
        diff: {
          summary: { totalSections: 1, changedSections: 1, added: 0, removed: 0, modified: 1, moved: 0, oldChars: 7, newChars: 10, charDelta: 3 },
          sections: [{
            sectionKey: "introduction", kind: "modified",
            before: { heading: "引言", level: 1, sortOrder: 0, content: "当前确认正文。", contentHash: "b".repeat(64) },
            after: { heading: "引言", level: 1, sortOrder: 0, content: "DOCX 导入建议正文。", contentHash: "c".repeat(64) }
          }]
        }
      };
      if (procedure === "researchWordArtifacts.listJobs") return {
        items: [
          ...(imported ? [wordJob({ publicId: IMPORT_JOB, direction: "import", status: "completed", phase: "proposal", version: 2, outputProposalId: 901 })] : []),
          ...(exportCreated ? [wordJob({ publicId: EXPORT_JOB, direction: "export", status: "queued", phase: "prepare", version: 1 })] : []),
          failed,
          running
        ]
      };
      if (procedure === "researchWordArtifacts.listVersions") return { items: [{
        publicId: VERSION_ID, projectId: 10, manuscriptId: 50, revisionId: 70, versionNo: 1,
        filename: "paper-v1.docx", byteSize: 12_345, mimeType: DOCX_MIME, provenance,
        gates: { package: "passed", reopen: "passed", render: "passed", pageCount: 6, warningCount: 0 },
        downloadUrl: `/api/research-word/versions/${VERSION_ID}/download?projectId=10`, createdAt: NOW
      }] };
      if (procedure === "researchWordArtifacts.createExport") {
        expect(input.projectId).toBe(10);
        expect(input.manuscriptId).toBe(50);
        expect(input.revisionId).toBe(70);
        exportCreated = true;
        return { item: wordJob({ publicId: EXPORT_JOB, direction: "export", status: "queued", phase: "prepare", version: 1 }), idempotent: false, reused: false };
      }
      if (procedure === "researchWordArtifacts.retry") {
        expect(input.jobPublicId).toBe(FAILED_JOB);
        expect(input.expectedVersion).toBe(3);
        failed = wordJob({ publicId: FAILED_JOB, direction: "export", status: "queued", phase: "prepare", version: 4 });
        return { item: failed };
      }
      if (procedure === "researchWordArtifacts.cancel") {
        expect(input.jobPublicId).toBe(RUNNING_JOB);
        expect(input.expectedVersion).toBe(2);
        running = wordJob({ publicId: RUNNING_JOB, direction: "export", status: "cancelled", phase: "reopen", version: 3 });
        return { item: running };
      }
      return null;
    });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(data.map((item) => ({ result: { data: item } })))
    });
  });

  return {
    wasDownloadAuthorized: () => downloadAuthorized
  };
}

test("mock UI 固定 revision 导出、恢复作业、受权下载，并把 DOCX 导入送入现有建议审阅", async ({ page }) => {
  const state = await installWordUiApi(page);
  await page.goto("/research/10");

  const panel = page.getByRole("region", { name: "Word 产物与 DOCX 往返" });
  await expect(panel.getByLabel("Word 精确版本")).toContainText("v3 · revision #70 · sha256:aaaaaaaaaaaaaaaa…");
  await expect(panel).toContainText("导入只建立待审建议");

  await panel.getByRole("button", { name: "导出 v3 为 DOCX" }).click();
  await expect(panel.getByRole("status")).toContainText("revision #70");

  const failedCard = panel.getByTestId(`word-job-${FAILED_JOB}`);
  await expect(failedCard).toContainText("未发布任何产物版本");
  await failedCard.getByRole("button", { name: "重试作业" }).click();
  await expect(panel.getByRole("status")).toContainText("重新进入队列");

  const runningCard = panel.getByTestId(`word-job-${RUNNING_JOB}`);
  await runningCard.getByRole("button", { name: "取消作业" }).click();
  await expect(panel.getByRole("status")).toContainText("不会发布半成品");

  const importForm = panel.getByRole("heading", { name: "导入修改后的 DOCX" }).locator("..");
  await importForm.getByLabel("导入 DOCX 文件").setInputFiles({ name: "reviewed.docx", mimeType: DOCX_MIME, buffer: Buffer.from("PK mock DOCX") });
  const uploadButton = importForm.getByRole("button", { name: "上传并生成待审建议" });
  await expect(uploadButton).toBeDisabled();
  await importForm.getByLabel("我确认拥有保存和导入该 DOCX 的权利。").check();
  await expect(uploadButton).toBeEnabled();
  await uploadButton.click();

  await expect(panel.getByText("已生成待审建议 #901；当前正文未改变。")).toBeVisible();
  await panel.getByRole("button", { name: "进入现有建议审阅" }).click();
  const proposal = page.getByRole("dialog", { name: "审阅持久建议" });
  await expect(proposal).toContainText("从 reviewed.docx 导入");
  await expect(proposal).toContainText("DOCX 导入建议正文。");
  await expect(page.getByText("当前版本 v3")).toBeVisible();
  await proposal.getByRole("button", { name: "关闭" }).click();

  const downloadPromise = page.waitForEvent("download");
  await panel.getByRole("button", { name: "下载 DOCX" }).click();
  const downloaded = await downloadPromise;
  expect(downloaded.suggestedFilename()).toBe("paper-v1.docx");
  expect(state.wasDownloadAuthorized()).toBe(true);
  await expect(panel.getByRole("status")).toContainText("当前项目权限下载");
});
