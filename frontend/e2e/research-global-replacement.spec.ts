import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

// Isolated UI contract tests. Every API call is intercepted; no database or model is used.
const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:5192";
const RUN_A = "a1111111-1111-4111-8111-111111111111";
const RUN_B = "b1111111-1111-4111-8111-111111111111";
const BASE_ID = "a2222222-2222-4222-8222-222222222222";
const NEXT_ID = "a3333333-3333-4333-8333-333333333333";
const TARGET_A = "a4444444-4444-4444-8444-444444444444";
const TARGET_B = "a5555555-5555-4555-8555-555555555555";
const PREVIEW_ID = "a7777777-7777-4777-8777-777777777777";
const BASE_HASH = "a".repeat(64);
const NEXT_HASH = "b".repeat(64);
const PREVIEW_HASH = "c".repeat(64);
const NOW = "2026-09-19T01:00:00.000Z";
const ORIGINAL = "纳入所有观察性研究。\n将相关性表述为因果关系。";
const CORRECTION = "纳入所有观察性研究。\n明确区分相关性与因果关系，并保留证据分歧。";

function inputAt(route: Route, index: number): Record<string, unknown> {
  const request = route.request();
  const raw = request.method() === "GET" ? new URL(request.url()).searchParams.get("input") : request.postData();
  const parsed = JSON.parse(raw ?? "{}");
  let value = parsed[String(index)] ?? parsed;
  for (let depth = 0; depth < 3 && value && typeof value === "object" && "json" in value; depth += 1) value = value.json;
  return value ?? {};
}

function runFixture(id = RUN_A) {
  return {
    id, sessionId: `agent-${id}`, status: "paused", phase: "paused", currentStep: 2, maxSteps: 3,
    toolCallCount: 1, maxToolCalls: 8, version: 7, terminationReason: null, errorCategory: null, answer: null,
    lastEventId: 0, createdAt: NOW, updatedAt: NOW, startedAt: NOW, completedAt: null,
    researchBudget: { mode: "deterministic", inputTokens: 400, outputTokens: 200, costMicros: 800,
      unknownCalls: 0, maxTokens: 9000, maxCostMicros: 90000 },
    researchContext: {
      projectId: 11, manuscriptId: 21, inputRevisionId: 31, outputProposalId: null,
      planId: 41, planVersionId: 51, planVersionPublicId: BASE_ID as string | null, planContentHash: BASE_HASH as string | null,
      sourceSnapshotIds: [], contextPacketBound: true, contextPacketHash: "d".repeat(64)
    },
    planNodes: ["retrieve", "draft", "review"].map((key, ordinal) => ({
      id: `${id[0]}${ordinal + 4}444444-4444-4444-8444-444444444444`, key,
      title: ["冻结证据", "形成草稿", "一致性复核"][ordinal]!, kind: key,
      status: ordinal === 2 ? "waiting_for_user" : "succeeded", ordinal,
      dependencyKeys: ordinal ? [ordinal === 1 ? "retrieve" : "draft"] : [],
      attempt: 1, maxAttempts: 3, maxTokens: 3000, usedInputTokens: 100, usedOutputTokens: 80,
      usedCostMicros: 400, maxWallTimeMs: 240000, activeWallTimeMs: 20,
      outputHash: ordinal === 2 ? null : "e".repeat(64), reused: false, version: 2,
      waitingReason: null, approvalContext: null, errorCategory: null, errorSummary: null
    }))
  };
}

function replanFixture(run = runFixture(), id = TARGET_A, constraint = ORIGINAL) {
  return {
    id, scope: "plan" as "node" | "plan", operation: "append" as "append" | "replace" | undefined,
    replaces: null as null | undefined | { replanId: string; constraintHash: string; constraint: string },
    replaceable: true as boolean | undefined,
    replacementBasePlanVersion: { id: BASE_ID, hash: BASE_HASH } as null | undefined | { id: string; hash: string },
    targetNodeKey: null as string | null, constraint, status: "approved", version: 2,
    constraintHash: (id === TARGET_A ? "e" : "f").repeat(64), previewHash: PREVIEW_HASH,
    // Historical creation basis deliberately differs from the CURRENT replacement basis.
    basePlanVersion: { id: NEXT_ID, hash: NEXT_HASH }, candidatePlanVersion: { id: BASE_ID, hash: BASE_HASH },
    contextPacketInherited: true,
    nodes: run.planNodes.map((node) => ({ nodeId: node.id, nodeKey: node.key, title: node.title, action: "rerun", direct: true })),
    createdAt: NOW, decidedAt: NOW as string | null
  };
}

