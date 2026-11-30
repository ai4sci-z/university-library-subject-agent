import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

const RUN_A = "91111111-1111-4111-8111-111111111111";
const RUN_B = "92222222-2222-4222-8222-222222222222";
const NODE_ID = "93333333-3333-4333-8333-333333333333";
const NOW = "2026-09-19T08:00:00.000Z";
const BASE_URL = "http://127.0.0.1:5192";
type Usage = { inputTokens: number; outputTokens: number; reasoningTokens: number; costMicros: number };
type FixtureCall = {
  id: number; nodeKey: string; modelAlias: string; status: string;
  accounting: "unknown" | "verified" | "reconciled"; startedAt: string;
  reserved: Omit<Usage, "reasoningTokens">; usage: Usage | null;
  reconciliation: { decision: "receipt" | "reservation"; confirmedAt: string } | null; canReconcile: boolean;
};

function inputAt(route: Route, index: number): Record<string, unknown> {
  const request = route.request();
  const raw = request.method() === "GET" ? new URL(request.url()).searchParams.get("input") : request.postData();
  const parsed = JSON.parse(raw ?? "{}") as Record<string, unknown>;
  let value: unknown = parsed[String(index)] ?? parsed;
  for (let depth = 0; depth < 3; depth += 1) {
    if (!value || typeof value !== "object" || !("json" in value)) break;
    value = (value as { json: unknown }).json;
  }
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function fixtureRun(id: string, status: string) {
  return {
    id, sessionId: "agent-900301", status, phase: status, currentStep: 1, maxSteps: 3,
    toolCallCount: 1, maxToolCalls: 8, version: id === RUN_A ? 7 : 3,
    terminationReason: "dispatch_unknown", errorCategory: "dispatch_unknown", answer: null,
    lastEventId: 0, createdAt: NOW, updatedAt: NOW, startedAt: NOW, completedAt: NOW,
    researchContext: { projectId: 11, manuscriptId: 21, inputRevisionId: 31, outputProposalId: null,
      planId: 41, planVersionId: 51, sourceSnapshotIds: [], contextPacketBound: false, contextPacketHash: null },
    researchBudget: { mode: "model", inputTokens: 200, outputTokens: 100, costMicros: 200_000,
      unknownCalls: 2, maxTokens: 30_000, maxCostMicros: 2_000_000 },
    planNodes: [{ id: NODE_ID, key: "draft", title: "研究文本起草", kind: "draft", status: "failed", ordinal: 0,
      dependencyKeys: [], attempt: 1, maxAttempts: 3, maxTokens: 3_000, usedInputTokens: 0, usedOutputTokens: 0,
      maxWallTimeMs: 240_000, activeWallTimeMs: 20, outputHash: null, version: 2, waitingReason: null,
      approvalContext: null, errorCategory: "dispatch_unknown", errorSummary: "模型调用结果未知" }]
  };
}

function fixtureCall(id: number): FixtureCall {
  const accounting = id === 103 ? "reconciled" : id === 101 || id === 104 || id === 201 ? "unknown" : "verified";
  return {
    id, nodeKey: "draft", modelAlias: id === 201 ? "research-secondary" : "research-public", status: "failed", accounting,
    startedAt: NOW, reserved: { inputTokens: 1_000, outputTokens: 500, costMicros: 500_000 },
    usage: accounting === "unknown" ? null : { inputTokens: 100, outputTokens: 80, reasoningTokens: 20, costMicros: 123_456 },
    reconciliation: accounting === "reconciled" ? { decision: "receipt", confirmedAt: NOW } : null,
    canReconcile: id === 101 || id === 201
  };
}

function deferred() {
  let release: () => void = () => {};
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function installApi(page: Page, initialStatus = "failed") {
  const runs = [fixtureRun(RUN_A, initialStatus), fixtureRun(RUN_B, "cancelled")];
  const calls = new Map<string, FixtureCall[]>([
    [RUN_A, Array.from({ length: 12 }, (_, index) => fixtureCall(101 + index))],
    [RUN_B, [fixtureCall(201)]]
  ]);
  const mutations: Array<{ procedure: string; input: Record<string, unknown> }> = [];
  const queries: Array<{ procedure: string; input: Record<string, unknown> }> = [];
  const blocked: string[] = [];
  const pageErrors: string[] = [];
  let failureCount = 0;
  let listFailureCount = 0;
  let viewer = false;
  let callsGate: ReturnType<typeof deferred> | null = null;
  let statusGate: ReturnType<typeof deferred> | null = null;
  let retryGate: ReturnType<typeof deferred> | null = null;
  const success = (data: unknown) => ({ result: { data } });
  const error = (message: string, path: string) => ({ error: { message, code: -32009, data: { code: "CONFLICT", httpStatus: 409, path } } });
  page.on("pageerror", (cause) => pageErrors.push(cause.message));
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900301", name: "调用核对用户", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "fixture-model-reconciliation-token");
  });
  // All API calls are fixtures. Only this Vite origin may reach the network.
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.includes("/trpc/")) {
      if (url.origin === BASE_URL) await route.continue();
      else { blocked.push(url.href); await route.abort("blockedbyclient"); }
      return;
    }
    const procedures = decodeURIComponent(url.pathname.split("/trpc/")[1]!).split(",");
    const response: unknown[] = [];
    for (const [index, procedure] of procedures.entries()) {
      const input = inputAt(route, index);
      (route.request().method() === "POST" ? mutations : queries).push({ procedure, input });
      const run = runs.find((item) => item.id === input.id) ?? runs[0]!;
      if (procedure === "agentRuns.reconcileModelCall") {
        if (failureCount > 0) { failureCount -= 1; response.push(error("暂时无法确认记账，请保留内容重试。", procedure)); continue; }
        if (input.expectedRunVersion !== run.version) { response.push(error("任务状态已变化，请刷新后重新核对", procedure)); continue; }
        const item = calls.get(run.id)?.find((row) => row.id === input.callId);
        if (!item?.canReconcile) { response.push(error("当前调用仅可查看", procedure)); continue; }
        const usage = input.decision === "reservation" ? { ...item.reserved, reasoningTokens: 0 } : input.usage as Usage;
        Object.assign(item, { accounting: "reconciled", usage, canReconcile: false,
          reconciliation: { decision: input.decision, confirmedAt: NOW } });
        run.version += 1;
        run.researchBudget.unknownCalls -= 1;
        response.push(success({ run: { id: run.id, status: run.status, phase: run.phase, version: run.version,
          currentStep: run.currentStep, updatedAt: NOW }, idempotent: false }));
        continue;
      }
      if (procedure === "agentRuns.retryFromNode" || procedure === "agentRuns.resume") {
        if (procedure === "agentRuns.retryFromNode" && retryGate) {
          const gate = retryGate;
          retryGate = null;
          run.status = "pending";
          run.phase = "queued";
          run.version += 1;
          run.planNodes[0]!.status = "ready";
          run.planNodes[0]!.version += 1;
          await gate.wait;
          response.push(success({ run: structuredClone(run), command: { id: crypto.randomUUID(), type: "retry_node", status: "applied", idempotent: false } }));
          continue;
        }
        response.push(error("上次模型调用的用量尚未确认，请先核对调用记录", procedure)); continue;
      }
      if (procedure === "agentRuns.modelCalls") {
        if (listFailureCount > 0) { listFailureCount -= 1; response.push(error("调用记录暂时不可用", procedure)); continue; }
        const remaining = (calls.get(run.id) ?? []).filter((item) => item.id > Number(input.afterId ?? 0));
        const limit = Number(input.limit ?? 20);
        const result = structuredClone({ items: remaining.slice(0, limit),
          nextCursor: remaining.length > limit ? remaining[limit - 1]!.id : null, runVersion: run.version });
        const gate = callsGate;
        if (gate) { callsGate = null; await gate.wait; }
        response.push(success(result)); continue;
      }
      if (procedure === "agentRuns.status") {
        const snapshot = structuredClone({ run });
        const gate = statusGate;
        if (gate) { statusGate = null; await gate.wait; }
        response.push(success(snapshot)); continue;
      }
      const data: Record<string, unknown> = {
        "auth.oauthMe": { user: null }, "localAuth.currentUser": { id: 900301, name: "调用核对用户", role: "user" },
        "researchProjects.list": { items: [{ id: 11, title: "调用核对项目", role: viewer ? "viewer" : "owner" }] },
        "researchManuscripts.list": { items: [{ id: 21, title: "核对文稿", version: 1, currentRevisionId: 31 }] },
        "researchManuscripts.byId": { id: 21, version: 1, currentRevision: { id: 31 } },
        "researchManuscripts.revisionById": { sections: [] }, "researchPlans.list": { items: [] },
        "agentRuns.list": { items: runs }, "agentRuns.events": { items: [], cursor: 0, terminal: true },
        "agentRuns.replans": { items: [] }
      };
      response.push(success(data[procedure] ?? null));
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(response) });
  });
  return {
    mutations, queries, blocked, pageErrors, runs,
    failNext(count = 1) { failureCount = count; },
    failList() { listFailureCount = 1; },
    bumpVersion() { runs[0]!.version += 1; },
    setCanReconcile(value: boolean) { calls.get(RUN_A)![0]!.canReconcile = value; },
    reconcileExternally() {
      const item = calls.get(RUN_A)![0]!;
      item.accounting = "reconciled";
      item.usage = { ...item.reserved, reasoningTokens: 0 };
      item.reconciliation = { decision: "reservation", confirmedAt: NOW };
      item.canReconcile = false;
      runs[0]!.version += 1;
    },
    readonly() { viewer = true; for (const items of calls.values()) for (const item of items) item.canReconcile = false; },
    emptySecond() { calls.set(RUN_B, []); },
    holdCalls() { callsGate = deferred(); return callsGate; },
    holdStatus() { statusGate = deferred(); return statusGate; },
    holdSuccessfulRetry() {
      for (const item of calls.get(RUN_A)!) {
        if (item.accounting !== "unknown") continue;
        item.accounting = "reconciled";
        item.usage = { ...item.reserved, reasoningTokens: 0 };
        item.reconciliation = { decision: "reservation", confirmedAt: NOW };
        item.canReconcile = false;
      }
      runs[0]!.researchBudget.unknownCalls = 0;
      retryGate = deferred();
      return retryGate;
    }
  };
}

