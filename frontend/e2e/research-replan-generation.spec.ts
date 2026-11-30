import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import type { ReplanGenerationView } from "../src/components/research/ResearchReplanGenerationPanel";

// All API and model traffic is intercepted; this suite never reads or writes a database.
const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173";
const RUN_A = "a1111111-1111-4111-8111-111111111111";
const RUN_B = "b1111111-1111-4111-8111-111111111111";
const PLAN = "a2222222-2222-4222-8222-222222222222";
const NEXT_PLAN = "a3333333-3333-4333-8333-333333333333";
const JOB = "a6666666-6666-4666-8666-666666666666";
const REPLAN = "a7777777-7777-4777-8777-777777777777";
const HASH = "a".repeat(64);
const NOW = "2026-09-19T01:00:00.000Z";
const FEEDBACK = "明确区分相关性与因果关系，并保留不同研究结论。";

function runFixture(id = RUN_A) {
  const planNodes = ["retrieve", "draft", "review"].map((kind, ordinal) => ({
    id: `${id[0]}${ordinal + 4}444444-4444-4444-8444-444444444444`, key: kind, kind,
    title: ["冻结证据", "形成草稿", "最终复核"][ordinal]!, status: ordinal === 2 ? "waiting_for_user" : "succeeded",
    ordinal, dependencyKeys: ordinal ? [ordinal === 1 ? "retrieve" : "draft"] : [],
    attempt: 1, maxAttempts: 3, maxTokens: 3000, usedInputTokens: 100, usedOutputTokens: 80,
    usedCostMicros: 400, maxWallTimeMs: 240000, activeWallTimeMs: 20,
    outputHash: ordinal === 2 ? null : "e".repeat(64), version: 2, reused: false,
    waitingReason: null, approvalContext: null, errorCategory: null, errorSummary: null
  }));
  const draft = planNodes[1]!;
  return {
    id, sessionId: `agent-${id}`, status: "paused", phase: "paused", currentStep: 2, maxSteps: 3,
    toolCallCount: 0, maxToolCalls: 8, version: 7, terminationReason: null, errorCategory: null, answer: null,
    lastEventId: 0, createdAt: NOW, updatedAt: NOW, startedAt: NOW, completedAt: null,
    researchBudget: { mode: "model", inputTokens: 400, outputTokens: 200, costMicros: 800,
      unknownCalls: 0, maxTokens: 9000, maxCostMicros: 90000 },
    researchContext: {
      projectId: 11, manuscriptId: 21, inputRevisionId: 31, outputProposalId: null,
      planId: 41, planVersionId: 51, planVersionPublicId: PLAN as string | null, planContentHash: HASH as string | null,
      sourceSnapshotIds: [], contextPacketBound: true, contextPacketHash: "d".repeat(64)
    },
    replanGeneration: {
      available: true, active: false,
      candidates: [{ id: draft.id, version: draft.version, key: draft.key, title: draft.title, outputHash: draft.outputHash! }]
    },
    planNodes
  };
}

function jobFixture(run = runFixture(), status: ReplanGenerationView["status"] = "queued"): ReplanGenerationView {
  return {
    id: JOB, version: 1, runVersion: run.version, status,
    targetNode: { id: run.planNodes[1]!.id, key: "draft" }, feedback: FEEDBACK, result: null,
    replanId: null, accounting: "not_dispatched", errorCategory: null,
    canCancel: status === "queued" || status === "running", createdAt: NOW, completedAt: status === "queued" || status === "running" ? null : NOW
  };
}

function previewFixture(run: ReturnType<typeof runFixture>, constraint: string) {
  return {
    id: REPLAN, scope: "node", operation: "append", targetNodeKey: "draft", constraint, status: "proposed", version: 1,
    constraintHash: HASH, previewHash: HASH,
    basePlanVersion: { id: PLAN, hash: HASH }, candidatePlanVersion: { id: NEXT_PLAN, hash: "b".repeat(64) },
    contextPacketInherited: true, createdAt: NOW, decidedAt: null as string | null,
    nodes: run.planNodes.map((node, i) => ({ nodeId: node.id, nodeKey: node.key, title: node.title, action: i ? "rerun" : "reuse", direct: i === 1 }))
  };
}

function deferred() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function inputAt(route: Route, index: number): Record<string, unknown> {
  const raw = route.request().method() === "GET" ? new URL(route.request().url()).searchParams.get("input") : route.request().postData();
  const parsed = JSON.parse(raw ?? "{}");
  let input = parsed[String(index)] ?? parsed;
  for (let i = 0; i < 3 && input && typeof input === "object" && "json" in input; i += 1) input = input.json;
  return input;
}

