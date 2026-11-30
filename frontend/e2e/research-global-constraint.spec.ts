import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

// UI/API fixtures only: no backend, database, or model traffic.
const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:5192";
const RUN_A = "a1111111-1111-4111-8111-111111111111";
const RUN_B = "b1111111-1111-4111-8111-111111111111";
const BASE_ID = "a2222222-2222-4222-8222-222222222222";
const NEXT_ID = "a3333333-3333-4333-8333-333333333333";
const BASE_HASH = "a".repeat(64);
const NEXT_HASH = "b".repeat(64);
const PREVIEW_HASH = "c".repeat(64);
const NOW = "2026-09-19T01:00:00.000Z";
const CONSTRAINT = "所有步骤保留证据分歧。\n不得将不确定结论写成已证实事实。";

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
      dependencyKeys: ordinal === 0 ? [] : [ordinal === 1 ? "retrieve" : "draft"],
      attempt: 1, maxAttempts: 3, maxTokens: 3000, usedInputTokens: 100, usedOutputTokens: 80,
      usedCostMicros: 400, maxWallTimeMs: 240000, activeWallTimeMs: 20,
      outputHash: ordinal === 2 ? null : "e".repeat(64), reused: false, version: 2,
      waitingReason: null, approvalContext: null, errorCategory: null, errorSummary: null
    }))
  };
}

function previewFixture(run = runFixture(), scope: "node" | "plan" = "plan", constraint = CONSTRAINT) {
  return {
    id: `${run.id[0]}7777777-7777-4777-8777-777777777777`, scope: scope as "node" | "plan" | undefined,
    targetNodeKey: scope === "plan" ? null : "draft", constraint: constraint as string | undefined,
    status: "proposed", version: 1, constraintHash: "f".repeat(64), previewHash: PREVIEW_HASH,
    basePlanVersion: { id: run.researchContext.planVersionPublicId!, hash: run.researchContext.planContentHash! },
    candidatePlanVersion: { id: NEXT_ID, hash: NEXT_HASH }, contextPacketInherited: true,
    nodes: run.planNodes.map((node, index) => ({ nodeId: node.id, nodeKey: node.key, title: node.title,
      action: scope === "node" && index === 0 ? "reuse" : "rerun", direct: scope === "plan" || index === 1 })),
    createdAt: NOW, decidedAt: null as string | null
  };
}