const panelFor = (page: Page) => page.getByRole("region", { name: "模型调用与人工对账" });
const dialogFor = (page: Page) => page.getByRole("dialog", { name: "人工核对模型调用" });
const referenceFor = (dialog: Locator) => dialog.getByLabel("账单或工单定位说明（3–160 字）");

async function fillReceipt(dialog: Locator, cost = "123456") {
  await dialog.getByRole("radio", { name: "按已核对回执记账" }).check();
  await dialog.getByLabel("输入 token", { exact: true }).fill("100");
  await dialog.getByLabel("输出 token", { exact: true }).fill("80");
  await dialog.getByLabel("推理 token", { exact: true }).fill("20");
  await dialog.getByLabel("费用（微单位，整数）", { exact: true }).fill(cost);
  await referenceFor(dialog).fill("工单 R-2026-0919");
}

async function expectFits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const dialog = dialogFor(page);
  if (await dialog.count()) {
    const bounds = await dialog.boundingBox();
    expect(bounds).not.toBeNull();
    const viewport = page.viewportSize()!;
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
    expect(bounds!.y).toBeGreaterThanOrEqual(0);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height + 1);
    const actions = dialog.getByRole("button", { name: "确认人工记账" });
    const actionBox = await actions.boundingBox();
    expect(actionBox!.height).toBeGreaterThanOrEqual(44);
    expect(actionBox!.y + actionBox!.height).toBeLessThanOrEqual(viewport.height);
  }
}