async function installApi(page: Page, { twoRuns = false, role = "owner", emptyIneligibleCandidates = false } = {}) {
  const runs = [runFixture(), ...(twoRuns ? [runFixture(RUN_B)] : [])];
  const jobs = new Map(runs.map((run) => [run.id, [] as ReplanGenerationView[]]));
  const replans = new Map(runs.map((run) => [run.id, [] as ReturnType<typeof previewFixture>[]]));
  const calls: Array<{ procedure: string; input: Record<string, unknown> }> = [];
  const failures = new Set<string>();
  let denyGenerationRead = false;
  const held = new Map<string, { started: ReturnType<typeof deferred>; done: ReturnType<typeof deferred>; settled: ReturnType<typeof deferred> }>();
  const pageErrors: string[] = [];
  const unexpectedNetwork: string[] = [];
  const modelCalls: Array<Record<string, unknown>> = [];
  let projectRole = role;
  const success = (data: unknown) => ({ result: { data } });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    sessionStorage.setItem("library-subject-agent-user", JSON.stringify({ id: "900701", name: "重做建议测试", role: "user" }));
    sessionStorage.setItem("library-subject-agent-token", "rework-ui-fixture");
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const fixtureApi = url.pathname.includes("/trpc/") && (url.origin === new URL(BASE_URL).origin || url.origin === "http://127.0.0.1:8787");
    if (url.origin !== new URL(BASE_URL).origin && !fixtureApi) {
      unexpectedNetwork.push(url.origin + url.pathname); await route.abort("blockedbyclient"); return;
    }
    if (!url.pathname.includes("/trpc/")) { await route.continue(); return; }
    const procedures = decodeURIComponent(url.pathname.split("/trpc/")[1]!).split(",");
    const responses: unknown[] = [];
    const completions: Array<ReturnType<typeof deferred>> = [];
    for (const [index, procedure] of procedures.entries()) {
      const input = inputAt(route, index);
      calls.push({ procedure, input });
      const run = runs.find((item) => item.id === input.id) ?? runs[0]!;
      let response: unknown;
      if (denyGenerationRead && procedure === "agentRuns.replanGenerations") {
        response = { error: { message: "当前记录不可访问", code: -32003, data: { code: "FORBIDDEN", httpStatus: 403, path: procedure } } };
      } else if (failures.delete(procedure)) {
        response = { error: { message: "请求暂未确认", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: procedure } } };
      } else if (procedure === "agentRuns.proposeReplan") {
        const replan = previewFixture(run, String(input.constraint));
        replans.set(run.id, [replan]); response = success({ replan });
      } else if (procedure === "agentRuns.generateReplan") {
        run.version += 1;
        run.replanGeneration.active = true; run.replanGeneration.available = false;
        if (emptyIneligibleCandidates) run.replanGeneration.candidates = [];
        const job = jobFixture(run); job.feedback = String(input.feedback);
        jobs.set(run.id, [job]); response = success({ job, idempotent: false });
      } else if (procedure === "agentRuns.cancelReplanGeneration") {
        const job = jobs.get(run.id)!.find((item) => item.id === input.generationId)!;
        job.status = "cancelled"; job.version += 1; job.canCancel = false; job.completedAt = NOW;
        run.replanGeneration.active = false; run.replanGeneration.available = job.accounting !== "unknown";
        response = success({ job, idempotent: false });
      } else if (procedure === "agentRuns.decideReplan") {
        const preview = replans.get(run.id)![0]!;
        preview.status = input.decision === "approve" ? "approved" : "rejected";
        preview.version += 1; preview.decidedAt = NOW;
        run.version += 1;
        run.replanGeneration.available = input.decision === "reject";
        if (input.decision === "approve") {
          run.researchContext.planVersionPublicId = NEXT_PLAN; run.researchContext.planContentHash = "b".repeat(64);
          run.researchContext.planVersionId += 1; run.replanGeneration.candidates = [];
          run.planNodes[1]!.status = "ready"; run.planNodes[2]!.status = "pending";
        }
        response = success({ replan: preview, command: { status: "applied" } });
      } else if (procedure === "agentRuns.resume" || procedure === "agentRuns.cancel") {
        run.status = procedure.endsWith("resume") ? "pending" : "cancelled"; run.version += 1;
        run.replanGeneration.available = false;
        response = success({ run, command: { status: "applied" } });
      } else if (procedure === "agentRuns.reconcileModelCall") {
        modelCalls[0]!.accounting = "reconciled"; modelCalls[0]!.canReconcile = false;
        modelCalls[0]!.usage = { inputTokens: 100, outputTokens: 50, reasoningTokens: 0, costMicros: 50 };
        modelCalls[0]!.reconciliation = { decision: "reservation", confirmedAt: NOW };
        jobs.get(run.id)![0]!.accounting = "reconciled";
        run.researchBudget.unknownCalls = 0; run.version += 1; run.replanGeneration.available = true;
        response = success({ runVersion: run.version });
      } else {
        const data: Record<string, unknown> = {
          "auth.oauthMe": { user: null }, "localAuth.currentUser": { id: 900701, name: "重做建议测试", role: "user" },
          "notifications.listMine": { items: [], unreadCount: 0 }, "friendLinks.list": [],
          "researchProjects.list": { items: [{ id: 11, title: "研究项目", role: projectRole }] },
          "researchManuscripts.list": { items: [{ id: 21, title: "研究文稿", version: 1, currentRevisionId: 31 }] },
          "researchManuscripts.byId": { id: 21, version: 1, currentRevision: { id: 31 } },
          "researchManuscripts.revisionById": { sections: [] }, "researchPlans.list": { items: [] },
          "agentRuns.list": { items: runs }, "agentRuns.status": { run }, "agentRuns.events": { items: [], cursor: 0, terminal: false },
          "agentRuns.replans": { items: replans.get(run.id) },
          "agentRuns.replanGenerations": { items: jobs.get(run.id), nextCursor: null },
          "agentRuns.modelCalls": { items: modelCalls, nextCursor: null, runVersion: run.version }
        };
        if (!(procedure in data)) unexpectedNetwork.push(procedure);
        response = success(data[procedure] ?? null);
      }
      const snapshot = structuredClone(response);
      const barrier = held.get(`${procedure}:${run.id}`);
      if (barrier) { held.delete(`${procedure}:${run.id}`); barrier.started.release(); await barrier.done.promise; completions.push(barrier.settled); }
      responses.push(snapshot);
    }
    await route.fulfill({ contentType: "application/json", headers: {
      "access-control-allow-origin": new URL(BASE_URL).origin,
      "access-control-allow-credentials": "true"
    }, body: JSON.stringify(responses) });
    completions.forEach((completion) => completion.release());
  });
  return {
    runs, jobs, replans, calls, modelCalls, pageErrors, unexpectedNetwork,
    fail(procedure: string) { failures.add(procedure); },
    denyGenerationRead() { denyGenerationRead = true; },
    downgrade() { projectRole = "viewer"; },
    hold(procedure: string, runId = RUN_A) {
      const started = deferred(); const done = deferred(); const settled = deferred();
      held.set(`${procedure}:${runId}`, { started, done, settled });
      return { started: started.promise, release: done.release, async settle() {
        await settled.promise;
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      } };
    },
    ready(runId = RUN_A) {
      const run = runs.find((item) => item.id === runId)!;
      const job = jobs.get(runId)![0]!;
      job.status = "ready"; job.version += 1; job.canCancel = false; job.accounting = "verified";
      job.completedAt = NOW; job.replanId = REPLAN;
      job.result = { proposal: { schemaVersion: 1, actions: ["分别陈述不同研究的结论", "核对因果用语"], checkpoints: ["结论与证据保持一致", "标明研究局限"], evidenceKeys: ["evidence:library:2026:001"] },
        constraint: `用户反馈：${job.feedback}；重做要求：分别陈述不同研究的结论；核对因果用语；检查点：结论与证据保持一致；标明研究局限；证据：evidence:library:2026:001` };
      run.replanGeneration.active = false;
      replans.set(runId, [previewFixture(run, job.result.constraint)]);
    },
    refresh() { return page.getByRole("button", { name: "刷新", exact: true }).click(); }
  };
}