function deferred() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function installApi(page: Page, options: { role?: string; preview?: "plan" | "legacy"; twoRuns?: boolean } = {}) {
  const runs = [runFixture(), ...(options.twoRuns ? [runFixture(RUN_B)] : [])];
  const previews = new Map<string, ReturnType<typeof previewFixture>[]>();
  if (options.preview) {
    const preview = previewFixture(runs[0]!, options.preview === "legacy" ? "node" : "plan");
    if (options.preview === "legacy") { delete preview.scope; delete preview.constraint; }
    previews.set(RUN_A, [preview]);
  }
  const mutations: Array<{ procedure: string; input: Record<string, unknown> }> = [];
  const queries: Array<{ procedure: string; input: Record<string, unknown> }> = [];
  const pageErrors: string[] = [];
  const unexpectedNetwork: string[] = [];
  const failures = new Map<string, number>();
  const holds = new Map<string, { started: ReturnType<typeof deferred>; done: ReturnType<typeof deferred> }>();
  let role = options.role ?? "owner";
  const success = (data: unknown) => ({ result: { data } });
  const failure = (procedure: string) => ({ error: { message: "请求暂未确认，请保留输入后重试", code: -32009,
    data: { code: "CONFLICT", httpStatus: 409, path: procedure } } });
  page.on("pageerror", (cause) => pageErrors.push(cause.message));
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900701", name: "全局约束测试", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "global-constraint-ui-fixture");
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.includes("/trpc/")) {
      if (url.origin === new URL(BASE_URL).origin) await route.continue();
      else { unexpectedNetwork.push(url.origin + url.pathname); await route.abort("blockedbyclient"); }
      return;
    }
    const procedures = decodeURIComponent(url.pathname.split("/trpc/")[1]!).split(",");
    const responses: unknown[] = [];
    for (const [index, procedure] of procedures.entries()) {
      const input = inputAt(route, index);
      (route.request().method() === "POST" ? mutations : queries).push({ procedure, input });
      const run = runs.find((item) => item.id === input.id) ?? runs[0]!;
      let response: unknown;
      if ((failures.get(procedure) ?? 0) > 0) {
        failures.set(procedure, failures.get(procedure)! - 1);
        response = failure(procedure);
      } else if (procedure === "agentRuns.proposeReplan") {
        const preview = previewFixture(run, input.scope === "plan" ? "plan" : "node", String(input.constraint));
        previews.set(run.id, [preview]);
        response = success({ replan: preview });
      } else if (procedure === "agentRuns.decideReplan") {
        const preview = previews.get(run.id)![0]!;
        preview.status = input.decision === "approve" ? "approved" : "rejected";
        preview.version += 1; preview.decidedAt = NOW;
        if (input.decision === "approve") {
          run.version += 1;
          run.researchContext.planVersionId += 1;
          run.researchContext.planVersionPublicId = preview.candidatePlanVersion.id;
          run.researchContext.planContentHash = preview.candidatePlanVersion.hash;
          run.planNodes.forEach((node, ordinal) => {
            if (preview.nodes[ordinal]!.action === "reuse") { node.reused = true; return; }
            node.status = ordinal === 0 ? "ready" : "pending"; node.outputHash = null; node.attempt = 0; node.version += 1;
          });
        }
        response = success({ replan: preview, command: { status: "applied" } });
      } else if (procedure === "agentRuns.resume") {
        run.status = "pending"; run.phase = "resume"; run.version += 1;
        response = success({ run, command: { status: "applied" } });
      } else {
        const data: Record<string, unknown> = {
          "auth.oauthMe": { user: null }, "localAuth.currentUser": { id: 900701, name: "全局约束测试", role: "user" },
          "researchProjects.list": { items: [{ id: 11, title: "约束项目", role }] },
          "researchManuscripts.list": { items: [{ id: 21, title: "约束文稿", version: 1, currentRevisionId: 31 }] },
          "researchManuscripts.byId": { id: 21, version: 1, currentRevision: { id: 31 } },
          "researchManuscripts.revisionById": { sections: [] }, "researchPlans.list": { items: [] },
          "agentRuns.list": { items: runs }, "agentRuns.status": { run },
          "agentRuns.events": { items: [], cursor: 0, terminal: false },
          "agentRuns.replans": { items: previews.get(run.id) ?? [] }
        };
        response = success(data[procedure] ?? null);
      }
      // Capture the response before releasing a late request, including old list/status snapshots.
      const snapshot = structuredClone(response);
      const key = `${procedure}:${run.id}`;
      const hold = holds.get(key);
      if (hold) { holds.delete(key); hold.started.release(); await hold.done.promise; }
      responses.push(snapshot);
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(responses) });
  });
  return {
    runs, previews, mutations, queries, pageErrors, unexpectedNetwork,
    fail(procedure: string) { failures.set(procedure, 1); },
    downgrade() { role = "viewer"; },
    async setBasis(id: string | null, hash: string | null) {
      const updated = page.waitForResponse(async (response) => {
        if (!response.url().includes("agentRuns.status")) return false;
        const body = await response.json() as Array<{ result?: { data?: { run?: ReturnType<typeof runFixture> } } }>;
        return body.some((item) => item.result?.data?.run?.researchContext.planVersionPublicId === id
          && item.result.data.run.researchContext.planContentHash === hash);
      });
      runs[0]!.researchContext.planVersionPublicId = id;
      runs[0]!.researchContext.planContentHash = hash;
      await (await updated).finished();
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    },
    hold(procedure: string, id = RUN_A) {
      const started = deferred(); const done = deferred(); holds.set(`${procedure}:${id}`, { started, done });
      const finished = page.waitForEvent("requestfinished", (request) => {
        const url = new URL(request.url());
        return decodeURIComponent(url.pathname).includes(procedure)
          && (request.method() === "GET" ? url.searchParams.get("input") : request.postData())?.includes(id) === true;
      });
      return { started: started.promise, release: done.release, async settle() {
        await finished;
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      } };
    }
  };
}

