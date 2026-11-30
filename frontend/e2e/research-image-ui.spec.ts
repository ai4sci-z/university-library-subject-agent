import { expect, test, type Page, type Route } from "@playwright/test";

const NOW = "2026-08-10T13:00:00.000Z";
const ATTACHMENT = "11111111-1111-4111-8111-111111111111";
const PAGE_ID = "22222222-2222-4222-8222-222222222222";
const FAILED_RUN = "33333333-3333-4333-8333-333333333333";
const OCR_RUN = "44444444-4444-4444-8444-444444444444";
const OBSERVATION = "55555555-5555-4555-8555-555555555555";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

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
  } catch { return {}; }
}

const processing = { enabled: true, confirmationRequired: true, providerAlias: "configured-vision-channel", modelAlias: "paddleocr-vl-1.5" };
const attachment = { publicId: ATTACHMENT, projectId: 10, kind: "image", title: "实验图", sourceMimeType: "image/png", sourceFormat: "png", displayWidth: 100, displayHeight: 80, pixelCount: 8000, status: "ready", version: 1, createdAt: NOW, updatedAt: NOW };
const pageDto = { publicId: PAGE_ID, pageIndex: 0, status: "ready", mediaType: "image/png", width: 100, height: 80, pixelCount: 8000, createdAt: NOW };

function run(publicId: string, capability: "ocr" | "vlm" | "document_vision", status: string, version: number, observations: unknown[] = []) {
  return { publicId, capability, status, phase: status === "completed" ? "finalize" : status === "failed" ? "observe" : "prepare", version, modelAlias: "paddleocr-vl-1.5", startedAt: NOW, completedAt: ["completed", "failed", "cancelled"].includes(status) ? NOW : null, createdAt: NOW, updatedAt: NOW, observations };
}

async function installApi(page: Page, role: "owner" | "viewer", initiallyUploaded = false) {
  let uploaded = initiallyUploaded;
  let revoked = false;
  let contentFetched = false;
  let failedRun = run(FAILED_RUN, "vlm", "failed", 3);
  let ocrRun: ReturnType<typeof run> | null = null;
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900201", name: "图片测试用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "image-ui-token");
    const original = URL.revokeObjectURL.bind(URL);
    (window as unknown as { __imageBlobRevoked: number }).__imageBlobRevoked = 0;
    URL.revokeObjectURL = (url: string) => {
      (window as unknown as { __imageBlobRevoked: number }).__imageBlobRevoked += 1;
      original(url);
    };
  });
  await page.route("**/api/research-images/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/research-images/upload") {
      expect(request.method()).toBe("POST");
      expect(url.searchParams.get("projectId")).toBe("10");
      expect(request.headers()["content-type"]).toBe("image/png");
      expect(request.headers()["x-license-confirmed"]).toBe("true");
      expect(request.headers().authorization).toBe("Bearer image-ui-token");
      expect(decodeURIComponent(request.headers()["x-file-name"] ?? "")).toBe("experiment.png");
      uploaded = true;
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ ok: true, item: attachment, page: pageDto, idempotent: false, reused: false }) });
      return;
    }
    if (url.pathname === `/api/research-images/pages/${PAGE_ID}/content`) {
      expect(request.method()).toBe("GET");
      expect(url.searchParams.get("projectId")).toBe("10");
      expect(request.headers().authorization).toBe("Bearer image-ui-token");
      contentFetched = true;
      await route.fulfill({ status: 200, headers: { "content-type": "image/png", "cache-control": "private, no-store" }, body: PNG });
      return;
    }
    await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ message: "not found" }) });
  });
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const procedures = decodeURIComponent(url.pathname.split("/trpc/")[1] ?? "").split(",");
    const data = procedures.map((procedure, index) => {
      const input = procedureInput(route, index);
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return { id: 900201, name: "图片测试用户", role: "user" };
      if (procedure === "researchProjects.byId") return { id: 10, title: "图片观察项目", description: "前端契约验收", status: "active", role, version: 1 };
      if (procedure === "researchSources.list" || procedure === "researchCorpora.list" || procedure === "researchManuscripts.list" || procedure === "researchCodeArtifacts.list") return { items: [] };
      if (procedure === "researchImages.list") return { items: uploaded ? [attachment] : [], processing };
      if (procedure === "researchImages.byId") return { item: attachment, page: pageDto, runs: [failedRun, ...(ocrRun ? [ocrRun] : [])], processing };
      if (procedure === "researchImages.startObservation") {
        expect(input).toMatchObject({ projectId: 10, attachmentId: ATTACHMENT, pageId: PAGE_ID, capability: "ocr", confirmExternalProcessing: true });
        ocrRun = run(OCR_RUN, "ocr", "completed", 2, [{ publicId: OBSERVATION, ordinal: 0, kind: "ocr_text", content: "低置信识别：实验组 A", confidence: 0.62, bbox: { x: 10, y: 8, width: 40, height: 20, pageWidth: 100, pageHeight: 80 }, trust: "untrusted_model_observation", reviewRequired: true, reviewState: "pending", createdAt: NOW }]);
        return { item: run(OCR_RUN, "ocr", "queued", 1), idempotent: false, reused: false };
      }
      if (procedure === "researchImages.retry") {
        expect(input).toMatchObject({ projectId: 10, runId: FAILED_RUN, expectedVersion: 3, confirmExternalProcessing: true });
        failedRun = run(FAILED_RUN, "vlm", "completed", 4, []);
        return { ok: true };
      }
      if (procedure === "researchImages.revoke") {
        expect(input).toMatchObject({ projectId: 10, attachmentId: ATTACHMENT, expectedVersion: 1 });
        uploaded = false; ocrRun = null; revoked = true;
        return { ok: true };
      }
      return null;
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(data.map((item) => ({ result: { data: item } }))) });
  });
  return { contentFetched: () => contentFetched, revoked: () => revoked };
}