function deferred() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function paint(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function installApi(page: Page, options: { twoRuns?: boolean; role?: string } = {}) {
  const runs = [runFixture(), ...(options.twoRuns ? [runFixture(RUN_B)] : [])];
  const replans = new Map(runs.map((run) => [run.id, [replanFixture(run), replanFixture(run, TARGET_B, "仅纳入近五年研究。")]]));
  const mutations: Array<{ procedure: string; input: Record<string, unknown> }> = [];
  const failures = new Map<string, number>();
  const holds = new Map<string, { started: ReturnType<typeof deferred>; done: ReturnType<typeof deferred> }>();
  const delayedReads = new Map<string, { started: ReturnType<typeof deferred>; done: ReturnType<typeof deferred>; requests: Set<ReturnType<Route["request"]>> }>();
  const pageErrors: string[] = [];
  const unexpectedNetwork: string[] = [];
  let role = options.role ?? "owner";
  const success = (data: unknown) => ({ result: { data } });
  const failure = (procedure: string) => ({ error: { message: "请求暂未确认，请稍后重试", code: -32603,
    data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: procedure } } });
  page.on("pageerror", (cause) => pageErrors.push(cause.message));
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900701", name: "全局纠正测试", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "global-replacement-ui-fixture");
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(BASE_URL).origin) {
      unexpectedNetwork.push(url.origin + url.pathname); await route.abort("blockedbyclient"); return;
    }
    if (!url.pathname.includes("/trpc/")) { await route.continue(); return; }
    const procedures = decodeURIComponent(url.pathname.split("/trpc/")[1]!).split(",");
    const responses: unknown[] = [];
    for (const [index, procedure] of procedures.entries()) {
      const input = inputAt(route, index);
      if (route.request().method() === "POST") mutations.push({ procedure, input });
      const run = runs.find((item) => item.id === input.id) ?? runs[0]!;
      const items = replans.get(run.id)!;
      let response: unknown;
      if ((failures.get(procedure) ?? 0) > 0) {
        failures.set(procedure, failures.get(procedure)! - 1); response = failure(procedure);
      } else if (procedure === "agentRuns.proposeReplan") {
        const target = items.find((item) => item.id === input.targetReplanId);
        const preview = replanFixture(run, PREVIEW_ID, String(input.constraint));
        Object.assign(preview, {
          scope: input.scope === "plan" ? "plan" : "node", operation: input.operation ?? "append",
          status: "proposed", version: 1, decidedAt: null, replaceable: false, replacementBasePlanVersion: null,
          basePlanVersion: { id: run.researchContext.planVersionPublicId, hash: run.researchContext.planContentHash },
          candidatePlanVersion: { id: NEXT_ID, hash: NEXT_HASH },
          replaces: target ? { replanId: target.id, constraintHash: target.constraintHash, constraint: target.constraint } : null
        });
        if (input.scope !== "plan") {
          preview.targetNodeKey = "draft"; preview.nodes[0]!.action = "reuse"; preview.nodes[0]!.direct = false;
        }
        replans.set(run.id, [preview, ...items]); response = success({ replan: preview });
      } else if (procedure === "agentRuns.decideReplan") {
        const preview = items.find((item) => item.id === input.replanId)!;
        preview.status = input.decision === "approve" ? "approved" : "rejected";
        preview.version += 1; preview.decidedAt = NOW;
        if (input.decision === "approve") {
          run.version += 1; run.researchContext.planVersionId += 1;
          run.researchContext.planVersionPublicId = preview.candidatePlanVersion.id;
          run.researchContext.planContentHash = preview.candidatePlanVersion.hash;
          items.forEach((item) => {
            if (item.id === preview.replaces?.replanId) { item.replaceable = false; item.replacementBasePlanVersion = null; }
            else if (item.replaceable || item === preview) {
              item.replaceable = true; item.replacementBasePlanVersion = { ...preview.candidatePlanVersion };
            }
          });
          run.planNodes.forEach((node, ordinal) => {
            node.status = ordinal === 0 ? "ready" : "pending"; node.outputHash = null; node.attempt = 0; node.version += 1;
          });
        }
        // Mutations do not grant replacement eligibility; only the authoritative list does.
        response = success({ replan: { ...preview, replaceable: false, replacementBasePlanVersion: null }, command: { status: "applied" } });
      } else if (procedure === "agentRuns.resume") {
        run.status = "pending"; run.phase = "resume"; run.version += 1;
        response = success({ run, command: { status: "applied" } });
      } else {
        const data: Record<string, unknown> = {
          "auth.oauthMe": { user: null }, "localAuth.currentUser": { id: 900701, name: "全局纠正测试", role: "user" },
          "researchProjects.list": { items: [{ id: 11, title: "纠正项目", role }] },
          "researchManuscripts.list": { items: [{ id: 21, title: "纠正文稿", version: 1, currentRevisionId: 31 }] },
          "researchManuscripts.byId": { id: 21, version: 1, currentRevision: { id: 31 } },
          "researchManuscripts.revisionById": { sections: [] }, "researchPlans.list": { items: [] },
          "agentRuns.list": { items: runs }, "agentRuns.status": { run },
          "agentRuns.events": { items: [], cursor: 0, terminal: false }, "agentRuns.replans": { items }
        };
        response = success(data[procedure] ?? null);
      }
      const snapshot = structuredClone(response);
      const key = `${procedure}:${run.id}`;
      const hold = holds.get(key);
      if (hold) { holds.delete(key); hold.started.release(); await hold.done.promise; }
      const delayed = delayedReads.get(key);
      if (delayed) { delayed.requests.add(route.request()); delayed.started.release(); await delayed.done.promise; }
      responses.push(snapshot);
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(responses) });
  });
  return {
    runs, replans, mutations, pageErrors, unexpectedNetwork,
    fail(procedure: string) { failures.set(procedure, 1); },
    downgrade() { role = "viewer"; },
    delayReads(procedure: string, id = RUN_A) {
      const started = deferred(); const done = deferred();
      const requests = new Set<ReturnType<Route["request"]>>();
      delayedReads.set(`${procedure}:${id}`, { started, done, requests });
      return { started: started.promise, release: done.release, async settle() {
        await Promise.all([...requests].map(async (request) => { const response = await request.response(); await response?.finished(); }));
        await paint(page);
      } };
    },
    hold(procedure: string, id = RUN_A) {
      const started = deferred(); const done = deferred(); holds.set(`${procedure}:${id}`, { started, done });
      // Match the actual held request, not another poll of the same procedure.
      const request = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return decodeURIComponent(url.pathname).includes(procedure)
          && (request.method() === "GET" ? url.searchParams.get("input") : request.postData())?.includes(id) === true;
      });
      return { started: started.promise, release: done.release, async settle() {
        const response = await (await request).response(); await response?.finished(); await paint(page);
      } };
    },
    async refresh() {
      const request = page.waitForResponse((response) => response.url().includes("agentRuns.replans"));
      runs[0]!.version += 1;
      await (await request).finished(); await paint(page);
    }
  };
}