const panelFor = (page: Page) => page.getByRole("region", { name: "运行中计划约束" });
const previewFor = (page: Page, runId = RUN_A) => panelFor(page).getByRole("listitem", { name: `影响预览 ${runId[0]}7777777-7777-4777-8777-777777777777` });
const calls = (api: Awaited<ReturnType<typeof installApi>>, procedure: string) => api.mutations.filter((call) => call.procedure === procedure).map((call) => call.input);

test.describe.configure({ retries: 0 });
for (const device of [{ name: "desktop", width: 1280, height: 900, touch: false }, { name: "touch", width: 390, height: 844, touch: true }]) {
  test.describe(device.name, () => {
    test.use({ baseURL: BASE_URL, viewport: { width: device.width, height: device.height }, hasTouch: device.touch, serviceWorkers: "block" });
    const activate = (locator: Locator) => device.touch ? locator.tap() : locator.click();

    test("global精确绑定、全节点重跑预算继承、审批刷新后显式恢复", async ({ page }, testInfo) => {
      const api = await installApi(page);
      const original = structuredClone(api.runs[0]!);
      await page.goto("/agent");
      const panel = panelFor(page);
      await expect(panel.getByRole("radio", { name: "单个节点", exact: true })).toBeChecked();
      await panel.getByLabel("约束目标节点").selectOption(original.planNodes[1]!.id);
      await panel.getByLabel("追加约束（最多 500 字）").fill(CONSTRAINT);
      await activate(panel.getByRole("radio", { name: "整个计划", exact: true }));
      await expect(panel.getByLabel("约束目标节点")).toHaveCount(0);
      await expect(panel).toContainText("所有节点重跑");
      await expect(panel).toContainText("预算继承");
      await expect(panel.getByLabel("当前计划版本")).toHaveText("已绑定当前计划版本");
      await expect(panel).not.toContainText(BASE_ID);
      await expect(panel).not.toContainText(BASE_HASH);
      await activate(panel.getByRole("radio", { name: "单个节点", exact: true }));
      await expect(panel.getByLabel("约束目标节点")).toHaveValue(original.planNodes[1]!.id);
      await expect(panel.getByLabel("追加约束（最多 500 字）")).toHaveValue(CONSTRAINT);
      await activate(panel.getByRole("radio", { name: "整个计划", exact: true }));
      for (const label of await panel.locator("fieldset label").all()) expect((await label.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      const preview = previewFor(page);
      await expect(preview).toBeVisible();
      const input = calls(api, "agentRuns.proposeReplan")[0]!;
      expect(input).toMatchObject({ id: RUN_A, expectedRunVersion: 7, scope: "plan", expectedPlanVersionId: BASE_ID, expectedPlanContentHash: BASE_HASH, constraint: CONSTRAINT });
      expect(Object.keys(input).sort()).toEqual(["constraint", "expectedPlanContentHash", "expectedPlanVersionId", "expectedRunVersion", "id", "requestKey", "scope"]);
      expect(api.runs[0]).toEqual(original);
      await expect(preview).toContainText("整个计划");
      await expect(preview.getByLabel("约束原文")).toHaveText(CONSTRAINT);
      await expect(preview.getByRole("list", { name: "节点影响分类" }).getByText(/重跑/)).toHaveCount(3);
      await expect(preview).toContainText(`base sha256:${BASE_HASH}`);
      await page.reload();
      await expect(preview.getByLabel("约束原文")).toHaveText(CONSTRAINT);
      await expect(preview).toContainText("整个计划");
      await activate(preview.getByRole("button", { name: "批准影响范围" }));
      const dialog = page.getByRole("alertdialog", { name: "批准计划影响范围" });
      await expect(dialog).toContainText("所有节点重跑");
      await expect(dialog).toContainText("预算继承");
      await activate(dialog.getByRole("button", { name: "确认批准并切换" }));
      await expect(preview).toContainText("已批准并切换");
      expect(calls(api, "agentRuns.decideReplan")[0]).toMatchObject({ id: RUN_A, expectedRunVersion: 7, expectedReplanVersion: 1, previewHash: PREVIEW_HASH, decision: "approve" });
      expect(calls(api, "agentRuns.resume")).toHaveLength(0);
      expect(api.runs[0]!.researchBudget).toEqual(original.researchBudget);
      await page.reload();
      await expect(preview).toContainText("已批准并切换");
      await expect(preview.getByLabel("约束原文")).toHaveText(CONSTRAINT);
      await expect(page.getByLabel("当前任务").getByRole("heading", { name: "已暂停", exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: testInfo.outputPath(`global-${device.name}.png`), fullPage: true });
      await activate(page.getByRole("button", { name: "恢复任务", exact: true }));
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认恢复", exact: true }));
      await expect.poll(() => calls(api, "agentRuns.resume").length).toBe(1);
      expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]);
    });

    test("局部接口兼容且拒绝后刷新不改原计划", async ({ page }) => {
      const api = await installApi(page);
      const original = structuredClone(api.runs[0]!);
      await page.goto("/agent");
      const panel = panelFor(page);
      await panel.getByLabel("约束目标节点").selectOption(original.planNodes[1]!.id);
      await panel.getByLabel("追加约束（最多 500 字）").fill(CONSTRAINT);
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      const preview = previewFor(page);
      await expect(preview).toContainText("单个节点");
      const input = calls(api, "agentRuns.proposeReplan")[0]!;
      expect(input).toMatchObject({ nodeId: original.planNodes[1]!.id, expectedNodeVersion: 2, expectedRunVersion: 7 });
      expect(Object.keys(input).sort()).toEqual(["constraint", "expectedNodeVersion", "expectedRunVersion", "id", "nodeId", "requestKey"]);
      await expect(preview).toContainText("复用");
      await expect(preview.getByRole("button", { name: "拒绝本次修订" })).toBeDisabled();
      await preview.getByLabel("决定理由（拒绝时必填，最多 500 字）").fill("范围仍需核对");
      await activate(preview.getByRole("button", { name: "拒绝本次修订" }));
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认拒绝", exact: true }));
      await expect(preview).toContainText("已拒绝");
      await page.reload();
      await expect(preview).toContainText("单个节点");
      await expect(preview.getByLabel("约束原文")).toHaveText(CONSTRAINT);
      expect(api.runs[0]).toEqual(original);
      expect(calls(api, "agentRuns.resume")).toHaveLength(0);
    });

    test("失败保留输入与同请求key，scope及精确base变化更换key", async ({ page }) => {
      const api = await installApi(page);
      await page.goto("/agent");
      const panel = panelFor(page);
      await panel.getByLabel("追加约束（最多 500 字）").fill(CONSTRAINT);
      const submitFailure = async () => {
        api.fail("agentRuns.proposeReplan");
        await activate(panel.getByRole("button", { name: "生成影响预览" }));
        await expect(panel.getByRole("alert")).toContainText("请求暂未确认");
        await expect(panel.getByLabel("追加约束（最多 500 字）")).toHaveValue(CONSTRAINT);
      };
      await submitFailure(); await submitFailure();
      await activate(panel.getByRole("radio", { name: "整个计划", exact: true }));
      await submitFailure();
      await api.setBasis(NEXT_ID, NEXT_HASH);
      await submitFailure();
      await api.setBasis(NEXT_ID, "d".repeat(64));
      await submitFailure();
      const inputs = calls(api, "agentRuns.proposeReplan");
      expect(inputs[0]!.requestKey).toBe(inputs[1]!.requestKey);
      expect(new Set([inputs[1]!.requestKey, inputs[2]!.requestKey, inputs[3]!.requestKey, inputs[4]!.requestKey]).size).toBe(4);
      expect(inputs[3]).toMatchObject({ expectedPlanVersionId: NEXT_ID, expectedPlanContentHash: NEXT_HASH });
    });

    test("global缺少或无效精确base禁止提交，旧DTO按node可读，降权只读", async ({ page }) => {
      const api = await installApi(page);
      api.runs[0]!.researchContext.planVersionPublicId = null;
      await page.goto("/agent");
      const panel = panelFor(page);
      await activate(panel.getByRole("radio", { name: "整个计划", exact: true }));
      await panel.getByLabel("追加约束（最多 500 字）").fill(CONSTRAINT);
      await expect(panel).toContainText("当前任务的精确计划版本尚不可用");
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeDisabled();
      await api.setBasis("51", BASE_HASH);
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeDisabled();
      await api.setBasis(BASE_ID, null);
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeDisabled();
      await activate(panel.getByRole("radio", { name: "单个节点", exact: true }));
      await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeEnabled();
      expect(api.mutations).toEqual([]);
      const legacy = previewFixture(api.runs[0]!, "node");
      delete legacy.scope; delete legacy.constraint;
      api.previews.set(RUN_A, [legacy]);
      api.downgrade();
      await page.reload();
      await expect(previewFor(page)).toContainText("单个节点");
      await expect(previewFor(page)).toContainText("当前记录暂未提供约束原文");
      await expect(panel).toContainText("当前项目角色仅可查看既有影响预览");
      await expect(panel.getByRole("radio", { name: "整个计划", exact: true })).toBeDisabled();
      await expect(panel.getByRole("button", { name: "批准影响范围" })).toHaveCount(0);
      expect(api.pageErrors).toEqual([]);
    });

    for (const procedure of ["agentRuns.proposeReplan", "agentRuns.decideReplan", "agentRuns.replans"]) {
      test(`${procedure}跨run迟到不覆盖新选择`, async ({ page }) => {
        const api = await installApi(page, { twoRuns: true, ...(procedure !== "agentRuns.proposeReplan" ? { preview: "plan" as const } : {}) });
        const hold = api.hold(procedure);
        await page.goto("/agent");
        const panel = panelFor(page);
        if (procedure === "agentRuns.proposeReplan") {
          await panel.getByLabel("追加约束（最多 500 字）").fill("A任务的约束");
          await activate(panel.getByRole("button", { name: "生成影响预览" }));
        } else if (procedure === "agentRuns.decideReplan") {
          await activate(previewFor(page).getByRole("button", { name: "批准影响范围" }));
          await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认批准并切换" }));
        }
        await hold.started;
        // The modal deliberately blocks clicks while a decision is in flight. Dispatch a selection
        // event to reproduce selection changes from navigation/refresh during the awaited request.
        await page.getByRole("button", { name: /任务 b1111111/ }).dispatchEvent("click");
        await expect(page.getByLabel("当前任务")).toContainText(`RUN ${RUN_B}`);
        await panel.getByLabel("追加约束（最多 500 字）").fill("B任务保留的输入");
        hold.release();
        await hold.settle();
        await expect(page.getByRole("alertdialog")).toHaveCount(0);
        await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeEnabled();
        await expect(panel.getByLabel("追加约束（最多 500 字）")).toHaveValue("B任务保留的输入");
        await expect(previewFor(page)).toHaveCount(0);
        await expect(page.getByLabel("当前任务")).toContainText(`RUN ${RUN_B}`);
        expect(api.pageErrors).toEqual([]);
      });
    }

    for (const procedure of ["agentRuns.proposeReplan", "agentRuns.decideReplan", "agentRuns.replans"]) {
      test(`${procedure}迟到失败及A-B-A选择代次隔离`, async ({ page }) => {
        const api = await installApi(page, { twoRuns: true, ...(procedure === "agentRuns.decideReplan" ? { preview: "plan" as const } : {}) });
        api.fail(procedure);
        const hold = api.hold(procedure);
        await page.goto("/agent");
        const panel = panelFor(page);
        if (procedure === "agentRuns.proposeReplan") {
          await panel.getByLabel("追加约束（最多 500 字）").fill("过期A输入");
          await activate(panel.getByRole("button", { name: "生成影响预览" }));
        } else if (procedure === "agentRuns.decideReplan") {
          await activate(previewFor(page).getByRole("button", { name: "批准影响范围" }));
          await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认批准并切换" }));
        }
        await hold.started;
        await page.getByRole("button", { name: /任务 b1111111/ }).dispatchEvent("click");
        await expect(page.getByLabel("当前任务")).toContainText(`RUN ${RUN_B}`);
        await activate(page.getByRole("button", { name: /任务 a1111111/ }));
        await expect(page.getByLabel("当前任务")).toContainText(`RUN ${RUN_A}`);
        if (procedure === "agentRuns.decideReplan") {
          await previewFor(page).getByLabel("决定理由（拒绝时必填，最多 500 字）").fill("新选择保留的理由");
          await activate(previewFor(page).getByRole("button", { name: "拒绝本次修订" }));
          await expect(page.getByRole("alertdialog")).toContainText("新选择保留的理由");
        } else {
          await panel.getByLabel("追加约束（最多 500 字）").fill("新选择保留的输入");
        }
        hold.release(); await hold.settle();
        await expect(panel.getByRole("alert")).toHaveCount(0);
        if (procedure === "agentRuns.decideReplan") {
          await expect(page.getByRole("alertdialog")).toContainText("新选择保留的理由");
          await activate(page.getByRole("alertdialog").getByRole("button", { name: "取消", exact: true }));
        } else {
          await expect(panel.getByLabel("追加约束（最多 500 字）")).toHaveValue("新选择保留的输入");
          await expect(panel.getByRole("button", { name: "生成影响预览" })).toBeEnabled();
        }
        expect(api.pageErrors).toEqual([]);
      });
    }

    test("旧propose收尾不能清除新run仍在等待的操作", async ({ page }) => {
      const api = await installApi(page, { twoRuns: true });
      api.fail("agentRuns.proposeReplan");
      const old = api.hold("agentRuns.proposeReplan");
      await page.goto("/agent");
      const panel = panelFor(page);
      await panel.getByLabel("追加约束（最多 500 字）").fill("A输入");
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      await old.started;
      await activate(page.getByRole("button", { name: /任务 b1111111/ }));
      await expect(page.getByLabel("当前任务")).toContainText(`RUN ${RUN_B}`);
      const next = api.hold("agentRuns.proposeReplan", RUN_B);
      await panel.getByLabel("追加约束（最多 500 字）").fill("B输入");
      await activate(panel.getByRole("button", { name: "生成影响预览" }));
      await next.started;
      old.release(); await old.settle();
      await expect(panel.getByRole("button", { name: "正在核算…" })).toBeDisabled();
      await expect(panel.getByLabel("追加约束（最多 500 字）")).toHaveValue("B输入");
      await expect(panel.getByRole("alert")).toHaveCount(0);
      next.release(); await next.settle();
      await expect(previewFor(page, RUN_B).getByLabel("约束原文")).toHaveText("B输入");
    });

    test("审批后的status迟到不换回原任务，旧列表不能回退已批准预览", async ({ page }) => {
      const api = await installApi(page, { twoRuns: true, preview: "plan" });
      await page.goto("/agent");
      await expect(previewFor(page)).toBeVisible();
      const oldList = api.hold("agentRuns.replans");
      api.runs[0]!.version += 1;
      await oldList.started;
      await activate(previewFor(page).getByRole("button", { name: "批准影响范围" }));
      const status = api.hold("agentRuns.status");
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认批准并切换" }));
      await status.started;
      await page.getByRole("button", { name: /任务 b1111111/ }).dispatchEvent("click");
      await expect(page.getByLabel("当前任务")).toContainText(`RUN ${RUN_B}`);
      status.release(); await status.settle();
      await expect(page.getByLabel("当前任务")).toContainText(`RUN ${RUN_B}`);
      await activate(page.getByRole("button", { name: /任务 a1111111/ }));
      await expect(previewFor(page)).toContainText("已批准并切换");
      oldList.release(); await oldList.settle();
      await expect(previewFor(page)).toContainText("已批准并切换");
      await expect(previewFor(page).getByRole("button", { name: "批准影响范围" })).toHaveCount(0);
      expect(calls(api, "agentRuns.resume")).toHaveLength(0);
    });

    test("global拒绝失败保留理由、exact审批key与冻结版本，拒绝刷新保持原计划", async ({ page }) => {
      const api = await installApi(page, { preview: "plan", role: "editor" });
      const original = structuredClone(api.runs[0]!);
      await page.goto("/agent");
      const preview = previewFor(page);
      const reason = preview.getByLabel("决定理由（拒绝时必填，最多 500 字）");
      await reason.fill("全局重跑范围过大");
      await activate(preview.getByRole("button", { name: "拒绝本次修订" }));
      const dialog = page.getByRole("alertdialog", { name: "拒绝计划修订" });
      api.runs[0]!.version += 1;
      api.fail("agentRuns.decideReplan");
      await activate(dialog.getByRole("button", { name: "确认拒绝", exact: true }));
      await expect(dialog).toContainText("请求暂未确认");
      api.fail("agentRuns.decideReplan");
      await activate(dialog.getByRole("button", { name: "确认拒绝", exact: true }));
      await expect(dialog).toContainText("请求暂未确认");
      await expect(reason).toHaveValue("全局重跑范围过大");
      const inputs = calls(api, "agentRuns.decideReplan");
      expect(inputs).toHaveLength(2);
      expect(inputs[0]!.requestKey).toBe(inputs[1]!.requestKey);
      expect(inputs[0]).toMatchObject({ expectedRunVersion: 7, expectedReplanVersion: 1, previewHash: PREVIEW_HASH });
      await activate(dialog.getByRole("button", { name: "取消", exact: true }));
      api.runs[0]!.version = original.version;
      await reason.fill("保留原计划，稍后再讨论");
      await activate(preview.getByRole("button", { name: "拒绝本次修订" }));
      await activate(dialog.getByRole("button", { name: "确认拒绝", exact: true }));
      await expect(preview).toContainText("已拒绝");
      expect(calls(api, "agentRuns.decideReplan")[2]!.requestKey).not.toBe(inputs[1]!.requestKey);
      await page.reload();
      await expect(preview).toContainText("整个计划");
      await expect(preview).toContainText("已拒绝");
      await expect(preview.getByLabel("约束原文")).toHaveText(CONSTRAINT);
      expect(api.runs[0]).toEqual(original);
    });

    test("同run审批期间迟到的旧list不能覆盖新决定", async ({ page }) => {
      const api = await installApi(page, { preview: "plan" });
      await page.goto("/agent");
      await expect(previewFor(page)).toBeVisible();
      const hold = api.hold("agentRuns.replans");
      api.runs[0]!.version += 1;
      await hold.started;
      await activate(previewFor(page).getByRole("button", { name: "批准影响范围" }));
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认批准并切换" }));
      await expect(previewFor(page)).toContainText("已批准并切换");
      hold.release(); await hold.settle();
      await expect(previewFor(page)).toContainText("已批准并切换");
    });
  });
}