test.describe.configure({ retries: 0 });
for (const device of [{ name: "desktop", width: 1280, height: 900, touch: false }, { name: "touch", width: 390, height: 844, touch: true }]) {
  test.describe(device.name, () => {
    test.use({ baseURL: BASE_URL, viewport: { width: device.width, height: device.height }, hasTouch: device.touch, serviceWorkers: "block" });
    const activate = (target: Locator) => device.touch ? target.tap() : target.click();

    test("调用分页、三种记账状态、只读、空态及读取错误可刷新恢复", async ({ page }, testInfo) => {
      const api = await installApi(page);
      await page.goto("/agent");
      const panel = panelFor(page);
      await expect(panel.getByRole("listitem")).toHaveCount(10);
      await expect(panel.getByLabel("模型调用 101", { exact: true })).toContainText("待核对");
      await expect(panel.getByLabel("模型调用 102", { exact: true })).toContainText("自动已记账");
      await expect(panel.getByLabel("模型调用 103", { exact: true })).toContainText("人工已记账");
      await expect(panel.getByLabel("模型调用 104", { exact: true })).toContainText("当前仅可查看");
      await expect(panel.getByRole("button", { name: "人工对账", exact: true })).toHaveCount(1);
      await activate(panel.getByRole("button", { name: "加载更多调用" }));
      await expect(panel.getByRole("listitem")).toHaveCount(12);
      expect(api.queries.some((query) => query.procedure === "agentRuns.modelCalls" && query.input.afterId === 110)).toBe(true);
      await expect(panel.getByRole("button", { name: "加载更多调用" })).toHaveCount(0);
      await expectFits(page);
      await panel.screenshot({ path: testInfo.outputPath("calls.png") });
      api.failList();
      await activate(panel.getByRole("button", { name: "刷新调用记录" }));
      await expect(panel.getByRole("alert")).toContainText("暂时无法读取");
      await expect(panel.getByRole("button", { name: "人工对账", exact: true })).toBeDisabled();
      await activate(panel.getByRole("button", { name: "刷新调用记录" }));
      await expect(panel.getByRole("alert")).toHaveCount(0);
      await expect(panel.getByRole("listitem")).toHaveCount(10);
      api.emptySecond();
      await activate(page.getByRole("button", { name: /任务 92222222/ }));
      await expect(panel).toContainText("暂无模型调用记录");
      expect(api.mutations).toEqual([]);
      expect(api.pageErrors).toEqual([]);
    });

    test("默认预留全额、明确确认、成功刷新任务列表且不重发或改写正文", async ({ page }, testInfo) => {
      const api = await installApi(page);
      await page.goto("/agent");
      const panel = panelFor(page);
      await activate(panel.getByRole("button", { name: "人工对账", exact: true }));
      const dialog = dialogFor(page);
      await expect(dialog.getByRole("radio", { name: "保留预留全额" })).toBeChecked();
      const submit = dialog.getByRole("button", { name: "确认人工记账" });
      await expect(submit).toBeDisabled();
      await dialog.getByRole("checkbox").check();
      await activate(submit);
      await expect(dialog.getByRole("alert")).toContainText("3 至 160");
      expect(api.mutations).toEqual([]);
      await referenceFor(dialog).fill("账单 2026-09 / 行 38");
      await expect(submit).toBeDisabled();
      await dialog.getByRole("checkbox").check();
      await expectFits(page);
      await dialog.screenshot({ path: testInfo.outputPath("reservation-dialog.png") });
      const listReads = api.queries.filter((query) => query.procedure === "agentRuns.list").length;
      await activate(submit);
      await expect(dialog).toHaveCount(0);
      await expect(panel.getByLabel("模型调用 101", { exact: true })).toContainText("人工已记账");
      await expect(panel.getByLabel("模型调用 101", { exact: true })).toContainText("500,000 微单位");
      await expect(panel.getByRole("status").filter({ hasText: "人工记账已保存" })).toContainText("不代表任务成功");
      await expect.poll(() => api.queries.filter((query) => query.procedure === "agentRuns.list").length).toBeGreaterThan(listReads);
      expect(api.mutations).toHaveLength(1);
      expect(api.mutations[0]!.input).toEqual({ id: RUN_A, callId: 101, expectedRunVersion: 7,
        requestKey: expect.stringMatching(/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i),
        decision: "reservation", reference: "账单 2026-09 / 行 38", confirmReviewed: true });
      await expect(page.getByLabel("当前任务").getByRole("heading", { name: "未完成", exact: true })).toBeVisible();
      await expect(page.getByRole("region", { name: "任务结果" })).toHaveCount(0);
      await page.reload();
      await expect(panel.getByLabel("模型调用 101", { exact: true })).toContainText("人工已记账");
      await expect(panel).not.toContainText("账单 2026-09 / 行 38");
      expect(api.blocked.filter((url) => /deepseek|openai|anthropic|models/i.test(url))).toEqual([]);
      expect(api.pageErrors).toEqual([]);
    });

    test("回执整数校验、错误保留表单、相同请求复用 key、改值更换 key", async ({ page }, testInfo) => {
      const api = await installApi(page);
      api.failNext(2);
      await page.goto("/agent");
      await activate(panelFor(page).getByRole("button", { name: "人工对账", exact: true }));
      const dialog = dialogFor(page);
      await fillReceipt(dialog);
      const cost = dialog.getByLabel("费用（微单位，整数）");
      for (const invalid of ["", "0.123456", "1e3", "-1", "9007199254740992"]) {
        await cost.fill(invalid);
        await dialog.getByRole("checkbox").check();
        await activate(dialog.getByRole("button", { name: "确认人工记账" }));
        await expect(dialog.getByRole("alert")).toContainText("整数");
      }
      expect(api.mutations).toEqual([]);
      await cost.fill("123456");
      await dialog.getByLabel("推理 token", { exact: true }).fill("81");
      await dialog.getByRole("checkbox").check();
      await activate(dialog.getByRole("button", { name: "确认人工记账" }));
      await expect(dialog.getByRole("alert")).toContainText("不能超过输出");
      await dialog.getByLabel("推理 token", { exact: true }).fill("20");
      await dialog.getByRole("checkbox").check();
      await activate(dialog.getByRole("button", { name: "确认人工记账" }));
      await expect(dialog.getByRole("alert")).toContainText("暂时无法确认记账");
      await expect(dialog.getByRole("alert")).toBeInViewport();
      await expect(referenceFor(dialog)).toHaveValue("工单 R-2026-0919");
      await expect(cost).toHaveValue("123456");
      await expect(dialog.getByRole("checkbox")).toBeChecked();
      await expectFits(page);
      await dialog.screenshot({ path: testInfo.outputPath("receipt-error-dialog.png") });
      await activate(dialog.getByRole("button", { name: "确认人工记账" }));
      await expect.poll(() => api.mutations.length).toBe(2);
      await expect(dialog.getByRole("alert")).toContainText("暂时无法确认记账");
      expect(api.mutations[1]!.input.requestKey).toBe(api.mutations[0]!.input.requestKey);
      await cost.fill("123457");
      await expect(dialog.getByRole("button", { name: "确认人工记账" })).toBeDisabled();
      await dialog.getByRole("checkbox").check();
      await activate(dialog.getByRole("button", { name: "确认人工记账" }));
      await expect(dialog).toHaveCount(0);
      expect(api.mutations).toHaveLength(3);
      expect(api.mutations[2]!.input.requestKey).not.toBe(api.mutations[1]!.input.requestKey);
      expect(api.mutations[2]!.input).toMatchObject({ id: RUN_A, callId: 101, expectedRunVersion: 7,
        decision: "receipt", confirmReviewed: true, usage: { inputTokens: 100, outputTokens: 80, reasoningTokens: 20, costMicros: 123457 } });
      await expect(panelFor(page).getByLabel("模型调用 101", { exact: true })).toContainText("123,457 微单位");
      expect(api.pageErrors).toEqual([]);
    });

    test("轮询版本变化保留表单和冻结版本，冲突后重新打开才使用新版本", async ({ page }) => {
      const api = await installApi(page, "paused");
      await page.goto("/agent");
      await activate(panelFor(page).getByRole("button", { name: "人工对账", exact: true }));
      const dialog = dialogFor(page);
      await referenceFor(dialog).fill("人工核对工单 CAS");
      await dialog.getByRole("checkbox").check();
      api.bumpVersion();
      await expect(dialog).toContainText("任务版本已变化");
      await expect(referenceFor(dialog)).toHaveValue("人工核对工单 CAS");
      await expect(dialog.getByRole("checkbox")).toBeChecked();
      await activate(dialog.getByRole("button", { name: "确认人工记账" }));
      await expect(dialog.getByRole("alert")).toContainText("任务状态已变化");
      expect(api.mutations[0]!.input).toMatchObject({ expectedRunVersion: 7, callId: 101 });
      await activate(dialog.getByRole("button", { name: "取消", exact: true }));
      await activate(panelFor(page).getByRole("button", { name: "人工对账", exact: true }));
      await referenceFor(dialog).fill("人工核对工单 CAS");
      await dialog.getByRole("checkbox").check();
      await activate(dialog.getByRole("button", { name: "确认人工记账" }));
      await expect(dialog).toHaveCount(0);
      expect(api.mutations[1]!.input).toMatchObject({ expectedRunVersion: 8, callId: 101 });
      expect(api.mutations[1]!.input.requestKey).not.toBe(api.mutations[0]!.input.requestKey);
      expect(api.pageErrors).toEqual([]);
    });

    test("终态版本不变时5秒刷新入口、后台停轮询、已开表单冻结不变", async ({ page }) => {
      const api = await installApi(page);
      api.setCanReconcile(false);
      await page.clock.install();
      await page.goto("/agent");
      const panel = panelFor(page);
      await expect(panel.getByRole("listitem")).toHaveCount(10);
      await expect(panel.getByRole("button", { name: "人工对账", exact: true })).toHaveCount(0);
      api.setCanReconcile(true);
      await page.clock.fastForward(5_100);
      await expect(panel.getByRole("button", { name: "人工对账", exact: true })).toBeEnabled();
      expect(api.runs[0]!.version).toBe(7);
      await activate(panel.getByRole("button", { name: "人工对账", exact: true }));
      const dialog = dialogFor(page);
      await referenceFor(dialog).fill("等待窗口结束后人工核对");
      await dialog.getByRole("checkbox").check();
      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const before = api.queries.filter((query) => query.procedure === "agentRuns.modelCalls").length;
      await page.clock.fastForward(15_100);
      expect(api.queries.filter((query) => query.procedure === "agentRuns.modelCalls")).toHaveLength(before);
      await page.evaluate(() => {
        Reflect.deleteProperty(document, "hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      });
      api.bumpVersion();
      await page.clock.fastForward(5_100);
      await expect(dialog).toContainText("任务版本已变化");
      await expect(referenceFor(dialog)).toHaveValue("等待窗口结束后人工核对");
      await expect(dialog.getByRole("checkbox")).toBeChecked();
      await activate(dialog.getByRole("button", { name: "确认人工记账" }));
      await expect(dialog.getByRole("alert")).toContainText("任务状态已变化");
      expect(api.mutations[0]!.input).toMatchObject({ id: RUN_A, callId: 101, expectedRunVersion: 7 });
      expect(api.pageErrors).toEqual([]);
    });

    test("翻页遇到版本变化重读第一页，旧unknown不与新版本合并", async ({ page }) => {
      const api = await installApi(page);
      await page.goto("/agent");
      const panel = panelFor(page);
      await expect(panel.getByRole("listitem")).toHaveCount(10);
      api.reconcileExternally();
      await activate(panel.getByRole("button", { name: "加载更多调用" }));
      await expect(panel.getByLabel("模型调用 101", { exact: true })).toContainText("人工已记账");
      await expect(panel.getByRole("listitem")).toHaveCount(10);
      await expect(panel.getByRole("button", { name: "人工对账", exact: true })).toHaveCount(0);
      expect(api.queries.some((query) => query.procedure === "agentRuns.modelCalls" && query.input.afterId === 110)).toBe(true);
      expect(api.queries.filter((query) => query.procedure === "agentRuns.modelCalls" && query.input.afterId === undefined).length).toBeGreaterThanOrEqual(2);
      expect(api.mutations).toEqual([]);
    });

    for (const overrun of [{ label: "输入 token", value: "1001" }, { label: "输出 token", value: "501" }, { label: "费用（微单位，整数）", value: "500001" }]) {
      test(`超预留仍保存并标记不能继续：${overrun.label}`, async ({ page }, testInfo) => {
        const api = await installApi(page);
        await page.goto("/agent");
        await activate(panelFor(page).getByRole("button", { name: "人工对账", exact: true }));
        const dialog = dialogFor(page);
        await fillReceipt(dialog);
        await dialog.getByLabel(overrun.label, { exact: true }).fill(overrun.value);
        await expect(dialog.getByLabel("回执与预留对比")).toContainText("（超预留）");
        await expect(dialog).toContainText("该任务之后不能恢复或重试发送模型请求");
        await dialog.getByRole("checkbox").check();
        await activate(dialog.getByRole("button", { name: "确认人工记账" }));
        await expect(dialog).toHaveCount(0);
        await expect(panelFor(page).getByLabel("模型调用 101", { exact: true })).toContainText("该任务不能恢复或重试发送模型请求");
        await expect(panelFor(page).getByRole("status").filter({ hasText: "人工记账已保存" })).toContainText("实际用量或费用超出原预留");
        expect(api.mutations.map((mutation) => mutation.procedure)).toEqual(["agentRuns.reconcileModelCall"]);
        await expect(page.getByLabel("当前任务").getByRole("heading", { name: "未完成", exact: true })).toBeVisible();
        if (overrun.label.startsWith("费用")) await panelFor(page).screenshot({ path: testInfo.outputPath("overrun.png") });
      });
    }

    test("切换任务清空表单，迟到的调用页与提交后状态刷新不污染新任务", async ({ page }) => {
      const api = await installApi(page);
      await page.goto("/agent");
      const panel = panelFor(page);
      await activate(panel.getByRole("button", { name: "人工对账", exact: true }));
      const dialog = dialogFor(page);
      await referenceFor(dialog).fill("旧任务未提交说明");
      await activate(dialog.getByRole("button", { name: "取消", exact: true }));
      const gate = api.holdCalls();
      await activate(panel.getByRole("button", { name: "加载更多调用" }));
      await expect.poll(() => api.queries.filter((query) => query.procedure === "agentRuns.modelCalls" && query.input.afterId === 110).length).toBe(1);
      await activate(page.getByRole("button", { name: /任务 92222222/ }));
      await expect(panel).toContainText("research-secondary");
      const lateCalls = page.waitForResponse((response) => response.url().includes("agentRuns.modelCalls") && response.url().includes("110"));
      gate.release();
      await lateCalls;
      await expect(panel.getByRole("listitem")).toHaveCount(1);
      await activate(panel.getByRole("button", { name: "人工对账", exact: true }));
      await expect(referenceFor(dialog)).toHaveValue("");
      await expect(dialog.getByRole("checkbox")).not.toBeChecked();
      await expect(dialog).toContainText("调用 #201");
      await activate(dialog.getByRole("button", { name: "取消", exact: true }));
      await activate(page.getByRole("button", { name: /任务 91111111/ }));
      await activate(panel.getByRole("button", { name: "人工对账", exact: true }));
      await expect(referenceFor(dialog)).toHaveValue("");
      await referenceFor(dialog).fill("成功后切换任务工单");
      await dialog.getByRole("checkbox").check();
      const statusReads = api.queries.filter((query) => query.procedure === "agentRuns.status" && query.input.id === RUN_A).length;
      const refreshGate = api.holdStatus();
      await activate(dialog.getByRole("button", { name: "确认人工记账" }));
      await expect(dialog).toHaveCount(0);
      await expect.poll(() => api.queries.filter((query) => query.procedure === "agentRuns.status" && query.input.id === RUN_A).length).toBeGreaterThan(statusReads);
      await activate(page.getByRole("button", { name: /任务 92222222/ }));
      await expect(panel).toContainText("research-secondary");
      const lateStatus = page.waitForResponse((response) => response.url().includes("agentRuns.status") && response.url().includes(RUN_A));
      refreshGate.release();
      await lateStatus;
      await expect(page.getByLabel("当前任务")).toContainText(RUN_B);
      await expect(panel.getByRole("listitem")).toHaveCount(1);
      await expect(panel.getByRole("status")).toHaveCount(0);
      expect(api.pageErrors).toEqual([]);
    });

    test("切换当前任务后迟到的重试控制响应仅更新原任务列表", async ({ page }) => {
      const api = await installApi(page);
      const gate = api.holdSuccessfulRetry();
      try {
        await page.goto("/agent");
        await expect(panelFor(page).getByLabel("模型调用 101", { exact: true })).toContainText("人工已记账");
        await activate(page.getByRole("button", { name: "从此节点重试", exact: true }));
        await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认重跑目标与下游" }));
        await expect.poll(() => api.mutations.length).toBe(1);
        expect(api.mutations[0]).toMatchObject({ procedure: "agentRuns.retryFromNode", input: {
          id: RUN_A, nodeId: NODE_ID, expectedRunVersion: 7, expectedNodeVersion: 2
        } });
        // The existing confirmation dialog allows keyboard focus to move to the task list.
        const secondTask = page.getByRole("button", { name: /任务 92222222/ });
        await secondTask.focus();
        await secondTask.press("Enter");
        await expect(page.getByLabel("当前任务")).toContainText(RUN_B);
        await expect(panelFor(page)).toContainText("research-secondary");
        const lateControl = page.waitForResponse((response) => response.url().includes("agentRuns.retryFromNode"));
        gate.release();
        await lateControl;
        // Closing the dialog proves the entire control handler, including its status read, finished.
        await expect(page.getByRole("alertdialog")).toHaveCount(0);
        await expect(page.getByRole("button", { name: /任务 91111111/ })).toContainText("排队中");
        await expect(page.getByLabel("当前任务")).toContainText(RUN_B);
        await expect(page.getByLabel("当前任务").getByRole("heading", { name: "已取消", exact: true })).toBeVisible();
        await expect(panelFor(page).getByRole("listitem")).toHaveCount(1);
        await expect(panelFor(page).getByLabel("模型调用 201", { exact: true })).toContainText("research-secondary");
        await expect(panelFor(page)).not.toContainText("research-public");
        expect(api.mutations).toHaveLength(1);
        expect(api.pageErrors).toEqual([]);
      } finally {
        gate.release();
      }
    });

    test("未核对的显式重试409不改变任务；撤销权限后调用只读", async ({ page }) => {
      const api = await installApi(page);
      await page.goto("/agent");
      await expect(panelFor(page)).toContainText("继续执行前须先完成人工对账");
      await activate(page.getByRole("button", { name: "从此节点重试", exact: true }));
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认重跑目标与下游" }));
      await expect(page.getByRole("alert")).toContainText("请先核对调用记录");
      await expect(page.getByLabel("当前任务").getByRole("heading", { name: "未完成", exact: true })).toBeVisible();
      expect(api.mutations.map((mutation) => mutation.procedure)).toEqual(["agentRuns.retryFromNode"]);
      api.readonly();
      await page.reload();
      await expect(panelFor(page).getByLabel("模型调用 101", { exact: true })).toContainText("当前仅可查看");
      await expect(panelFor(page).getByRole("button", { name: "人工对账", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "从此节点重试", exact: true })).toHaveCount(0);
    });
  });
}