const panelFor = (page: Page) => page.getByRole("region", { name: "运行中计划约束" });
const previewFor = (page: Page) => panelFor(page).getByRole("listitem", { name: `影响预览 ${PREVIEW_ID}`, exact: true });
const calls = (api: Awaited<ReturnType<typeof installApi>>, procedure: string) => api.mutations.filter((call) => call.procedure === procedure).map((call) => call.input);
const choose = async (page: Page, id = TARGET_A) => {
  const select = panelFor(page).getByLabel("待纠正的全局约束");
  const value = await select.locator("option").evaluateAll((options, id) => options.find((option) => (option as HTMLOptionElement).value.includes(id))?.getAttribute("value"), id);
  expect(value).toBeTruthy(); await select.selectOption(value!);
};

test.describe.configure({ retries: 0 });
for (const device of [{ name: "desktop", width: 1280, height: 900, touch: false }, { name: "touch", width: 390, height: 844, touch: true }]) {
  test.describe(device.name, () => {
    test.use({ baseURL: BASE_URL, viewport: { width: device.width, height: device.height }, hasTouch: device.touch, serviceWorkers: "block" });
    const activate = (locator: Locator) => device.touch ? locator.tap() : locator.click();
    const replace = async (page: Page) => {
      await expect(panelFor(page).getByRole("list", { name: "计划影响预览列表", exact: true })).toBeVisible();
      await activate(panelFor(page).getByRole("radio", { name: "纠正全局约束", exact: true }));
    };

    test("选择及前后差异、批准持久化、30条约束仍可纠正且必须显式恢复", async ({ page }, testInfo) => {
      const api = await installApi(page);
      api.replans.get(RUN_A)!.push(...Array.from({ length: 28 }, (_, index) => replanFixture(api.runs[0]!, `history-${index}`, `历史全局约束 ${index + 1}`)));
      const original = structuredClone(api.runs[0]);
      await page.goto("/agent"); await replace(page);
      const panel = panelFor(page);
      const select = panel.getByLabel("待纠正的全局约束");
      await expect(select.locator("option")).toHaveCount(31);
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeDisabled();
      await choose(page);
      await expect(panel.getByLabel("所选约束原文")).toHaveText(ORIGINAL);
      await panel.getByLabel("新约束（最多 500 字）").fill(CORRECTION);
      for (const label of await panel.locator(".constraint-scope label").all()) expect((await label.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      const preview = previewFor(page);
      await expect(preview.getByLabel("纠正前约束")).toHaveText(ORIGINAL);
      await expect(preview.getByLabel("纠正后约束")).toHaveText(CORRECTION);
      await expect(preview).toContainText("所有节点重跑，包括已有结果的节点");
      await expect(preview).toContainText("预算继承");
      await expect(preview.getByRole("list", { name: "节点影响分类" }).getByText(/重跑/)).toHaveCount(3);
      await expect(preview).not.toContainText("sha256");
      await expect(panel.getByRole("radio", { name: "追加约束", exact: true })).toBeChecked();
      const input = calls(api, "agentRuns.proposeReplan")[0]!;
      expect(input).toMatchObject({ id: RUN_A, expectedRunVersion: 7, scope: "plan", operation: "replace",
        expectedPlanVersionId: BASE_ID, expectedPlanContentHash: BASE_HASH,
        targetReplanId: TARGET_A, expectedTargetConstraintHash: "e".repeat(64), constraint: CORRECTION });
      expect(Object.keys(input).sort()).toEqual(["constraint", "expectedPlanContentHash", "expectedPlanVersionId", "expectedRunVersion", "expectedTargetConstraintHash", "id", "operation", "requestKey", "scope", "targetReplanId"]);
      expect(api.runs[0]).toEqual(original);
      const before = (await preview.getByLabel("纠正前约束").boundingBox())!;
      const after = (await preview.getByLabel("纠正后约束").boundingBox())!;
      if (device.touch) expect(after.y).toBeGreaterThanOrEqual(before.y + before.height);
      else expect(after.x).toBeGreaterThanOrEqual(before.x + before.width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await preview.screenshot({ path: testInfo.outputPath(`replacement-${device.name}.png`) });
      await page.reload();
      await expect(preview.getByLabel("纠正前约束")).toHaveText(ORIGINAL);
      await expect(preview.getByLabel("纠正后约束")).toHaveText(CORRECTION);
      await activate(preview.getByRole("button", { name: "批准影响范围" }));
      const dialog = page.getByRole("alertdialog", { name: "批准计划影响范围" });
      await expect(dialog).toContainText("确认纠正全局约束");
      await expect(dialog).toContainText("预算继承");
      await activate(dialog.getByRole("button", { name: "确认批准并切换" }));
      await expect(preview).toContainText("已批准并切换");
      expect(calls(api, "agentRuns.decideReplan")[0]).toMatchObject({ expectedRunVersion: 7, expectedReplanVersion: 1, previewHash: PREVIEW_HASH, decision: "approve" });
      expect(calls(api, "agentRuns.resume")).toHaveLength(0);
      expect(api.runs[0]!.researchBudget).toEqual(original!.researchBudget);
      await page.reload();
      await expect(preview).toContainText("已批准并切换");
      await expect(preview.getByLabel("纠正前约束")).toHaveText(ORIGINAL);
      await expect(preview.getByLabel("纠正后约束")).toHaveText(CORRECTION);
      await expect(page.getByLabel("当前任务").getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
      await replace(page);
      await expect(select.locator(`option[value*='${TARGET_A}']`)).toHaveCount(0);
      await choose(page, PREVIEW_ID);
      await expect(panel.getByLabel("所选约束原文")).toHaveText(CORRECTION);
      await expect(panel.getByLabel("新约束（最多 500 字）")).toHaveValue("");
      await activate(page.getByRole("button", { name: "恢复任务", exact: true }));
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认恢复", exact: true }));
      await expect.poll(() => calls(api, "agentRuns.resume").length).toBe(1);
      expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]);
    });

    test("仅使用服务端资格与当前基线，旧DTO及无资格记录不开放纠正", async ({ page }) => {
      const api = await installApi(page);
      const invalid = [
        { replaceable: false }, { replaceable: undefined }, { replacementBasePlanVersion: null },
        { replacementBasePlanVersion: undefined }, { replacementBasePlanVersion: { id: NEXT_ID, hash: BASE_HASH } },
        { replacementBasePlanVersion: { id: BASE_ID, hash: NEXT_HASH } }, { operation: undefined }, { replaces: undefined }
      ];
      const items = invalid.map((fields, index) => Object.assign(replanFixture(api.runs[0], `invalid-${index}`, ORIGINAL), fields));
      const legacy = replanFixture(api.runs[0], "legacy", ORIGINAL);
      delete legacy.operation; delete legacy.replaces; delete legacy.replaceable; delete legacy.replacementBasePlanVersion;
      api.replans.set(RUN_A, [...items, legacy]);
      await page.goto("/agent"); await replace(page);
      const panel = panelFor(page);
      await expect(panel).toContainText("暂无可纠正的全局约束");
      await expect(panel.getByLabel("待纠正的全局约束").locator("option")).toHaveCount(1);
      await panel.getByLabel("新约束（最多 500 字）").fill(CORRECTION);
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeDisabled();
      // Identical text and approved status do not grant eligibility. A previous replacement
      // CAN be corrected when the service explicitly grants eligibility for the current basis.
      const eligible = replanFixture(api.runs[0], TARGET_B, ORIGINAL);
      eligible.operation = "replace";
      eligible.replaces = { replanId: TARGET_A, constraintHash: "e".repeat(64), constraint: "更早的约束" };
      api.replans.get(RUN_A)!.push(eligible);
      await api.refresh();
      await expect(panel.getByLabel("待纠正的全局约束").locator("option")).toHaveCount(2);
      await choose(page, TARGET_B);
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeEnabled();
      api.runs[0]!.researchContext.planVersionPublicId = null;
      await api.refresh();
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeDisabled();
      await expect(panel.getByLabel("新约束（最多 500 字）")).toHaveValue(CORRECTION);
      api.downgrade(); await page.reload();
      await expect(panel).toContainText("当前项目角色仅可查看既有影响预览");
      await expect(panel.getByRole("radio", { name: "纠正全局约束", exact: true })).toBeDisabled();
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toHaveCount(0);
      expect(api.mutations).toEqual([]); expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]);
    });

    test("500字边界与失败重试保留输入，目标、约束哈希、计划及运行版本变化更换key", async ({ page }) => {
      const api = await installApi(page);
      await page.goto("/agent"); await replace(page); await choose(page);
      const panel = panelFor(page);
      const text = panel.getByLabel("新约束（最多 500 字）");
      await text.fill("   ");
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeDisabled();
      await text.fill("证".repeat(500)); await text.press("End"); await text.pressSequentially("X");
      await expect(text).toHaveValue("证".repeat(500));
      const fail = async () => {
        const count = calls(api, "agentRuns.proposeReplan").length;
        api.fail("agentRuns.proposeReplan");
        await activate(panel.getByRole("button", { name: "生成影响预览" }));
        await expect.poll(() => calls(api, "agentRuns.proposeReplan").length).toBe(count + 1);
        await expect(panel.getByRole("alert")).toContainText("请求暂未确认");
        await expect(text).toHaveValue("证".repeat(500));
        await expect(panel.getByRole("radio", { name: "纠正全局约束", exact: true })).toBeChecked();
      };
      await fail(); await fail();
      await choose(page, TARGET_B); await fail();
      const target = api.replans.get(RUN_A)![1]!;
      target.constraintHash = "1".repeat(64);
      await api.refresh();
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeDisabled();
      await expect(panel).toContainText("所选约束已更新，请重新选择");
      await choose(page, TARGET_B); await fail();
      for (const basis of [{ id: NEXT_ID, hash: BASE_HASH }, { id: NEXT_ID, hash: NEXT_HASH }]) {
        api.runs[0]!.researchContext.planVersionPublicId = basis.id;
        api.runs[0]!.researchContext.planContentHash = basis.hash;
        target.replacementBasePlanVersion = basis;
        await api.refresh();
        await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeDisabled();
        await choose(page, TARGET_B); await fail();
      }
      await api.refresh(); await fail();
      const inputs = calls(api, "agentRuns.proposeReplan");
      expect(inputs[0]).toEqual(inputs[1]);
      expect(new Set(inputs.slice(1).map((input) => input.requestKey)).size).toBe(6);
      expect(inputs[0]!.constraint).toHaveLength(500);
      expect(inputs[2]!.targetReplanId).toBe(TARGET_B);
      expect(inputs[3]!.expectedTargetConstraintHash).toBe("1".repeat(64));
      expect(inputs[5]).toMatchObject({ expectedPlanVersionId: NEXT_ID, expectedPlanContentHash: NEXT_HASH });
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      await expect(previewFor(page).getByLabel("纠正后约束")).toHaveText("证".repeat(500));
      expect(calls(api, "agentRuns.proposeReplan").at(-1)).toEqual(inputs.at(-1));
      await expect(panel.getByRole("radio", { name: "追加约束", exact: true })).toBeChecked();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]);
    });

    test("目标资格失效保留草稿，可重新选择其他约束", async ({ page }) => {
      const api = await installApi(page);
      await page.goto("/agent"); await replace(page); await choose(page);
      const panel = panelFor(page);
      await panel.getByLabel("新约束（最多 500 字）").fill(CORRECTION);
      api.replans.get(RUN_A)![0]!.replaceable = false;
      await api.refresh();
      await expect(panel.getByLabel("待纠正的全局约束")).toHaveValue("");
      await expect(panel.getByLabel("所选约束原文")).toHaveCount(0);
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeDisabled();
      await expect(panel.getByLabel("新约束（最多 500 字）")).toHaveValue(CORRECTION);
      await choose(page, TARGET_B);
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      await expect(previewFor(page).getByLabel("纠正前约束")).toHaveText("仅纳入近五年研究。");
      expect(calls(api, "agentRuns.proposeReplan")[0]!.targetReplanId).toBe(TARGET_B);
      expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]);
    });

    test("同run切换目标及新预览后旧列表迟到均不能覆盖", async ({ page }) => {
      const api = await installApi(page);
      await page.goto("/agent"); await replace(page); await choose(page);
      const panel = panelFor(page);
      await panel.getByLabel("新约束（最多 500 字）").fill(CORRECTION);
      const oldItems = api.replans.get(RUN_A)!;
      const ghost = replanFixture(api.runs[0], PREVIEW_ID, "过期列表中的预览");
      ghost.status = "proposed";
      api.replans.set(RUN_A, [ghost, ...oldItems]);
      const old = api.hold("agentRuns.replans"); api.runs[0]!.version += 1;
      await old.started;
      api.replans.set(RUN_A, oldItems);
      await choose(page, TARGET_B);
      old.release(); await old.settle();
      await expect(previewFor(page)).toHaveCount(0);
      await expect(panel.getByLabel("所选约束原文")).toHaveText("仅纳入近五年研究。");
      await expect(panel.getByLabel("新约束（最多 500 字）")).toHaveValue(CORRECTION);
      const older = api.hold("agentRuns.replans"); api.runs[0]!.version += 1;
      await older.started;
      await choose(page);
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      await expect(previewFor(page).getByLabel("纠正后约束")).toHaveText(CORRECTION);
      older.release(); await older.settle();
      await expect(previewFor(page)).toContainText("等待决定");
      await expect(previewFor(page).getByLabel("纠正前约束")).toHaveText(ORIGINAL);
      await expect(panel.getByRole("radio", { name: "追加约束", exact: true })).toBeChecked();
      expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]);
    });

    test("节点及全局追加请求兼容，模式往返保留各自输入", async ({ page }) => {
      const api = await installApi(page);
      await page.goto("/agent");
      const panel = panelFor(page);
      const nodeId = api.runs[0]!.planNodes[1]!.id;
      await panel.getByLabel("约束目标节点").selectOption(nodeId);
      await panel.getByLabel("追加约束（最多 500 字）").fill("节点追加说明");
      await replace(page); await choose(page);
      await panel.getByLabel("新约束（最多 500 字）").fill(CORRECTION);
      await activate(panel.getByRole("radio", { name: "追加约束", exact: true }));
      await expect(panel.getByLabel("约束目标节点")).toHaveValue(nodeId);
      await expect(panel.getByLabel("追加约束（最多 500 字）")).toHaveValue("节点追加说明");
      api.fail("agentRuns.proposeReplan");
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      await expect(panel.getByRole("alert")).toContainText("请求暂未确认");
      const nodeInput = calls(api, "agentRuns.proposeReplan")[0]!;
      expect(Object.keys(nodeInput).sort()).toEqual(["constraint", "expectedNodeVersion", "expectedRunVersion", "id", "nodeId", "requestKey"]);
      await activate(panel.getByRole("radio", { name: "整个计划", exact: true }));
      api.fail("agentRuns.proposeReplan");
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      await expect(panel.getByRole("alert")).toContainText("请求暂未确认");
      const planInput = calls(api, "agentRuns.proposeReplan")[1]!;
      expect(Object.keys(planInput).sort()).toEqual(["constraint", "expectedPlanContentHash", "expectedPlanVersionId", "expectedRunVersion", "id", "requestKey", "scope"]);
      await replace(page);
      await expect(panel.getByLabel("所选约束原文")).toHaveText(ORIGINAL);
      await expect(panel.getByLabel("新约束（最多 500 字）")).toHaveValue(CORRECTION);
      expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]);
    });

    for (const procedure of ["agentRuns.proposeReplan", "agentRuns.decideReplan", "agentRuns.replans"]) {
      for (const lateFailure of [false, true]) {
        test(`${procedure}跨run迟到${lateFailure ? "失败及A-B-A代次" : "成功"}隔离`, async ({ page }) => {
          const api = await installApi(page, { twoRuns: true });
          await page.goto("/agent"); await replace(page); await choose(page);
          const panel = panelFor(page);
          await panel.getByLabel("新约束（最多 500 字）").fill(CORRECTION);
          if (procedure === "agentRuns.decideReplan") {
            await activate(panel.getByRole("button", { name: "生成影响预览" }));
            await expect(previewFor(page)).toContainText("等待决定");
          }
          if (lateFailure) api.fail(procedure);
          const hold = api.hold(procedure);
          if (procedure === "agentRuns.proposeReplan") await activate(panel.getByRole("button", { name: "生成影响预览" }));
          else if (procedure === "agentRuns.decideReplan") {
            await activate(previewFor(page).getByRole("button", { name: "批准影响范围" }));
            await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认批准并切换" }));
          } else api.runs[0]!.version += 1;
          await hold.started;
          // Navigation may change the selection while a blocking confirmation is in flight.
          await page.getByRole("button", { name: /任务 b1111111/ }).dispatchEvent("click");
          await expect(page.getByLabel("当前任务")).toContainText(`RUN ${RUN_B}`);
          if (lateFailure) {
            await activate(page.getByRole("button", { name: /任务 a1111111/ }));
            await expect(page.getByLabel("当前任务")).toContainText(`RUN ${RUN_A}`);
          }
          if (lateFailure && procedure === "agentRuns.decideReplan") {
            await previewFor(page).getByLabel("决定理由（拒绝时必填，最多 500 字）").fill("新选择的决定理由");
          } else {
            await replace(page); await choose(page, TARGET_B);
            await panel.getByLabel("新约束（最多 500 字）").fill("新选择保留的输入");
          }
          hold.release(); await hold.settle();
          await expect(panel.getByRole("alert")).toHaveCount(0);
          await expect(page.getByRole("alertdialog")).toHaveCount(0);
          if (lateFailure && procedure === "agentRuns.decideReplan") {
            await expect(previewFor(page)).toContainText("等待决定");
            await expect(previewFor(page).getByLabel("决定理由（拒绝时必填，最多 500 字）")).toHaveValue("新选择的决定理由");
          } else {
            await expect(panel.getByLabel("新约束（最多 500 字）")).toHaveValue("新选择保留的输入");
            await expect(panel.getByLabel("所选约束原文")).toHaveText("仅纳入近五年研究。");
            await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeEnabled();
            await expect(previewFor(page)).toHaveCount(0);
          }
          expect(calls(api, "agentRuns.resume")).toHaveLength(0);
          expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]);
        });
      }
    }

    test("批准后切换纠正保留延迟资格回读，无需刷新", async ({ page }) => {
      const api = await installApi(page);
      let documentLoads = 0;
      page.on("request", (request) => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documentLoads += 1;
      });
      await page.goto("/agent"); await replace(page); await choose(page);
      const panel = panelFor(page);
      await panel.getByLabel("新约束（最多 500 字）").fill(CORRECTION);
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      await expect(previewFor(page)).toContainText("等待决定");
      // Hold every post-approval read, including the explicit refresh and the version effect.
      const delayed = api.delayReads("agentRuns.replans");
      await activate(previewFor(page).getByRole("button", { name: "批准影响范围" }));
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认批准并切换" }));
      await delayed.started;
      await expect(previewFor(page)).toContainText("已批准并切换");
      await activate(panel.getByRole("radio", { name: "纠正全局约束", exact: true }));
      await expect(panel.getByRole("radio", { name: "纠正全局约束", exact: true })).toBeChecked();
      await expect(panel.getByLabel("待纠正的全局约束").locator("option")).toHaveCount(1);
      await panel.getByLabel("新约束（最多 500 字）").fill("继续澄清因果推断限制。");
      delayed.release(); await delayed.settle();
      await expect(panel.getByLabel("待纠正的全局约束").locator(`option[value*='${PREVIEW_ID}']`)).toHaveCount(1);
      await choose(page, PREVIEW_ID);
      await expect(panel.getByLabel("所选约束原文")).toHaveText(CORRECTION);
      await expect(panel.getByLabel("新约束（最多 500 字）")).toHaveValue("继续澄清因果推断限制。");
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeEnabled();
      expect(documentLoads).toBe(1);
      expect(calls(api, "agentRuns.resume")).toHaveLength(0);
      expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]);
    });

    test("同run批准后旧列表与旧status不能回退决定及计划版本", async ({ page }) => {
      const api = await installApi(page);
      await page.goto("/agent"); await replace(page); await choose(page);
      const panel = panelFor(page);
      await panel.getByLabel("新约束（最多 500 字）").fill(CORRECTION);
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      await expect(previewFor(page)).toContainText("等待决定");
      const oldList = api.hold("agentRuns.replans"); api.runs[0]!.version += 1;
      await oldList.started;
      const oldStatus = api.hold("agentRuns.status"); await oldStatus.started;
      await activate(previewFor(page).getByRole("button", { name: "批准影响范围" }));
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认批准并切换" }));
      await expect(previewFor(page)).toContainText("已批准并切换");
      oldList.release(); await oldList.settle(); oldStatus.release(); await oldStatus.settle();
      await expect(previewFor(page)).toContainText("已批准并切换");
      await replace(page); await choose(page, PREVIEW_ID);
      await panel.getByLabel("新约束（最多 500 字）").fill("继续澄清因果推断限制。");
      api.fail("agentRuns.proposeReplan");
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      await expect(panel.getByRole("alert")).toContainText("请求暂未确认");
      expect(calls(api, "agentRuns.proposeReplan").at(-1)).toMatchObject({ expectedPlanVersionId: NEXT_ID, expectedPlanContentHash: NEXT_HASH });
      expect(calls(api, "agentRuns.resume")).toHaveLength(0);
      expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]);
    });

    test("拒绝失败保留理由和审批key、拒绝刷新保留前后对照及原计划", async ({ page }) => {
      const api = await installApi(page, { role: "editor" });
      const original = structuredClone(api.runs[0]);
      await page.goto("/agent"); await replace(page); await choose(page);
      await panelFor(page).getByLabel("新约束（最多 500 字）").fill(CORRECTION);
      await activate(panelFor(page).getByRole("button", { name: "生成影响预览" }));
      const preview = previewFor(page);
      await expect(preview.getByRole("button", { name: "拒绝本次修订" })).toBeDisabled();
      const reason = preview.getByLabel("决定理由（拒绝时必填，最多 500 字）");
      await reason.fill("需要补充证据后再纠正");
      await activate(preview.getByRole("button", { name: "拒绝本次修订" }));
      const dialog = page.getByRole("alertdialog", { name: "拒绝计划修订" });
      api.fail("agentRuns.decideReplan");
      await activate(dialog.getByRole("button", { name: "确认拒绝", exact: true }));
      await expect(dialog).toContainText("请求暂未确认");
      await expect(reason).toHaveValue("需要补充证据后再纠正");
      await activate(dialog.getByRole("button", { name: "确认拒绝", exact: true }));
      await expect(preview).toContainText("已拒绝");
      expect(calls(api, "agentRuns.decideReplan")[0]).toEqual(calls(api, "agentRuns.decideReplan")[1]);
      await page.reload();
      await expect(preview).toContainText("已拒绝");
      await expect(preview.getByLabel("纠正前约束")).toHaveText(ORIGINAL);
      await expect(preview.getByLabel("纠正后约束")).toHaveText(CORRECTION);
      await replace(page); await choose(page);
      await expect(panelFor(page).getByLabel("新约束（最多 500 字）")).toHaveValue("");
      expect(api.runs[0]).toEqual(original); expect(calls(api, "agentRuns.resume")).toHaveLength(0);
      expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]);
    });
  });
}