const panel = (page: Page) => page.getByRole("region", { name: "草稿重做建议", exact: true });
const mutations = (api: Awaited<ReturnType<typeof installApi>>, procedure: string) => api.calls.filter((call) => call.procedure === procedure).map((call) => call.input);
async function activate(locator: Locator) { await locator.scrollIntoViewIfNeeded(); await locator.click(); }
async function fill(page: Page, feedback = FEEDBACK) {
  await panel(page).getByLabel("重做目标草稿").selectOption({ index: 1 });
  await panel(page).getByLabel("重做反馈（1–200 字）").fill(feedback);
  await expect(panel(page).getByRole("button", { name: "生成重做建议", exact: true })).toBeEnabled();
}
function clean(api: Awaited<ReturnType<typeof installApi>>) { expect(api.pageErrors).toEqual([]); expect(api.unexpectedNetwork).toEqual([]); }

for (const width of [1280, 390]) {
  test.describe(`重做建议前端 ${width}`, () => {
    test.use({ baseURL: BASE_URL, viewport: { width, height: 900 }, isMobile: width === 390, hasTouch: width === 390 });

    test("完整反馈生成、独立轮询ready、刷新恢复、批准后显式恢复", async ({ page }, testInfo) => {
      const api = await installApi(page); await page.goto("/agent"); await fill(page);
      await activate(panel(page).getByRole("button", { name: "生成重做建议", exact: true }));
      await expect(panel(page)).toContainText("排队中");
      await expect(page.getByRole("button", { name: "恢复任务", exact: true })).toBeDisabled();
      await expect(page.getByRole("region", { name: "运行中计划约束" }).getByRole("button", { name: "生成影响预览" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "取消任务", exact: true })).toBeEnabled();
      await expect(panel(page).getByRole("button", { name: "取消本次生成" })).toBeEnabled();
      const input = mutations(api, "agentRuns.generateReplan")[0]!;
      expect(input).toMatchObject({ id: RUN_A, nodeId: api.runs[0]!.planNodes[1]!.id, expectedRunVersion: 7, expectedNodeVersion: 2,
        expectedPlanVersionId: PLAN, expectedPlanContentHash: HASH, expectedDraftOutputHash: "e".repeat(64), feedback: FEEDBACK });
      expect(Object.keys(input).sort()).toEqual(["id", "nodeId", "expectedRunVersion", "expectedNodeVersion", "expectedPlanVersionId", "expectedPlanContentHash", "expectedDraftOutputHash", "feedback", "requestKey"].sort());
      const runVersion = api.runs[0]!.version; api.ready();
      await expect(panel(page)).toContainText("建议已生成");
      expect(api.runs[0]!.version).toBe(runVersion);
      await expect(panel(page).getByLabel("生成原始反馈")).toHaveText(FEEDBACK);
      await expect(panel(page).getByLabel("改进行动").locator("li")).toHaveCount(2);
      await expect(panel(page).getByLabel("重做检查点").locator("li")).toHaveCount(2);
      await expect(panel(page).getByLabel("重做证据引用")).toHaveText("evidence:library:2026:001");
      await expect(panel(page).getByLabel("完整重做要求")).toHaveText(api.jobs.get(RUN_A)![0]!.result!.constraint);
      await expect(page.getByRole("button", { name: "恢复任务", exact: true })).toBeDisabled();
      const preview = page.getByLabel(`影响预览 ${REPLAN}`, { exact: true });
      await expect(preview).toContainText("等待决定");
      await activate(panel(page).getByRole("link", { name: "查看影响预览与审批" }));
      await expect(page).toHaveURL(new RegExp(`#replan-${REPLAN}$`));
      await page.reload(); await expect(panel(page)).toContainText("建议已生成");
      await panel(page).scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`generation-ready-${width}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await activate(preview.getByRole("button", { name: "批准影响范围" }));
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认批准并切换" }));
      await expect(preview).toContainText("已批准并切换");
      expect(mutations(api, "agentRuns.resume")).toHaveLength(0);
      await expect(page.getByRole("button", { name: "恢复任务", exact: true })).toBeEnabled();
      await activate(page.getByRole("button", { name: "恢复任务", exact: true }));
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认恢复", exact: true }));
      await expect.poll(() => mutations(api, "agentRuns.resume").length).toBe(1); clean(api);
    });

    if (width === 390) test("生成资格关闭并清空候选时保留反馈，不误报草稿变化", async ({ page }, testInfo) => {
      // The backend omits candidates while a generation or its preview is pending.
      const api = await installApi(page, { emptyIneligibleCandidates: true });
      await page.goto("/agent"); await fill(page);
      await activate(panel(page).getByRole("button", { name: "生成重做建议", exact: true }));
      const target = panel(page).getByLabel("重做目标草稿");
      const feedback = panel(page).getByLabel("重做反馈（1–200 字）");
      await expect(panel(page)).toContainText("排队中");
      await expect(target.locator("option")).toHaveCount(1);
      await expect(target).toBeDisabled();
      await expect(panel(page)).not.toContainText("所选草稿或计划已变化");
      await expect(feedback).toHaveValue(FEEDBACK);
      api.ready();
      await activate(panel(page).getByRole("button", { name: "刷新生成记录" }));
      await expect(page.getByLabel(`影响预览 ${REPLAN}`, { exact: true })).toContainText("等待决定");
      await expect(panel(page)).toContainText("建议已生成");
      await expect(target.locator("option")).toHaveCount(1);
      await expect(panel(page)).not.toContainText("所选草稿或计划已变化");
      await expect(feedback).toHaveValue(FEEDBACK);
      await expect(panel(page).getByRole("button", { name: "生成重做建议", exact: true })).toBeDisabled();
      await expect(page.getByRole("button", { name: "恢复任务", exact: true })).toBeDisabled();
      expect(mutations(api, "agentRuns.generateReplan")).toHaveLength(1);
      await panel(page).screenshot({ path: testInfo.outputPath("generation-unavailable-390.png") });
      clean(api);
    });

    test("资格以服务端为准，缺少资格、查看者、非暂停及计划缺失均不能生成", async ({ page }) => {
      const api = await installApi(page); api.runs[0]!.replanGeneration.available = false;
      await page.goto("/agent");
      await expect(panel(page).getByRole("button", { name: "生成重做建议", exact: true })).toBeDisabled();
      api.runs[0]!.replanGeneration.available = true; api.runs[0]!.researchContext.planVersionPublicId = null;
      await api.refresh();
      await panel(page).getByLabel("重做反馈（1–200 字）").fill(FEEDBACK);
      await expect(panel(page).getByRole("button", { name: "生成重做建议", exact: true })).toBeDisabled();
      api.runs[0]!.researchContext.planVersionPublicId = PLAN; api.downgrade(); await api.refresh();
      await expect(panel(page).getByRole("button", { name: "生成重做建议", exact: true })).toHaveCount(0);
      api.runs[0]!.status = "running"; await api.refresh();
      await expect(panel(page).getByRole("button", { name: "生成重做建议", exact: true })).toHaveCount(0);
      expect(mutations(api, "agentRuns.generateReplan")).toHaveLength(0); clean(api);
    });

    test("空反馈、200字、NFKC扩展与失败幂等；草稿版本变化保留输入并重选", async ({ page }) => {
      const api = await installApi(page); await page.goto("/agent"); await fill(page);
      const feedback = panel(page).getByLabel("重做反馈（1–200 字）");
      const generate = panel(page).getByRole("button", { name: "生成重做建议", exact: true });
      await feedback.fill("   "); await expect(generate).toBeDisabled();
      await feedback.fill("㍿".repeat(60)); await expect(generate).toBeDisabled();
      await expect(panel(page)).toContainText("反馈规范化后超过 200 字");
      await feedback.fill("证".repeat(200)); await feedback.press("End"); await feedback.pressSequentially("X");
      await expect(feedback).toHaveValue("证".repeat(200));
      const fail = async () => {
        api.fail("agentRuns.generateReplan"); await activate(generate);
        await expect(panel(page).getByRole("alert")).toContainText("生成请求未能确认");
        await expect(feedback).toHaveValue("证".repeat(200)); await expect(generate).toBeEnabled();
      };
      await fail(); await fail();
      expect(mutations(api, "agentRuns.generateReplan")[0]).toEqual(mutations(api, "agentRuns.generateReplan")[1]);
      api.runs[0]!.replanGeneration.candidates[0]!.version += 1;
      api.runs[0]!.replanGeneration.candidates[0]!.outputHash = "f".repeat(64);
      await api.refresh(); await expect(generate).toBeDisabled();
      await expect(panel(page)).toContainText("所选草稿或计划已变化");
      await panel(page).getByLabel("重做目标草稿").selectOption({ index: 1 }); await fail();
      const inputs = mutations(api, "agentRuns.generateReplan");
      expect(inputs[2]!.requestKey).not.toBe(inputs[1]!.requestKey);
      expect(inputs[2]).toMatchObject({ expectedNodeVersion: 3, expectedDraftOutputHash: "f".repeat(64) }); clean(api);
    });

    test("拒绝建议保留原计划和完整结果，反馈输入不丢失", async ({ page }) => {
      const api = await installApi(page); await page.goto("/agent"); await fill(page);
      await activate(panel(page).getByRole("button", { name: "生成重做建议", exact: true }));
      await expect(panel(page)).toContainText("排队中"); api.ready();
      const preview = page.getByLabel(`影响预览 ${REPLAN}`, { exact: true });
      await expect(preview).toContainText("等待决定");
      await preview.getByLabel("决定理由（拒绝时必填，最多 500 字）").fill("需要补充证据后再生成");
      await activate(preview.getByRole("button", { name: "拒绝本次修订" }));
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认拒绝", exact: true }));
      await expect(preview).toContainText("已拒绝");
      await expect(panel(page).getByLabel("重做反馈（1–200 字）")).toHaveValue(FEEDBACK);
      await expect(panel(page).getByLabel("完整重做要求")).toContainText(FEEDBACK);
      expect(api.runs[0]!.researchContext.planVersionPublicId).toBe(PLAN);
      expect(mutations(api, "agentRuns.resume")).toHaveLength(0); clean(api);
    });

    test("取消生成保留主任务暂停，失败重试复用取消key", async ({ page }) => {
      const api = await installApi(page); const run = api.runs[0]!;
      run.replanGeneration.active = true; run.replanGeneration.available = false;
      api.jobs.set(RUN_A, [jobFixture(run, "running")]);
      await page.goto("/agent");
      await activate(panel(page).getByRole("button", { name: "取消本次生成" }));
      api.fail("agentRuns.cancelReplanGeneration");
      const dialog = page.getByRole("alertdialog", { name: "取消重做建议生成" });
      await activate(dialog.getByRole("button", { name: "确认取消生成" }));
      await expect(dialog).toContainText("取消请求未能确认");
      await activate(dialog.getByRole("button", { name: "确认取消生成" }));
      await expect(panel(page)).toContainText("已取消生成");
      expect(mutations(api, "agentRuns.cancelReplanGeneration")[0]).toEqual(mutations(api, "agentRuns.cancelReplanGeneration")[1]);
      expect(run.status).toBe("paused"); await expect(page.getByRole("button", { name: "恢复任务", exact: true })).toBeEnabled(); clean(api);
    });

    test("失败方案完整反馈可见，未知用量锁操作且按purpose对账", async ({ page }) => {
      const api = await installApi(page); const run = api.runs[0]!;
      const job = jobFixture(run, "failed"); job.errorCategory = "invalid_json"; job.accounting = "unknown";
      api.jobs.set(RUN_A, [job]); run.researchBudget.unknownCalls = 1; run.replanGeneration.available = false;
      api.modelCalls.push({ id: 91, nodeKey: "draft", purpose: "replan_generation", generationId: JOB,
        modelAlias: "loopback", status: "failed", accounting: "unknown", startedAt: NOW,
        reserved: { inputTokens: 100, outputTokens: 50, costMicros: 50 }, usage: null, reconciliation: null, canReconcile: false });
      await page.goto("/agent");
      await expect(panel(page)).toContainText("模型结果格式不完整");
      await expect(panel(page).getByLabel("生成原始反馈")).toHaveText(FEEDBACK);
      await expect(page.getByRole("button", { name: "恢复任务", exact: true })).toBeDisabled();
      const ledger = page.getByRole("region", { name: "模型调用与人工对账" });
      await expect(ledger).toContainText("重做方案生成 · 目标草稿 draft");
      await expect(ledger.getByRole("button", { name: "人工对账", exact: true })).toHaveCount(0);
      api.modelCalls[0]!.canReconcile = true;
      await activate(ledger.getByRole("button", { name: "刷新调用记录" }));
      await activate(ledger.getByRole("button", { name: "人工对账", exact: true }));
      const dialog = page.getByRole("dialog", { name: "人工核对模型调用" });
      await dialog.getByLabel("账单或工单定位说明（3–160 字）").fill("本地回环用量核对");
      await dialog.getByRole("checkbox").check();
      await activate(dialog.getByRole("button", { name: "确认人工记账" }));
      await expect(ledger).toContainText("重做方案生成人工记账已保存");
      await expect(page.getByRole("button", { name: "恢复任务", exact: true })).toBeEnabled();
      expect(mutations(api, "agentRuns.generateReplan")).toHaveLength(0); clean(api);
    });

    test("历史来源撤回隐藏反馈和派生内容，空证据如实呈现", async ({ page }) => {
      const api = await installApi(page); api.jobs.set(RUN_A, [jobFixture()]); api.ready();
      api.jobs.get(RUN_A)![0]!.result!.proposal.evidenceKeys = [];
      await page.goto("/agent"); await expect(panel(page)).toContainText("未指定证据引用");
      api.jobs.get(RUN_A)![0]!.feedback = null;
      // Even an inconsistent DTO cannot show derived text after feedback access is withdrawn.
      await activate(panel(page).getByRole("button", { name: "刷新生成记录" }));
      await expect(panel(page)).toContainText("反馈和派生建议不可显示");
      await expect(panel(page).getByLabel("完整重做要求")).toHaveCount(0);
      await expect(panel(page).getByLabel("生成原始反馈")).toHaveCount(0); clean(api);
    });

    test("未知用量仍允许旧手动预览，旧手动proposed不额外禁止恢复", async ({ page }) => {
      const api = await installApi(page); const run = api.runs[0]!;
      run.researchBudget.unknownCalls = 1; run.replanGeneration.available = false;
      await page.goto("/agent");
      const manual = page.getByRole("region", { name: "运行中计划约束" });
      await manual.getByLabel("追加约束（最多 500 字）").fill("保留研究局限。");
      await expect(manual.getByRole("button", { name: "生成影响预览" })).toBeEnabled();
      await activate(manual.getByRole("button", { name: "生成影响预览" }));
      await expect(manual).toContainText("等待决定");
      await expect(page.getByRole("button", { name: "恢复任务", exact: true })).toBeDisabled();
      run.researchBudget.unknownCalls = 0; await api.refresh();
      await expect(page.getByRole("button", { name: "恢复任务", exact: true })).toBeEnabled();
      expect(api.jobs.get(RUN_A)).toEqual([]);
      expect(mutations(api, "agentRuns.proposeReplan")).toHaveLength(1); clean(api);
    });

    test("生成活动禁止失败节点重试，保留取消任务入口", async ({ page }) => {
      const api = await installApi(page); const run = api.runs[0]!;
      run.replanGeneration.active = true; run.replanGeneration.available = false;
      run.planNodes[1]!.status = "failed"; api.jobs.set(RUN_A, [jobFixture(run, "running")]);
      await page.goto("/agent");
      await expect(page.getByRole("button", { name: "从此节点重试" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "取消任务", exact: true })).toBeEnabled();
      await activate(page.getByRole("button", { name: "取消任务", exact: true }));
      await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认取消", exact: true }));
      await expect.poll(() => mutations(api, "agentRuns.cancel").length).toBe(1);
      expect(mutations(api, "agentRuns.retryFromNode")).toHaveLength(0); clean(api);
    });

    test("ready预览延迟读取期间不能恢复，回读后沿用审批", async ({ page }) => {
      const api = await installApi(page); await page.goto("/agent"); await fill(page);
      await activate(panel(page).getByRole("button", { name: "生成重做建议", exact: true }));
      await expect(panel(page).getByRole("button", { name: "取消本次生成" })).toBeEnabled();
      api.ready();
      const held = api.hold("agentRuns.replans");
      await activate(panel(page).getByRole("button", { name: "刷新生成记录" }));
      await held.started;
      await expect(panel(page)).toContainText("建议已生成");
      await expect(page.getByRole("button", { name: "恢复任务", exact: true })).toBeDisabled();
      held.release(); await held.settle();
      await expect(page.getByLabel(`影响预览 ${REPLAN}`, { exact: true })).toContainText("等待决定");
      await expect(page.getByRole("button", { name: "恢复任务", exact: true })).toBeDisabled();
      expect(mutations(api, "agentRuns.resume")).toHaveLength(0); clean(api);
    });

    test("旧手动预览读取失败不永久封锁新生成", async ({ page }) => {
      const api = await installApi(page); api.fail("agentRuns.replans"); await page.goto("/agent");
      await expect(page.getByRole("region", { name: "运行中计划约束" })).toContainText("计划影响记录暂时无法读取");
      await fill(page);
      await activate(panel(page).getByRole("button", { name: "生成重做建议", exact: true }));
      await expect(panel(page)).toContainText("排队中");
      expect(mutations(api, "agentRuns.generateReplan")).toHaveLength(1); clean(api);
    });

    test("访问撤销后清除生成历史正文缓存，用户未提交反馈仍保留", async ({ page }) => {
      const api = await installApi(page); api.jobs.set(RUN_A, [jobFixture()]); api.ready();
      await page.goto("/agent"); await expect(panel(page).getByLabel("完整重做要求")).toContainText(FEEDBACK);
      await panel(page).getByLabel("重做反馈（1–200 字）").fill("尚未提交的反馈");
      api.denyGenerationRead();
      await activate(panel(page).getByRole("button", { name: "刷新生成记录" }));
      await expect(panel(page).getByRole("alert")).toContainText("重做建议记录暂时无法读取");
      await expect(panel(page).getByLabel("完整重做要求")).toHaveCount(0);
      await expect(panel(page).getByLabel("生成原始反馈")).toHaveCount(0);
      await expect(panel(page).getByLabel("重做反馈（1–200 字）")).toHaveValue("尚未提交的反馈"); clean(api);
    });

    if (width === 390) test("窄屏完整长反馈和证据无溢出，表单控件维持触控尺寸", async ({ page }, testInfo) => {
      const api = await installApi(page); api.jobs.set(RUN_A, [jobFixture()]); api.ready();
      const job = api.jobs.get(RUN_A)![0]!;
      job.feedback = "反馈".repeat(100);
      job.result!.proposal.evidenceKeys = [`source:${"a".repeat(128)}`];
      job.result!.constraint = "重做要求".repeat(125);
      await page.goto("/agent"); await expect(panel(page)).toContainText("建议已生成");
      for (const viewportWidth of [320, 360, 390, 412, 768, 844]) {
        await page.setViewportSize({ width: viewportWidth, height: viewportWidth === 844 ? 390 : 900 });
        await panel(page).evaluate((element) => element.scrollIntoView({ block: "start" }));
        const bounds = await panel(page).evaluate((element) => {
          const controls = [...element.querySelectorAll("button,select,textarea,a")].map((control) => control.getBoundingClientRect());
          return {
            pageFits: document.documentElement.scrollWidth <= innerWidth,
            contentFits: [...element.querySelectorAll("*")].every((child) => {
              const box = child.getBoundingClientRect(); return !box.width || (box.left >= 0 && box.right <= innerWidth + 1);
            }),
            touchTargets: controls.every((box) => box.height >= 44),
            inputSize: parseFloat(getComputedStyle(element.querySelector("textarea")!).fontSize)
          };
        });
        expect(bounds.pageFits, `page at ${viewportWidth}`).toBe(true);
        expect(bounds.contentFits, `content at ${viewportWidth}`).toBe(true);
        expect(bounds.touchTargets, `touch targets at ${viewportWidth}`).toBe(true);
        if (viewportWidth <= 640) expect(bounds.inputSize).toBeGreaterThanOrEqual(16);
        if (viewportWidth === 390 || viewportWidth === 844) await panel(page).screenshot({ path: testInfo.outputPath(`generation-layout-${viewportWidth}.png`) });
      }
      clean(api);
    });

    for (const procedure of ["agentRuns.generateReplan", "agentRuns.replanGenerations", "agentRuns.cancelReplanGeneration"]) {
      for (const failure of [false, true]) {
        test(`${procedure}跨任务迟到${failure ? "失败A-B-A" : "成功"}隔离`, async ({ page }) => {
          const api = await installApi(page, { twoRuns: true });
          if (procedure === "agentRuns.cancelReplanGeneration") {
            api.jobs.set(RUN_A, [jobFixture()]); api.runs[0]!.replanGeneration.active = true;
          }
          await page.goto("/agent"); await expect(panel(page).getByRole("button", { name: "刷新生成记录" })).toBeEnabled();
          if (procedure === "agentRuns.generateReplan") await fill(page);
          if (failure) api.fail(procedure);
          const held = api.hold(procedure);
          if (procedure === "agentRuns.generateReplan") await activate(panel(page).getByRole("button", { name: "生成重做建议", exact: true }));
          else if (procedure === "agentRuns.replanGenerations") await activate(panel(page).getByRole("button", { name: "刷新生成记录" }));
          else {
            await activate(panel(page).getByRole("button", { name: "取消本次生成" }));
            await activate(page.getByRole("alertdialog").getByRole("button", { name: "确认取消生成" }));
          }
          await held.started;
          await page.getByRole("button", { name: /任务 b1111111/ }).dispatchEvent("click");
          await expect(page.getByLabel("当前任务")).toContainText(`RUN ${RUN_B}`);
          if (failure) {
            await activate(page.getByRole("button", { name: /任务 a1111111/ }));
            await expect(page.getByLabel("当前任务")).toContainText(`RUN ${RUN_A}`);
          }
          await panel(page).getByLabel("重做反馈（1–200 字）").fill("新选择保留的反馈");
          held.release(); await held.settle();
          await expect(panel(page).getByLabel("重做反馈（1–200 字）")).toHaveValue("新选择保留的反馈");
          await expect(panel(page).getByRole("alert")).toHaveCount(0);
          await expect(page.getByRole("alertdialog")).toHaveCount(0);
          expect(mutations(api, "agentRuns.resume")).toHaveLength(0); clean(api);
        });
      }
    }
  });
}