test("mock UI 安全上传、Bearer 私有预览、逐次外发、bbox 复核与撤销清理", async ({ page }) => {
  const state = await installApi(page, "owner");
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "科研图片与模型观察" });
  const upload = panel.getByRole("form", { name: "上传科研图片" });
  await upload.getByLabel("PNG、JPEG 或 WebP").setInputFiles({ name: "experiment.png", mimeType: "image/png", buffer: PNG });
  await expect(upload.getByRole("button", { name: "上传并安全清洗" })).toBeDisabled();
  await upload.getByLabel("我确认拥有保存和处理该图片的权利。").check();
  await upload.getByRole("button", { name: "上传并安全清洗" }).click();
  await expect(panel.getByRole("status")).toContainText("原始上传未保存");
  await expect(panel.getByRole("img", { name: /经安全清洗的科研图片/ })).toBeVisible();
  expect(state.contentFetched()).toBe(true);

  await panel.getByLabel("观察能力").selectOption("ocr");
  await panel.getByRole("button", { name: "确认后启动观察" }).click();
  const outbound = page.getByRole("alertdialog", { name: "允许外部模型处理本次清洗图片" });
  await expect(outbound).toContainText("configured-vision-channel / paddleocr-vl-1.5");
  await outbound.getByRole("button", { name: "允许本次发送并启动" }).click();
  await expect(panel.getByText("低置信识别：实验组 A")).toBeVisible();
  await expect(panel.getByText(/低置信或强制复核/)).toBeVisible();
  await expect(panel.getByTestId(`observation-box-${OBSERVATION}`)).toBeVisible();
  await expect(panel).toContainText("模型观察（未核实）");

  const failed = panel.getByTestId(`image-run-${FAILED_RUN}`);
  await failed.getByRole("button", { name: "确认并重试" }).click();
  const retry = page.getByRole("alertdialog", { name: "允许外部模型处理本次清洗图片" });
  await expect(retry).toContainText("仅本次有效");
  await retry.getByRole("button", { name: "允许本次发送并重试" }).click();
  await expect(panel.getByRole("status")).toContainText("本次外发确认后重新排队");

  await panel.getByRole("button", { name: "撤销图片" }).click();
  await page.getByRole("alertdialog", { name: "撤销科研图片" }).getByRole("button", { name: "确认撤销并清除" }).click();
  await expect.poll(state.revoked).toBe(true);
  await expect(panel.getByRole("status")).toContainText("Blob 与模型观察正文已立即");
  await expect(panel.getByRole("img", { name: /经安全清洗的科研图片/ })).toHaveCount(0);
  await expect(panel.getByText("低置信识别：实验组 A")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __imageBlobRevoked: number }).__imageBlobRevoked)).toBeGreaterThan(0);
});

test("mock UI viewer 只读但可查看带未核实标记的观察", async ({ page }) => {
  await installApi(page, "viewer", true);
  await page.goto("/research/10");
  const panel = page.getByRole("region", { name: "科研图片与模型观察" });
  await expect(panel.getByRole("button", { name: "上传并安全清洗" })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "确认后启动观察" })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "撤销图片" })).toBeDisabled();
  await expect(panel).toContainText("只展示隔离清洗后的静态 PNG");
});
